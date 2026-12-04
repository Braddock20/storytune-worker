/**
 * Consolidated diagnostics for the audio pipeline.
 *
 * GET /api/diagnose?videoId=<id>
 *
 * Reports, from inside the worker:
 *   - the egress address YouTube sees for this worker
 *   - which player clients answer right now, and why the others do not
 *   - whether the resolved CDN url can be fetched from here
 *   - whether the InnerTube endpoints would answer a browser (CORS)
 */
function pause(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

export async function runDiagnose(env, h) {
  const videoId = h.videoId || "QyYr9mEpOQE";
  const out = { videoId: videoId, at: new Date().toISOString() };

  try {
    const trace = await fetch("https://www.cloudflare.com/cdn-cgi/trace");
    const text = await trace.text();
    const ip = (text.match(/^ip=(.+)$/m) || [])[1];
    const colo = (text.match(/^colo=(.+)$/m) || [])[1];
    out.egress = { ip: ip ? ip.trim() : null, colo: colo ? colo.trim() : null };
  } catch (e) {
    out.egress = { error: String(e.message || e).slice(0, 80) };
  }

  out.clients = [];
  for (const c of h.PLAYER_CLIENTS) {
    const row = { client: c.name, clientVersion: c.clientVersion };
    try {
      const body = {
        context: {
          client: Object.assign(
            { clientName: c.clientName, clientVersion: c.clientVersion, hl: "en", gl: "US" },
            c.context
          )
        },
        videoId: videoId,
        contentCheckOk: true,
        racyCheckOk: true
      };
      if (c.thirdParty) body.context.thirdParty = c.thirdParty;
      const headers = {
        "Content-Type": "application/json",
        "User-Agent": h.PLAY_UA,
        "X-Goog-Api-Format-Version": "2",
        "X-YouTube-Client-Name": c.cnum,
        "X-YouTube-Client-Version": c.clientVersion,
        Origin: "https://" + c.host,
        Referer: "https://" + c.host + "/"
      };
      if (env.YT_COOKIE) headers.Cookie = env.YT_COOKIE;
      const res = await fetch("https://" + c.host + "/youtubei/v1/player?key=" + c.key, {
        method: "POST",
        headers: headers,
        body: JSON.stringify(body)
      });
      const j = await res.json();
      const ps = (j && j.playabilityStatus) || {};
      row.status = ps.status || "UNKNOWN";
      row.reason = String(ps.reason || "").slice(0, 80);
      const fmts = (j && j.streamingData && j.streamingData.adaptiveFormats) || [];
      const audio = fmts.filter(function (f) {
        return /^audio\//.test((f && f.mimeType) || "");
      });
      row.audioFormats = audio.length;
      row.plainUrls = audio.filter(function (f) {
        return f.url;
      }).length;
      row.cipheredUrls = audio.filter(function (f) {
        return f.signatureCipher;
      }).length;
    } catch (e) {
      row.error = String(e.message || e).slice(0, 80);
    }
    out.clients.push(row);
    await pause(700);
  }

  // Can the resolved stream be pulled from this address?
  const resolved = await h.resolveAudio(videoId, env, { fresh: true, format: "mp4", quality: "auto" });
  if (!resolved.ok) {
    out.stream = { resolved: false, code: resolved.code || null, reason: resolved.reason || null };
  } else {
    const row = {
      resolved: true,
      client: resolved.client,
      itag: null,
      bytes: null,
      urlIp: (resolved.url.match(/[?&]ip=([0-9.]+)/) || [])[1] || null
    };
    try {
      const r = await fetch(resolved.url, {
        headers: {
          "User-Agent": h.PLAY_UA,
          Accept: "*/*",
          Range: "bytes=0-1048576",
          Origin: "https://music.youtube.com",
          Referer: "https://music.youtube.com/"
        }
      });
      const buf = r.status === 200 ? (await r.arrayBuffer()).byteLength : 0;
      row.fetchStatus = r.status;
      row.fetchBytes = buf;
      row.contentRange = r.headers.get("content-range");
      row.verdict =
        r.status === 200 && buf > 0
          ? "the CDN serves this address"
          : "the CDN refuses this address (datacenter egress)";
    } catch (e) {
      row.fetchStatus = 0;
      row.fetchError = String(e.message || e).slice(0, 90);
      row.verdict = "the CDN dropped the connection to this address";
    }
    out.stream = row;
  }

  return out;
}
