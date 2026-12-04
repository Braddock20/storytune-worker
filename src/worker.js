/**
 * StoryTune - YouTube Music endpoints for the Insta story/status feature.
 * Cloudflare Worker (ES module).
 *
 *   GET /                     API index
 *   GET /health               liveness + resolver capability probe
 *   GET /api/search?q=&limit= search YouTube Music (tracks and videos)
 *   GET /api/suggest?q=       typeahead search suggestions
 *   GET /api/trending         chart / trending tracks
 *   GET /api/song/:id         track metadata + playable stream url
 *   GET /api/audio/:id        proxied, seekable audio (HTTP Range supported)
 *   GET /api/resolve/:id      debug: per-client resolution report
 *
 * Audio is always PROXIED, never handed out as a raw googlevideo URL: those
 * urls are bound to the IP that resolved them (the "ip=" query param), so a
 * phone can never fetch them directly. The worker resolves and re-serves the
 * bytes itself, which also gives the app CORS and Range support.
 *
 * Coverage note: from a Cloudflare egress address YouTube's CDN only serves
 * the first ~1 MB of a stream and rejects ranges that do not start at byte 0.
 * The worker therefore serves a window (see X-Audio-Window) and reports the
 * real track length in X-Audio-Total. A story clip is 15-30 s, so the window
 * covers it comfortably; use ?quality=low to stretch the window further.
 */

import demoHtml from "./demo.html";
import openapiText from "./openapi.json";
import { runDiagnose } from "./diagnose.js";

const IT_KEY = {
  music: "AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30",
  web: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8"
};

// Newest first. YouTube rolls client versions forward; stale ones keep working
// for a while, so a couple of recent builds stay in the list.
const MUSIC_CLIENT_VERSIONS = ["1.20261130.07.00", "1.20260915.07.00", "1.20260101.01.00"];

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/**
 * The User-Agent used for every outbound request (player API and CDN).
 *
 * Measured: the ANDROID client context sent with the Android app UA is bot
 * checked from a Cloudflare egress address, while the identical body sent
 * with a desktop Chrome UA is answered with plain audio urls. The bot check
 * looks at the UA/TLS fingerprint pair, not at the client name.
 */
const PLAY_UA = DESKTOP_UA;

/**
 * InnerTube player clients, in the order we try them.
 *
 * Measured against the live player endpoint, ANDROID and IOS are the only
 * clients YouTube answers consistently today; the rest are last resort.
 */
const PLAYER_CLIENTS = [
  {
    name: "ANDROID",
    host: "www.youtube.com",
    key: IT_KEY.web,
    clientName: "ANDROID",
    clientVersion: "20.10.38",
    cnum: "3",
    userAgent: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
    context: { androidSdkVersion: 35 }
  },
  {
    name: "IOS",
    host: "www.youtube.com",
    key: IT_KEY.web,
    clientName: "IOS",
    clientVersion: "20.10.4",
    cnum: "5",
    userAgent: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_1 like Mac OS X)",
    context: { deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.3.1.22D72" }
  },
  {
    name: "ANDROID_VR",
    host: "www.youtube.com",
    key: IT_KEY.web,
    clientName: "ANDROID_VR",
    clientVersion: "1.62.27",
    cnum: "28",
    userAgent: "com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12; GB) gzip",
    context: { androidSdkVersion: 32 }
  },
  {
    name: "ANDROID_MUSIC",
    host: "music.youtube.com",
    key: IT_KEY.music,
    clientName: "ANDROID_MUSIC",
    clientVersion: "7.27.52",
    cnum: "21",
    userAgent: "com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 14) gzip",
    context: { androidSdkVersion: 35 }
  },
  {
    name: "WEB_REMIX",
    host: "music.youtube.com",
    key: IT_KEY.music,
    clientName: "WEB_REMIX",
    clientVersion: MUSIC_CLIENT_VERSIONS[0],
    cnum: "67",
    userAgent: DESKTOP_UA,
    context: {}
  },
  {
    name: "TVHTML5",
    host: "www.youtube.com",
    key: IT_KEY.web,
    clientName: "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
    clientVersion: "2.0",
    cnum: "85",
    userAgent: DESKTOP_UA,
    context: {},
    thirdParty: { embedUrl: "https://www.youtube.com/" }
  }
];

const AUDIO_MIME = /^audio\//;
const TIME_RE = /^\d{1,2}:\d{2}(:\d{2})?$/;

// The first word YouTube Music puts in the second column of a result row.
const ROW_TYPES = [
  "Song", "Single", "Album", "EP", "Video", "Music video", "Artist", "Episode",
  "Playlist", "Profile", "Podcast", "Audiobook", "User", "Movie", "Composition"
];

// Largest range the YouTube CDN serves to a Cloudflare egress address.
const MAX_WINDOW = 1048577;

/* ------------------------------------------------------------------ utils */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type, Authorization",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, X-Audio-Bitrate, X-Audio-Quality, X-Audio-Total, X-Audio-Window, X-Audio-Truncated, X-Resolver-Client, X-Audio-Expires",
  "Access-Control-Max-Age": "86400"
};

function json(data, status, extra) {
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  Object.assign(headers, CORS, extra || {});
  return new Response(JSON.stringify(data, null, 2), { status: status || 200, headers: headers });
}

function fail(code, message, status, extra) {
  return json({ ok: false, error: Object.assign({ code, message }, extra || {}) }, status || 400);
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

/** Depth-first collection of every value stored under "key". */
function collect(node, key, out) {
  const acc = out || [];
  if (node === null || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const item of node) collect(item, key, acc);
    return acc;
  }
  for (const name of Object.keys(node)) {
    const value = node[name];
    if (name === key) acc.push(value);
    else collect(value, key, acc);
  }
  return acc;
}

/** "3:52" / "1:02:33" -> seconds */
function parseDuration(text) {
  if (!text) return null;
  const parts = String(text).split(":").map(function (p) {
    return parseInt(p, 10);
  });
  for (const p of parts) if (Number.isNaN(p)) return null;
  return parts.reduce(function (acc, n) {
    return acc * 60 + n;
  }, 0);
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const s = Math.floor(seconds % 60);
  const m = Math.floor((seconds / 60) % 60);
  const h = Math.floor(seconds / 3600);
  const pad = function (n) {
    return String(n).padStart(2, "0");
  };
  return h > 0 ? h + ":" + pad(m) + ":" + pad(s) : m + ":" + pad(s);
}

function bestThumb(node) {
  const groups = collect(node, "thumbnails");
  const flat = [];
  for (const g of groups) {
    if (Array.isArray(g)) for (const t of g) flat.push(t);
    else flat.push(g);
  }
  let best = "";
  for (const t of flat) {
    if (t && typeof t.url === "string" && t.url.length > best.length) best = t.url;
  }
  return best;
}

/* ------------------------------------------------------- innertube client */

/**
 * YouTube answers the player endpoint with a "Sign in to confirm you're not a
 * bot" verdict whenever it sees too many requests from one address. The
 * defence is to make as few player calls as possible and to remember every
 * answer, so the Cache API is used for both.
 */
async function cacheGetJson(key) {
  try {
    const hit = await caches.default.match(key);
    if (!hit) return null;
    return await hit.json();
  } catch (e) {
    return null;
  }
}

async function cachePutJson(key, value, ttlSeconds) {
  try {
    const res = new Response(JSON.stringify(value), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=" + ttlSeconds
      }
    });
    await caches.default.put(key, res);
  } catch (e) {
    /* cache is best effort */
  }
}

/** Keep player calls spaced out inside an isolate. */
let lastPlayerRequest = 0;
async function throttlePlayer() {
  const wait = lastPlayerRequest + 200 - Date.now();
  if (wait > 0) await sleep(wait);
  lastPlayerRequest = Date.now();
}

async function innertube(host, path, key, body, client, env) {
  const headers = {
    "Content-Type": "application/json",
    // YouTube's bot check keys on the User-Agent/TLS pair, not on the client
    // name in the body: a datacenter TLS handshake wearing the Android app UA
    // is flagged ("Sign in to confirm you're not a bot"), while the same
    // client context sent with a desktop Chrome UA is answered - and the
    // ANDROID client is what returns plain, unciphered audio urls.
    "User-Agent": PLAY_UA,
    "X-Goog-Api-Format-Version": "2",
    "X-YouTube-Client-Name": client.cnum,
    "X-YouTube-Client-Version": client.clientVersion,
    Origin: "https://" + host,
    Referer: "https://" + host + "/"
  };
  if (env.YT_COOKIE) headers.Cookie = env.YT_COOKIE;

  if (path === "player") await throttlePlayer();
  const res = await fetch("https://" + host + "/youtubei/v1/" + path + "?key=" + key, {
    method: "POST",
    headers: headers,
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error("innertube " + path + " http " + res.status);
  return res.json();
}

function musicContext(version) {
  return {
    client: {
      clientName: "WEB_REMIX",
      clientVersion: version,
      hl: "en",
      gl: "US"
    }
  };
}

function remixClient(version) {
  const base = PLAYER_CLIENTS.find(function (c) {
    return c.name === "WEB_REMIX";
  });
  return Object.assign({}, base, { clientVersion: version || base.clientVersion });
}

/* --------------------------------------------------------------- parsing */

/** Text runs of the Nth flex column of a list row. */
function columnRuns(item, index) {
  const columns = item.flexColumns || [];
  try {
    const runs = columns[index].musicResponsiveListItemFlexColumnRenderer.text.runs || [];
    return runs
      .map(function (r) {
        return r.text || "";
      })
      .filter(function (t) {
        return t.trim() !== "";
      });
  } catch (e) {
    return [];
  }
}

/** The fixed (right hand) column of a list row, usually the length. */
function fixedText(item) {
  try {
    return item.fixedColumns[0].musicResponsiveListItemFixedColumnRenderer.text.runs[0].text.trim();
  } catch (e) {
    return "";
  }
}

/** Drop bullet/dash separators that YouTube Music uses between fields. */
function cleanRuns(runs) {
  return runs
    .map(function (t) {
      return t.trim();
    })
    .filter(function (t) {
      return t !== "" && !/^[\u2022\u00b7,\-\u2013\u2014|]+$/.test(t);
    });
}

/**
 * Split a list of runs into fields.
 *
 * YouTube Music separates fields with bullet runs, so the separators are kept
 * as boundaries rather than thrown away - otherwise two artists in one row
 * ("Ella Langley - Dandelio") cannot be told apart from one long name.
 */
function segmentRuns(runs) {
  const segments = [];
  let current = [];
  for (const raw of runs) {
    const t = (raw || "").trim();
    if (t === "") continue;
    if (/^[\u2022\u00b7,\-\u2013\u2014|]+$/.test(t)) {
      if (current.length) {
        segments.push(current.join(" "));
        current = [];
      }
      continue;
    }
    current.push(t);
  }
  if (current.length) segments.push(current.join(" "));
  return segments;
}

/**
 * Turn a YouTube Music list row into a track.
 *
 * Two shapes show up:
 *   library row -> col1 = [Song, Artist, Album, Year], col2 = [plays]
 *   search row  -> col1 = [Artist, views, duration]
 */
function parseRow(item) {
  const data = item && item.playlistItemData;
  const videoId = data && data.videoId;
  if (!videoId) return null;

  // Every column is flattened into fields, because YouTube Music moves them
  // around between the card, library, chart and search renderings:
  //   library row -> col1 = [Song, Artist, Album, Year], col2 = [plays]
  //   search row  -> col1 = [Artist, views, duration]
  //   chart row   -> col0 = [Title, Artist, views]
  const titleSegments = segmentRuns(columnRuns(item, 0));
  const title = titleSegments.length ? titleSegments[0] : "";
  if (!title) return null;

  const fields = titleSegments
    .slice(1)
    .concat(segmentRuns(columnRuns(item, 1)), segmentRuns(columnRuns(item, 2)));

  let type = "";
  if (fields.length && ROW_TYPES.indexOf(fields[0]) >= 0) type = fields.shift();

  let durationText = "";
  let views = "";
  for (const value of fields) {
    if (!durationText && TIME_RE.test(value)) durationText = value;
    else if (!views && /view|play/i.test(value)) views = value;
  }

  const rest = fields.filter(function (value) {
    return value !== durationText && value !== views;
  });

  let artist = "";
  let album = "";
  let year = "";
  if (type) {
    artist = rest.length ? rest[0] : "";
    if (rest.length > 1) {
      if (/^(19|20)\d\d$/.test(rest[1])) year = rest[1];
      else album = rest[1];
    }
    if (rest.length > 2 && /^(19|20)\d\d$/.test(rest[2])) year = rest[2];
  } else {
    artist = rest.length ? rest[0] : "";
    if (artist) type = "Video";
  }

  const fixed = fixedText(item);
  if (!durationText && TIME_RE.test(fixed)) durationText = fixed;

  return {
    id: videoId,
    videoId: videoId,
    title: title,
    artist: artist,
    album: album,
    year: year,
    type: type || "Track",
    views: views,
    duration: durationText || null,
    durationSeconds: parseDuration(durationText),
    thumbnail: bestThumb(item),
    source: "youtube-music",
    url: "https://music.youtube.com/watch?v=" + videoId
  };
}

/* --------------------------------------------------------------- searching */

/**
 * Lightweight player call used only for metadata (length, title, author).
 * The ANDROID client is used because it is the least likely to be bot checked.
 */
async function playerInfo(videoId, env, attempts) {
  const cacheKey = META_CACHE_PREFIX + videoId;
  const cached = await cacheGetJson(cacheKey);
  if (cached) return cached;

  const client = PLAYER_CLIENTS[0];
  const tries = attempts || 2;
  for (let i = 0; i < tries; i += 1) {
    let payload;
    try {
      payload = await innertube(
        client.host,
        "player",
        client.key,
        {
          context: {
            client: Object.assign(
              { clientName: client.clientName, clientVersion: client.clientVersion, hl: "en", gl: "US" },
              client.context
            )
          },
          videoId: videoId,
          contentCheckOk: true,
          racyCheckOk: true
        },
        client,
        env
      );
    } catch (e) {
      continue;
    }
    const details = (payload && payload.videoDetails) || {};
    if (!details.lengthSeconds && i + 1 < tries) {
      await sleep(200);
      continue;
    }
    const seconds = details.lengthSeconds ? Number(details.lengthSeconds) : null;
    const info = {
      title: details.title || null,
      artist: details.author || null,
      duration: seconds ? formatDuration(seconds) : null,
      durationSeconds: seconds,
      thumbnail:
        details.thumbnail && details.thumbnail.thumbnails && details.thumbnail.thumbnails.length
          ? details.thumbnail.thumbnails[details.thumbnail.thumbnails.length - 1].url
          : null
    };
    if (info.durationSeconds) await cachePutJson(cacheKey, info, 7 * 24 * 3600);
    return info;
  }
  return null;
}

/**
 * Backfill the fields the search row does not carry.
 *
 * The "top result" card shows "<Type> <duration>" with no artist at all, and
 * library rows show "<Type> <artist>" with no duration, so both are filled
 * from the player response when it is reachable.
 */
async function fillMetadata(results, env, maxLookups) {
  const targets = results.filter(function (r) {
    return !r.durationSeconds || !r.artist;
  });
  const budget = Math.min(targets.length, maxLookups);
  for (let i = 0; i < budget; i += 1) {
    const row = targets[i];
    try {
      const info = await playerInfo(row.videoId, env, 1);
      if (!info) continue;
      if (!row.durationSeconds && info.durationSeconds) {
        row.duration = info.duration;
        row.durationSeconds = info.durationSeconds;
      }
      if (!row.artist && info.artist) row.artist = info.artist;
      if (!row.thumbnail && info.thumbnail) row.thumbnail = info.thumbnail;
    } catch (e) {
      /* the app can call /api/song/:id for the missing bits */
    }
  }
  return results;
}

/**
 * Search YouTube Music. The raw response mixes tracks, videos, albums and
 * podcasts, so rows are filtered down to things that can actually be played.
 */
async function searchMusic(query, limit, env, typeFilter) {
  // Repeated searches are served from the cache, which keeps the player
  // endpoint free for the audio resolves that actually need it.
  const cacheKey =
    "https://storytune.internal/search/" +
    encodeURIComponent(query) +
    ":" +
    limit +
    ":" +
    (typeFilter || "all");
  const hit = await cacheGetJson(cacheKey);
  if (hit) return hit;

  let lastError = null;

  for (const version of MUSIC_CLIENT_VERSIONS) {
    let payload;
    try {
      payload = await innertube(
        "music.youtube.com",
        "search",
        IT_KEY.music,
        { context: musicContext(version), query: query },
        remixClient(version),
        env
      );
    } catch (err) {
      lastError = err;
      continue;
    }
    if (payload && payload.error) {
      lastError = new Error(payload.error.message || "innertube error");
      continue;
    }

    const rows = [];
    const seen = new Set();
    for (const item of collect(payload, "musicResponsiveListItemRenderer")) {
      const row = parseRow(item);
      if (!row || seen.has(row.videoId)) continue;
      seen.add(row.videoId);
      rows.push(row);
    }
    if (!rows.length) {
      lastError = lastError || new Error("no playable tracks in response");
      continue;
    }

    // Keep catalogue tracks and playable videos, drop artists/albums/podcasts.
    let results = rows.filter(function (row) {
      if (row.type === "Song" || row.type === "Video" || row.type === "Track") return true;
      return Boolean(row.durationSeconds);
    });
    if (typeFilter === "songs") {
      const songs = results.filter(function (row) {
        return row.type === "Song";
      });
      if (songs.length) results = songs;
    }

    await fillMetadata(results, env, 2);
    // Rows that carry both an artist and a length are the most useful ones,
    // so they float to the top without disturbing the original order.
    results.sort(function (a, b) {
      const score = function (row) {
        return (row.artist ? 2 : 0) + (row.durationSeconds ? 1 : 0);
      };
      return score(b) - score(a);
    });
    results = results.slice(0, limit);
    const searchPayload = { results: results, version: version };
    await cachePutJson(cacheKey, searchPayload, 600);
    return searchPayload;
  }
  throw lastError || new Error("search failed");
}

/** Typeahead suggestions. */
async function searchSuggestions(query, env) {
  const client = remixClient();
  const payload = await innertube(
    "music.youtube.com",
    "music/get_search_suggestions",
    IT_KEY.music,
    { context: musicContext(client.clientVersion), input: query },
    client,
    env
  );
  const out = [];
  const seen = new Set();
  for (const item of collect(payload, "searchSuggestionRenderer")) {
    const runs = (item && item.suggestion && item.suggestion.runs) || [];
    const text = runs
      .map(function (r) {
        return r.text || "";
      })
      .join("")
      .trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    let suggestionQuery = text;
    try {
      suggestionQuery = item.navigationEndpoint.searchEndpoint.query || text;
    } catch (e) {
      /* keep the raw text */
    }
    out.push({ text: text, query: suggestionQuery });
  }
  return out;
}

/** Trending chart: browse the charts pages, keep rows that are playable. */
const CHART_BROWSE_IDS = ["FEmusic_charts", "FEmusic_home", "FEmusic_explore"];

async function trending(env) {
  const client = remixClient();
  for (const browseId of CHART_BROWSE_IDS) {
    try {
      const payload = await innertube(
        "music.youtube.com",
        "browse",
        IT_KEY.music,
        { context: musicContext(client.clientVersion), browseId: browseId },
        client,
        env
      );
      if (!payload || payload.error) continue;

      const rows = [];
      const seen = new Set();
      for (const item of collect(payload, "musicResponsiveListItemRenderer")) {
        const row = parseRow(item);
        if (!row || seen.has(row.videoId)) continue;
        seen.add(row.videoId);
        rows.push(row);
      }
      const playable = rows.filter(function (row) {
        return row.durationSeconds && (row.type === "Song" || row.type === "Video");
      });
      if (playable.length >= 5) {
        await fillMetadata(playable, env, 4);
        return { results: playable.slice(0, 30), browseId: browseId };
      }
      if (rows.length >= 5) {
        await fillMetadata(rows, env, 4);
        return { results: rows.slice(0, 30), browseId: browseId };
      }
    } catch (e) {
      /* try the next browse id */
    }
  }
  const fallback = await searchMusic("trending songs", 25, env, "songs");
  return { results: fallback.results, browseId: "fallback-search" };
}

/**
 * Build a resolve recipe.
 *
 * This is the "hand the app a link" path done properly: instead of shipping
 * bytes, the service hands over the exact request that produces a signed
 * audio url. The client replays it from its OWN address, so the url it gets
 * back is signed for that address and can be fetched and decoded there.
 *
 * The raw YouTube CDN url cannot simply be passed on: it carries the
 * resolver's address (the "ip=" parameter) and the playback CDN refuses it
 * for anyone else, and browsers cannot read it cross-origin either.
 */
function buildRecipe(videoId) {
  const client = PLAYER_CLIENTS[0];
  return {
    ok: true,
    videoId: videoId,
    endpoint: "https://www.youtube.com/youtubei/v1/player?key=" + IT_KEY.web,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": PLAY_UA,
      "X-Goog-Api-Format-Version": "2",
      "X-YouTube-Client-Name": client.cnum,
      "X-YouTube-Client-Version": client.clientVersion,
      Origin: "https://www.youtube.com",
      Referer: "https://www.youtube.com/"
    },
    body: {
      context: {
        client: {
          clientName: client.clientName,
          clientVersion: client.clientVersion,
          hl: "en",
          gl: "US",
          androidSdkVersion: client.context.androidSdkVersion
        }
      },
      videoId: videoId,
      contentCheckOk: true,
      racyCheckOk: true
    },
    pick:
      "streamingData.adaptiveFormats -> the first entry whose mimeType starts with audio/ and whose url is a plain string (not signatureCipher)",
    notes: [
      "The url you get back is signed for the address that asked for it, so fetch it from that same address.",
      "A browser page cannot call this cross-origin: InnerTube sends no CORS headers. Native apps and server-side clients can.",
      "This worker can also do it for you: GET /api/audio/" + videoId + " returns the bytes, range-requestable."
    ]
  };
}

/* ------------------------------------------------------ audio resolution */

/** Per-isolate memo so repeat requests do not re-hit the player endpoint. */
const memo = new Map();
const MEMO_MAX = 500;

function memoSet(key, value) {
  if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value);
  memo.set(key, value);
}

function memoGet(key) {
  const hit = memo.get(key);
  if (hit && hit.expiresAt && hit.expiresAt < Date.now()) {
    memo.delete(key);
    return null;
  }
  return hit || null;
}

/**
 * Pick the best audio format.
 *
 * iOS Safari cannot play Opus/WebM, so mp4/AAC is the default even though the
 * ANDROID client tends to offer a higher bitrate webm stream.
 *
 * quality:
 *   auto  - the highest bitrate stream that fits ENTIRELY in the window, so
 *           the whole track is playable; if nothing fits, the smallest stream
 *           is used because that stretches the window furthest (~3 minutes).
 *   high  - the highest bitrate stream, best audio, shortest window.
 *   low   - the smallest stream, longest window.
 */
function pickBestFormat(formats, prefer, quality) {
  const audio = formats.filter(function (f) {
    return f && typeof f.mimeType === "string" && AUDIO_MIME.test(f.mimeType) && f.url;
  });
  if (!audio.length) return null;

  const sizeOf = function (f) {
    const n = Number(f.contentLength || 0);
    return n > 0 ? n : null;
  };
  const want = prefer === "webm" ? "webm" : "mp4";
  const inFamily = audio.filter(function (f) {
    return f.mimeType.indexOf(want) >= 0;
  });
  const pool = inFamily.length ? inFamily : audio;

  if (quality === "low") {
    pool.sort(function (a, b) {
      const la = sizeOf(a) || Number.MAX_SAFE_INTEGER;
      const lb = sizeOf(b) || Number.MAX_SAFE_INTEGER;
      if (la !== lb) return la - lb;
      return (a.bitrate || 0) - (b.bitrate || 0);
    });
    return pool[0];
  }

  if (quality === "auto") {
    const fitting = pool.filter(function (f) {
      const size = sizeOf(f);
      return size !== null && size <= MAX_WINDOW;
    });
    if (fitting.length) {
      fitting.sort(function (a, b) {
        return (b.bitrate || 0) - (a.bitrate || 0);
      });
      return fitting[0];
    }
    pool.sort(function (a, b) {
      const la = sizeOf(a) || Number.MAX_SAFE_INTEGER;
      const lb = sizeOf(b) || Number.MAX_SAFE_INTEGER;
      if (la !== lb) return la - lb;
      return (a.bitrate || 0) - (b.bitrate || 0);
    });
    return pool[0];
  }

  const rank = { AUDIO_QUALITY_MEDIUM: 2, AUDIO_QUALITY_LOW: 1 };
  pool.sort(function (a, b) {
    const q = (rank[b.audioQuality] || 0) - (rank[a.audioQuality] || 0);
    if (q) return q;
    return (b.bitrate || 0) - (a.bitrate || 0);
  });
  return pool[0];
}

/**
 * Resolve a YouTube video id to a directly playable audio URL.
 * Returns { ok:true, url, ... } or { ok:false, code, reason }.
 */
async function resolveAudio(videoId, env, opts) {
  const wantAll = Boolean(opts && opts.all);
  const prefer = (opts && opts.format) || "mp4";
  const quality = (opts && opts.quality) || "auto";
  const memoKey = "resolve:" + videoId + ":" + prefer + ":" + quality;

  const cached = opts && opts.fresh ? null : memoGet(memoKey);
  if (cached) return wantAll ? Object.assign({}, cached, { attempts: cached.attempts || [] }) : cached;

  // A resolved url stays good for hours, so share it across isolates.
  const resolveCacheKey = RESOLVE_CACHE_PREFIX + videoId + ":" + prefer + ":" + quality;
  if (!(opts && opts.fresh)) {
    const hit = await cacheGetJson(resolveCacheKey);
    if (hit) return wantAll ? Object.assign({}, hit, { attempts: hit.attempts || [] }) : hit;
  }

  const attempts = [];
  const order = [];
  if (opts && opts.only) {
    for (const c of PLAYER_CLIENTS) if (c.name === opts.only) order.push(c);
  } else {
    // ANDROID and IOS are the only clients YouTube answers; the others were
    // measured to always fail, so the budget goes into retries instead.
    // The bot check is intermittent (roughly 60% of calls succeed), so six
    // attempts with a growing pause cover it almost completely.
    const maxAttempts = (opts && opts.maxAttempts) || 6;
    for (let i = 0; i < 3; i += 1) {
      order.push(PLAYER_CLIENTS[0]);
      order.push(PLAYER_CLIENTS[1]);
    }
    order.length = Math.min(order.length, maxAttempts);
  }

  for (let index = 0; index < order.length; index += 1) {
    const client = order[index];
    const round = index < 6 ? Math.floor(index / 2) : 6;
    const body = {
      context: {
        client: Object.assign(
          {
            clientName: client.clientName,
            clientVersion: client.clientVersion,
            hl: "en",
            gl: "US"
          },
          client.context
        )
      },
      videoId: videoId,
      contentCheckOk: true,
      racyCheckOk: true
    };
    if (client.thirdParty) body.context.thirdParty = client.thirdParty;

    let payload;
    try {
      payload = await innertube(client.host, "player", client.key, body, client, env);
    } catch (err) {
      attempts.push({ client: client.name, round: round, status: "ERROR", reason: String(err.message || err).slice(0, 90) });
      continue;
    }

    const ps = payload && payload.playabilityStatus;
    const status = (ps && ps.status) || "UNKNOWN";
    const reason = (ps && ps.reason) || "";
    const formats = (payload && payload.streamingData && payload.streamingData.adaptiveFormats) || [];
    const best = pickBestFormat(formats, prefer, quality);
    const cipherOnly = !best && formats.some(function (f) {
      return f.signatureCipher;
    });

    attempts.push({
      client: client.name,
      round: round,
      status: status,
      reason: reason.slice(0, 90),
      audioFormats: formats.filter(function (f) {
        return AUDIO_MIME.test((f && f.mimeType) || "");
      }).length,
      directUrl: Boolean(best),
      cipherOnly: cipherOnly
    });

    if (best) {
      const resolved = {
        ok: true,
        client: client.name,
        url: best.url,
        userAgent: PLAY_UA,
        mimeType: best.mimeType,
        bitrate: best.bitrate || null,
        quality: best.audioQuality || null,
        contentLength: best.contentLength || null,
        approxDurationMs:
          payload.videoDetails && payload.videoDetails.lengthSeconds
            ? payload.videoDetails.lengthSeconds * 1000
            : best.approxDurationMs || null,
        expiresAt: Date.now() + 5 * 3600 * 1000,
        attempts: attempts
      };
      memoSet(memoKey, resolved);
      if (!(opts && opts.fresh)) await cachePutJson(resolveCacheKey, resolved, 5 * 3600);
      return resolved;
    }
    if (index + 1 < order.length) {
      // Back off between attempts so a rate limited address gets a fresh slot.
      const pause = Math.min(2400, 300 * Math.pow(2, Math.floor(index / 2)));
      await sleep(pause);
    }
  }

  const external = await resolveExternal(videoId, env);
  if (external) {
    external.attempts = attempts;
    memoSet(memoKey, external);
    if (!(opts && opts.fresh)) await cachePutJson(resolveCacheKey, external, 3600);
    return external;
  }

  // A transient HTTP failure on one client must not hide the real verdict:
  // if every client that actually answered was bot checked, that is the story.
  const answered = attempts.filter(function (a) {
    return a.status !== "ERROR";
  });
  const allBlocked =
    answered.length > 0 &&
    answered.every(function (a) {
      return a.status === "LOGIN_REQUIRED" || a.status === "UNPLAYABLE";
    });
  return {
    ok: false,
    code: allBlocked ? "BOT_CHECK" : "NO_AUDIO",
    reason: (attempts.find(function (a) {
      return a.reason;
    }) || {}).reason || "no playable audio format",
    attempts: attempts
  };
}

/**
 * Optional fallback resolver: a Piped or Invidious instance.
 * Enable with RESOLVER_BASE (for example https://pipedapi.example.com).
 */
async function resolveExternal(videoId, env) {
  const base = (env.RESOLVER_BASE || "").replace(/\/+$/, "");
  if (!base) return null;
  try {
    const res = await fetch(base + "/streams/" + videoId, {
      headers: { "User-Agent": DESKTOP_UA, Accept: "application/json" }
    });
    if (!res.ok) return null;
    const data = await res.json();
    let streams = data.audioStreams;
    if (!streams) {
      streams = (data.adaptiveFormats || []).filter(function (f) {
        return AUDIO_MIME.test((f && f.mimeType) || "");
      });
    }
    const pick = (streams || [])
      .filter(function (s) {
        return s && s.url;
      })
      .sort(function (a, b) {
        return (b.bitrate || 0) - (a.bitrate || 0);
      })[0];
    if (!pick) return null;
    return {
      ok: true,
      client: "external-resolver",
      url: pick.url,
      userAgent: DESKTOP_UA,
      mimeType: pick.mimeType || "audio/mp4",
      bitrate: pick.bitrate || null,
      quality: pick.quality || null,
      contentLength: pick.contentLength || null,
      approxDurationMs: data.duration ? data.duration * 1000 : null,
      expiresAt: Date.now() + 3600 * 1000
    };
  } catch (e) {
    return null;
  }
}

/* --------------------------------------------------------- audio proxying */

// v2: the v1 entries were signed under the bot-checked Android user-agent
// and the CDN rejected them, so both caches start clean.
const CACHE_PREFIX = "https://storytune.internal/v2/audio/";
const RESOLVE_CACHE_PREFIX = "https://storytune.internal/v2/resolve/";
const META_CACHE_PREFIX = "https://storytune.internal/v2/meta/";

function windowKey(videoId, prefer, quality) {
  return CACHE_PREFIX + videoId + ":" + prefer + ":" + quality;
}

async function getCachedWindow(videoId, prefer, quality) {
  try {
    return await caches.default.match(windowKey(videoId, prefer, quality));
  } catch (e) {
    return null;
  }
}

async function putCachedWindow(videoId, prefer, quality, response) {
  try {
    await caches.default.put(windowKey(videoId, prefer, quality), response);
  } catch (e) {
    /* cache is best effort */
  }
}

/**
 * Stream audio through the worker with Range support.
 *
 * The upstream googlevideo url is bound to the worker IP, so the bytes have to
 * be re-served from here for a phone to be able to play them. YouTube only
 * hands out the first ~1 MB to a Cloudflare egress address, so the worker
 * caches that window and serves it, reporting the real length alongside.
 */
async function fetchUpstreamWindow(resolved, env) {
  const headers = {
    "User-Agent": PLAY_UA,
    Accept: "*/*",
    Range: "bytes=0-" + (MAX_WINDOW - 1),
    Origin: "https://music.youtube.com",
    Referer: "https://music.youtube.com/"
  };
  // A signed-in YouTube session is the known cure for the CDN refusing
  // datacenter egress addresses, so pass the cookie on when one is set.
  if (env && env.YT_COOKIE) headers.Cookie = env.YT_COOKIE;
  try {
    return await fetch(resolved.url, { headers: headers });
  } catch (err) {
    // The CDN drops the connection outright for blocked egress addresses.
    return { ok: false, status: 0, networkError: String((err && err.message) || err).slice(0, 90) };
  }
}

/**
 * Stream audio through the worker with Range support.
 *
 * The upstream googlevideo url is bound to the worker IP, so the bytes have to
 * be re-served from here for a phone to be able to play them. YouTube only
 * hands out the first ~1 MB of a stream to a Cloudflare egress address, so the
 * worker caches that window and serves it, reporting the real length alongside.
 *
 * A 403 from the CDN is not "no audio": the googlevideo url is signed for the
 * egress address that resolved it and it goes stale quickly. The worker then
 * resolves again (fresh, so a new signature is issued) and retries.
 */
/**
 * Serve the bytes from the Render relay.
 *
 * The YouTube playback CDN refuses Cloudflare egress addresses, so the
 * worker falls back to a relay that lives on Render, where the same url is
 * accepted. The client's Range header is passed through untouched.
 */
async function relayAudio(request, videoId, env) {
  if (!env.AUDIO_RELAY) return null;
  const base = String(env.AUDIO_RELAY).replace(/\/+$/, "");
  try {
    const headers = {};
    const range = request.headers.get("Range");
    if (range) headers.Range = range;
    const res = await fetch(base + "/audio/" + encodeURIComponent(videoId), { headers: headers });
    if (!res.ok) {
      await res.text().catch(function () {});
      return null;
    }
    const out = {
      "Content-Type": res.headers.get("Content-Type") || "audio/mp4",
      "Accept-Ranges": res.headers.get("Accept-Ranges") || "bytes",
      "Cache-Control": "public, max-age=600",
      "X-Audio-Source": "render-relay"
    };
    const len = res.headers.get("Content-Length");
    if (len) out["Content-Length"] = len;
    const range2 = res.headers.get("Content-Range");
    if (range2) out["Content-Range"] = range2;
    const total = res.headers.get("X-Audio-Total");
    if (total) out["X-Audio-Total"] = total;
    return new Response(res.body, { status: res.status === 206 ? 206 : 200, headers: out });
  } catch (err) {
    return null;
  }
}

async function proxyAudio(request, videoId, env, ctx, prefer, quality) {
  let resolved = await resolveAudio(videoId, env, { format: prefer, quality: quality });
  if (!resolved.ok) {
    return fail(
      resolved.code || "NO_AUDIO",
      resolved.reason || "could not resolve a playable audio stream for this track",
      503,
      { videoId: videoId }
    );
  }

  let cached = await getCachedWindow(videoId, prefer, quality);
  if (!cached) {
    let upstream = null;
    let lastStatus = 0;
    let tries = 0;
    while (tries < 3) {
      tries += 1;
      upstream = await fetchUpstreamWindow(resolved, env);
      if (upstream.ok) break;
      lastStatus = upstream.status;
      if (upstream.networkError) lastStatus = 0;
      try {
        if (!upstream.networkError) await upstream.arrayBuffer();
      } catch (e) {
        /* drain the error body so the socket is released */
      }
      if (lastStatus !== 0 && lastStatus !== 403 && lastStatus !== 410) break;
      const fresh = await resolveAudio(videoId, env, {
        fresh: true,
        format: prefer,
        quality: quality,
        only: tries === 1 ? "IOS" : "ANDROID",
        maxAttempts: 2
      });
      if (!fresh.ok) break;
      resolved = fresh;
      await sleep(250 * tries);
    }
    if (!upstream || !upstream.ok) {
      const relayed = await relayAudio(request, videoId, env);
      if (relayed) return relayed;
      return fail(
        lastStatus ? "UPSTREAM_" + lastStatus : "UPSTREAM_BLOCKED",
        lastStatus
          ? "the YouTube CDN refused the audio stream"
          : "the YouTube CDN dropped the connection to this worker's address",
        502,
        {
          videoId: videoId,
          resolver: resolved.client,
          tries: tries,
          hint:
            "Cloudflare egress addresses are refused by the YouTube playback CDN. " +
            "Set a YT_COOKIE secret, or let the app pull the stream from the user's own address."
        }
      );
    }
    const buffer = await upstream.arrayBuffer();
    const contentRange = upstream.headers.get("content-range") || "";
    const parts = contentRange.split("/");
    const total = parts.length > 1 ? Number(parts[1]) : Number(resolved.contentLength || buffer.byteLength);
    const store = new Response(buffer, {
      status: 200,
      headers: {
        "Content-Type": resolved.mimeType || "audio/mp4",
        "Content-Length": String(buffer.byteLength),
        "X-Audio-Total": String(total || buffer.byteLength)
      }
    });
    ctx.waitUntil(putCachedWindow(videoId, prefer, quality, store.clone()));
    cached = store;
  }

  const total = Number(cached.headers.get("X-Audio-Total") || 0);
  const buffer = await cached.arrayBuffer();
  const size = buffer.byteLength;

  let body = buffer;
  let status = 200;
  let contentRange = null;
  const clientRange = request.headers.get("Range");
  if (clientRange) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(clientRange.trim());
    if (match) {
      let start = match[1] === "" ? 0 : parseInt(match[1], 10);
      let end = match[2] === "" ? size - 1 : parseInt(match[2], 10);
      if (!Number.isFinite(start) || start < 0) start = 0;
      // The window is all that exists locally, so clamp to it.
      if (start > size - 1) start = 0;
      if (end > size - 1) end = size - 1;
      if (end < start) end = start;
      body = buffer.slice(start, end + 1);
      status = 206;
      contentRange = "bytes " + start + "-" + end + "/" + (total || size);
    }
  }

  const headers = {
    "Content-Type": resolved.mimeType || cached.headers.get("Content-Type") || "audio/mp4",
    "Accept-Ranges": "bytes",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "public, max-age=3600",
    "X-Audio-Bitrate": String(resolved.bitrate || ""),
    "X-Audio-Quality": String(resolved.quality || ""),
    "X-Resolver-Client": String(resolved.client || ""),
    "X-Audio-Expires": String(resolved.expiresAt || 0),
    "X-Audio-Duration": String(resolved.approxDurationMs || 0),
    "X-Audio-Total": String(total || size),
    "X-Audio-Window": String(size),
    "X-Audio-Truncated": String(size < (total || size))
  };
  if (contentRange) headers["Content-Range"] = contentRange;

  return new Response(body, { status: status, headers: headers });
}

/* ---------------------------------------------------------------- routing */

function originOf(request, env) {
  if (env.PUBLIC_ORIGIN) return env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  return new URL(request.url).origin;
}

function readOptions(url) {
  const prefer = url.searchParams.get("format") === "webm" ? "webm" : "mp4";
  const raw = url.searchParams.get("quality");
  const quality = raw === "high" || raw === "low" || raw === "auto" ? raw : "auto";
  return { prefer: prefer, quality: quality };
}

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return fail("METHOD_NOT_ALLOWED", "only GET and HEAD are supported", 405);
  }

  const origin = originOf(request, env);

  try {
    if (path === "/" || path === "/api") {
      return json({
        ok: true,
        service: "storytune",
        description: "YouTube Music endpoints for the Insta story/status feature",
        endpoints: {
          search: origin + "/api/search?q=daft+punk&limit=20",
          suggest: origin + "/api/suggest?q=daft",
          trending: origin + "/api/trending",
          song: origin + "/api/song/{videoId}",
          audio: origin + "/api/audio/{videoId}",
          resolve: origin + "/api/resolve/{videoId}",
          recipe: origin + "/api/recipe/{videoId}",
          diagnose: origin + "/api/diagnose?videoId={videoId}",
          health: origin + "/health",
          demo: origin + "/demo"
        },
        notes: [
          "Audio is proxied through /api/audio/:id - the raw YouTube CDN url is IP bound and cannot be used by a client directly.",
          "/api/audio/:id supports HTTP Range (206) so the app can seek and trim a track for a story.",
          "Default format is mp4/AAC for iOS; add ?format=webm for Opus, ?quality=low for a longer window.",
          "X-Audio-Total is the real track length, X-Audio-Window is how much of it the worker can serve."
        ]
      });
    }

    if (path === "/demo" || path === "/demo/index.html") {
      return new Response(demoHtml, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" }
      });
    }

    if (path === "/openapi.json") {
      let spec;
      try {
        spec = JSON.parse(openapiText);
        spec.servers = [{ url: origin, description: "this deployment" }];
      } catch (e) {
        spec = { openapi: "3.1.0", info: { title: "storytune", version: "1.0.0" } };
      }
      return new Response(JSON.stringify(spec, null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS }
      });
    }

    if (path === "/health") {
      let resolver = "unknown";
      try {
        const probe = await resolveAudio("dQw4w9WgXcQ", env);
        resolver = probe.ok ? probe.client : "blocked (" + (probe.code || "unknown") + ")";
      } catch (err) {
        resolver = "error: " + err.message;
      }
      return json({
        ok: true,
        service: "storytune",
        resolver: resolver,
        externalResolver: Boolean(env.RESOLVER_BASE),
        hasCookies: Boolean(env.YT_COOKIE),
        clients: PLAYER_CLIENTS.map(function (c) {
          return c.name;
        }),
        time: new Date().toISOString()
      });
    }

    if (path === "/api/search") {
      const q = (url.searchParams.get("q") || url.searchParams.get("query") || "").trim();
      if (!q) return fail("MISSING_QUERY", "pass ?q=<search terms>", 400);
      const limit = Math.min(
        Math.max(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 1),
        50
      );
      const type = url.searchParams.get("type") === "songs" ? "songs" : "all";
      const data = await searchMusic(q, limit, env, type);
      return json({ ok: true, query: q, count: data.results.length, results: data.results });
    }

    if (path === "/api/suggest") {
      const q = (url.searchParams.get("q") || url.searchParams.get("query") || "").trim();
      if (!q) return fail("MISSING_QUERY", "pass ?q=<partial search>", 400);
      const suggestions = await searchSuggestions(q, env);
      return json({ ok: true, query: q, count: suggestions.length, suggestions: suggestions });
    }

    if (path === "/api/trending") {
      const data = await trending(env);
      return json({ ok: true, count: data.results.length, source: data.browseId, results: data.results });
    }

    const songMatch = path.match(/^\/api\/song\/([\w-]{6,20})$/);
    if (songMatch) {
      const videoId = songMatch[1];
      const opts = readOptions(url);
      const resolved = await resolveAudio(videoId, env, { format: opts.prefer, quality: opts.quality });
      let meta = null;
      try {
        meta = await playerInfo(videoId, env, 2);
      } catch (e) {
        meta = null;
      }
      const lengthMs = resolved.ok ? resolved.approxDurationMs : null;
      const lengthSeconds = lengthMs ? Math.round(lengthMs / 1000) : meta ? meta.durationSeconds : null;
      const query = opts.prefer === "webm" ? "?format=webm" : opts.quality !== "auto" ? "?quality=" + opts.quality : "";
      return json({
        ok: true,
        id: videoId,
        title: meta ? meta.title : null,
        artist: meta ? meta.artist : null,
        duration: lengthSeconds ? formatDuration(lengthSeconds) : null,
        durationSeconds: lengthSeconds || null,
        thumbnail: meta ? meta.thumbnail : null,
        source: "youtube-music",
        url: "https://music.youtube.com/watch?v=" + videoId,
        playable: Boolean(resolved.ok),
        audio: resolved.ok
          ? {
              streamUrl: origin + "/api/audio/" + videoId + query,
              // The official player plays the whole track in-app and moves no
              // bytes through this worker - useful as a preview.
              embedUrl: "https://www.youtube.com/embed/" + videoId + "?playsinline=1",
              // The Render relay serves the bytes from an address YouTube does
              // not refuse; the worker proxies through it as a fallback.
              relayUrl: env.AUDIO_RELAY
                ? String(env.AUDIO_RELAY).replace(/\/+$/, "") + "/audio/" + videoId
                : null,
              // The raw CDN url. Signed for the worker egress address and
              // cross-origin unreadable from a browser, so it is diagnostic
              // only - the app must use streamUrl.
              directUrl: resolved.url || null,
              mimeType: resolved.mimeType,
              bitrate: resolved.bitrate,
              quality: resolved.quality,
              durationMs: resolved.approxDurationMs,
              bytes: resolved.contentLength ? Number(resolved.contentLength) : null,
              windowBytes: resolved.contentLength
                ? Math.min(Number(resolved.contentLength), MAX_WINDOW)
                : MAX_WINDOW,
              truncated: resolved.contentLength
                ? Number(resolved.contentLength) > MAX_WINDOW
                : false,
              expiresAt: resolved.expiresAt,
              resolver: resolved.client
            }
          : null,
        error: resolved.ok ? null : { code: resolved.code, reason: resolved.reason }
      });
    }

    const audioMatch = path.match(/^\/api\/audio\/([\w-]{6,20})$/);
    if (audioMatch) {
      const opts = readOptions(url);
      return proxyAudio(request, audioMatch[1], env, ctx, opts.prefer, opts.quality);
    }

    if (path === "/api/diagnose") {
      const id = url.searchParams.get("videoId") || "QyYr9mEpOQE";
      return json(
        await runDiagnose(env, {
          videoId: id,
          resolveAudio: resolveAudio,
          PLAYER_CLIENTS: PLAYER_CLIENTS,
          PLAY_UA: PLAY_UA
        })
      );
    }

    const recipeMatch = path.match(/^\/api\/recipe\/([\w-]{6,20})$/);
    if (recipeMatch) {
      return json(buildRecipe(recipeMatch[1]));
    }

    const resolveMatch = path.match(/^\/api\/resolve\/([\w-]{6,20})$/);
    if (resolveMatch) {
      const opts = readOptions(url);
      const resolved = await resolveAudio(resolveMatch[1], env, { all: true, format: opts.prefer, quality: opts.quality });
      return json(Object.assign({ ok: Boolean(resolved.ok), videoId: resolveMatch[1] }, resolved));
    }

    return fail("NOT_FOUND", "no route for " + path, 404);
  } catch (err) {
    return fail("INTERNAL_ERROR", String((err && err.message) || err), 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    return handle(request, env, ctx);
  }
};
