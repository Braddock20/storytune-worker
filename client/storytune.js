/**
 * StoryTune client - drop-in module for the Insta story composer.
 *
 * Zero dependencies. Works in the browser, React Native and Node 18+.
 *
 *   import { StoryTune } from "./client/storytune.js";
 *   const music = new StoryTune();
 *   const { results } = await music.search("daft punk");
 *   const song = await music.song(results[0].videoId);
 *   audio.src = song.audio.streamUrl;
 *
 * The service is standalone: the app talks to it directly and no audio bytes
 * ever travel through the Render service.
 */

const DEFAULT_BASE = "https://music.gemi.name.ng";
const DEFAULT_MIRROR = "https://storytune.talesapi.workers.dev";
// The Render relay serves the bytes from an address YouTube does not refuse.
const DEFAULT_RELAY = "https://storytune-relay.onrender.com";

export class StoryTune {
  constructor(options = {}) {
    this.base = String(options.baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
    this.mirrors = (options.mirrors || [DEFAULT_MIRROR]).filter(Boolean);
    this.fetchImpl = options.fetch || (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);
    this.format = options.format || "mp4";
    this.quality = options.quality || "auto";
    this.relay = options.relay === false ? null : options.relay || DEFAULT_RELAY;
  }

  buildUrl(base, path, params) {
    const url = new URL(base + path);
    for (const key of Object.keys(params || {})) {
      const value = params[key];
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  async request(path, params) {
    if (!this.fetchImpl) throw new Error("no fetch implementation available");

    const attempt = async (base) => {
      const res = await this.fetchImpl(this.buildUrl(base, path, params));
      const body = await res.json().catch(() => ({ ok: false, error: { code: "BAD_JSON", message: "non json response" } }));
      if (!res.ok || body.ok === false) {
        const err = new Error((body.error && body.error.message) || "storytune request failed");
        err.code = (body.error && body.error.code) || "HTTP_" + res.status;
        err.status = res.status;
        throw err;
      }
      return body;
    };

    try {
      return await attempt(this.base);
    } catch (err) {
      // A DNS or TLS failure on the custom domain should not kill the feature:
      // the workers.dev mirror serves the identical API.
      const isNetworkError = err instanceof TypeError || err.code === "ENOTFOUND" || err.code === "ECONNREFUSED";
      if (!isNetworkError) throw err;
      for (const mirror of this.mirrors) {
        try {
          return await attempt(mirror);
        } catch (e) {
          /* try the next mirror */
        }
      }
      throw err;
    }
  }

  /** Search YouTube Music. type: "all" | "songs" */
  search(query, options = {}) {
    return this.request("/api/search", {
      q: query,
      limit: options.limit || 20,
      type: options.type || "all"
    });
  }

  /** Typeahead suggestions for the search box. */
  suggest(query) {
    return this.request("/api/suggest", { q: query });
  }

  /** Chart / trending tracks. */
  trending() {
    return this.request("/api/trending", {});
  }

  /** Track metadata plus the playable stream url. */
  song(videoId, options = {}) {
    return this.request("/api/song/" + encodeURIComponent(videoId), {
      format: options.format || this.format,
      quality: options.quality || this.quality
    });
  }

  /** The proxied audio url to hand to an <audio> element or expo-av. */
  audioUrl(videoId, options = {}) {
    const format = options.format || this.format;
    const quality = options.quality || this.quality;
    const query = [];
    if (format !== "mp4") query.push("format=" + format);
    if (quality !== "high") query.push("quality=" + quality);
    return this.base + "/api/audio/" + encodeURIComponent(videoId) + (query.length ? "?" + query.join("&") : "");
  }

  /** Same as audioUrl, but also the mirror hosts - use as a fallback list. */
  audioUrls(videoId, options = {}) {
    const format = options.format || this.format;
    const quality = options.quality || this.quality;
    const query = [];
    if (format !== "mp4") query.push("format=" + format);
    if (quality !== "high") query.push("quality=" + quality);
    const suffix = query.length ? "?" + query.join("&") : "";
    const path = "/api/audio/" + encodeURIComponent(videoId) + suffix;
    const urls = [this.base + path].concat(this.mirrors.map(function (m) { return m + path; }));
    // The relay serves the same bytes from a Render address.
    if (this.relay) urls.push(this.relay + "/audio/" + encodeURIComponent(videoId));
    return urls;
  }

  /** The Render relay url for a track - the bytes come from a non-Cloudflare address. */
  relayUrl(videoId) {
    if (!this.relay) return null;
    return this.relay + "/audio/" + encodeURIComponent(videoId);
  }

  /**
   * The official YouTube player url for a track.
   *
   * Use it for preview/listening: the whole track plays inside the app and
   * not a single audio byte travels through this service.
   */
  embedUrl(videoId) {
    return "https://www.youtube.com/embed/" + encodeURIComponent(videoId) + "?playsinline=1";
  }

  /**
   * The resolve recipe: the exact request that produces a signed audio url.
   *
   * The service hands this over instead of shipping bytes when the caller
   * wants to pull the audio itself.
   */
  recipe(videoId) {
    return this.request("/api/recipe/" + encodeURIComponent(videoId), {});
  }

  /**
   * Resolve a track from THIS device's address.
   *
   * The url YouTube hands back is signed for the address that asked for it,
   * so fetching it here works - and it is the whole track, with no 1 MB
   * window. A browser page cannot do this (InnerTube sends no CORS headers);
   * in React Native, Node or any server-side client it works.
   *
   * Returns { ok: true, url, mimeType, bitrate, contentLength, itag } or
   * { ok: false, reason } when the platform blocks the cross-origin call.
   */
  async resolveDirect(videoId) {
    const recipe = await this.recipe(videoId);
    let payload;
    try {
      const res = await this.fetchImpl(recipe.endpoint, {
        method: recipe.method || "POST",
        headers: recipe.headers,
        body: JSON.stringify(recipe.body)
      });
      if (!res.ok) {
        return { ok: false, reason: "player endpoint answered " + res.status, status: res.status };
      }
      payload = await res.json();
    } catch (err) {
      return {
        ok: false,
        reason:
          "the player endpoint is not reachable from this platform (" +
          String(err.message || err).slice(0, 80) +
          ") - a browser page is blocked by CORS, use the proxied url instead"
      };
    }

    const status = payload && payload.playabilityStatus && payload.playabilityStatus.status;
    if (status && status !== "OK") {
      return {
        ok: false,
        reason: (payload.playabilityStatus.reason || status) + "",
        status: status
      };
    }

    const formats =
      (payload && payload.streamingData && payload.streamingData.adaptiveFormats) || [];
    const audio = formats.filter(function (f) {
      return typeof (f && f.mimeType) === "string" && f.mimeType.indexOf("audio/") === 0;
    });
    const plain = audio.filter(function (f) {
      return typeof f.url === "string" && f.url.length > 0;
    });
    if (!plain.length) {
      return { ok: false, reason: "no plain audio url in the player response" };
    }
    plain.sort(function (a, b) {
      return (b.bitrate || 0) - (a.bitrate || 0);
    });
    const best = plain[0];
    return {
      ok: true,
      url: best.url,
      itag: best.itag || null,
      mimeType: best.mimeType || null,
      bitrate: best.bitrate || null,
      contentLength: best.contentLength ? Number(best.contentLength) : null
    };
  }

  /**
   * Best available source for a track, in order of preference.
   *
   * 1. the track pulled straight from YouTube using this device's address
   * 2. the service's proxied window
   *
   * Set { direct: false } to skip step 1.
   */
  async playableSource(videoId, options = {}) {
    if (options.direct !== false) {
      try {
        const direct = await this.resolveDirect(videoId);
        if (direct.ok) return Object.assign({ source: "direct" }, direct);
      } catch (err) {
        /* fall through to the proxy */
      }
    }
    return {
      ok: true,
      source: "proxy",
      url: this.audioUrl(videoId, options),
      urls: this.audioUrls(videoId, options),
      relayUrl: this.relayUrl(videoId)
    };
  }

  /**
   * Work out where a story clip sits inside the served audio window.
   *
   * The worker can only serve the first ~1 MB of a track (X-Audio-Window),
   * so a clip that starts later than that would fall outside the window.
   * Returns the safe start/end in seconds plus the byte window.
   */
  planClip(song, clipSeconds = 20, startAt = 0) {
    const total = song && song.durationSeconds ? song.durationSeconds : 0;
    const bitrate = song && song.audio && song.audio.bitrate ? song.audio.bitrate : 50000;
    const windowBytes =
      song && song.audio && song.audio.windowBytes ? song.audio.windowBytes : 1048577;
    const windowSeconds = Math.max(0, Math.floor((windowBytes * 8) / bitrate));
    const start = Math.max(0, Math.min(startAt, Math.max(0, total - 1)));
    const end = Math.min(total || start + clipSeconds, start + clipSeconds);
    const safeStart = Math.min(start, Math.max(0, windowSeconds - 1));
    const safeEnd = Math.min(end, windowSeconds || end);
    return {
      start: safeStart,
      end: safeEnd,
      clipSeconds: Math.max(0, safeEnd - safeStart),
      windowSeconds: windowSeconds,
      fitsInWindow: windowSeconds >= end,
      completeTrack: Boolean(song && song.audio && song.audio.truncated === false),
      trackSeconds: total
    };
  }
}

export const storytune = new StoryTune();
export default storytune;
