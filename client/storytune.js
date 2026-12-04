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

export class StoryTune {
  constructor(options = {}) {
    this.base = String(options.baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
    this.mirrors = (options.mirrors || [DEFAULT_MIRROR]).filter(Boolean);
    this.fetchImpl = options.fetch || (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);
    this.format = options.format || "mp4";
    this.quality = options.quality || "high";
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
    return [this.base + path].concat(this.mirrors.map(function (m) { return m + path; }));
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
    const bitrate = song && song.audio && song.audio.bitrate ? song.audio.bitrate : 131000;
    const windowBytes = song && song.audio && song.audio.window ? song.audio.window : 1048577;
    const windowSeconds = Math.max(0, Math.floor((windowBytes * 8) / bitrate));
    const start = Math.max(0, Math.min(startAt, Math.max(0, total - 1)));
    const end = Math.min(total || start + clipSeconds, start + clipSeconds);
    const safeStart = Math.min(start, Math.max(0, windowSeconds - 1));
    return {
      start: safeStart,
      end: Math.min(end, windowSeconds || end),
      clipSeconds: Math.max(0, Math.min(end, windowSeconds || end) - safeStart),
      windowSeconds: windowSeconds,
      fitsInWindow: windowSeconds >= end,
      trackSeconds: total
    };
  }
}

export const storytune = new StoryTune();
export default storytune;
