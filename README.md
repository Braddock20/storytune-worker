# StoryTune

YouTube Music endpoints for the **Insta** school project - the story/status
composer needs to let people search for a song, pull it as a playable file,
edit it, and post it as a story.

Everything runs on one Cloudflare Worker with no server, no database and no
API keys to rotate.

**Live:** https://music.gemi.name.ng
(also reachable at https://storytune.talesapi.workers.dev)

**Relay (the bytes):** https://storytune-relay.onrender.com
(repo: https://github.com/Braddock20/storytune-relay)

---

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/search?q=&limit=&type=` | Search YouTube Music. `type=songs` keeps only catalogue tracks. |
| GET | `/api/suggest?q=` | Typeahead suggestions for the search box. |
| GET | `/api/trending` | Chart / trending tracks. |
| GET | `/api/song/{videoId}` | Track metadata plus every playable source. |
| GET | `/api/audio/{videoId}` | The audio itself, proxied (worker or Render relay), with HTTP Range support. |
| GET | `/api/recipe/{videoId}` | The request a client replays to resolve the track from **its own** address. |
| GET | `/api/resolve/{videoId}` | Debug: how each InnerTube client answered. |
| GET | `/api/diagnose?videoId=` | Debug: egress address, client matrix, CDN verdict. |
| GET | `/health` | Liveness plus which resolver is working. |

All responses are JSON except `/api/audio/:id`, which returns audio bytes.
CORS is open, so a browser app or a React Native app can call it directly.

### Search

```bash
curl "https://music.gemi.name.ng/api/search?q=daft%20punk&limit=10"
```

```json
{
  "ok": true,
  "query": "daft punk",
  "count": 3,
  "results": [
    {
      "id": "lvzGnko1zQA",
      "videoId": "lvzGnko1zQA",
      "title": "Go Easy",
      "artist": "Dua Lipa - Topic",
      "type": "Song",
      "duration": "3:12",
      "durationSeconds": 192,
      "source": "youtube-music",
      "url": "https://music.youtube.com/watch?v=lvzGnko1zQA"
    }
  ]
}
```

### Track detail (what the composer needs)

```bash
curl "https://music.gemi.name.ng/api/song/lvzGnko1zQA"
```

```json
{
  "ok": true,
  "id": "lvzGnko1zQA",
  "title": "Go Easy",
  "artist": "Dua Lipa - Topic",
  "duration": "3:12",
  "durationSeconds": 192,
  "playable": true,
  "audio": {
    "streamUrl": "https://music.gemi.name.ng/api/audio/lvzGnko1zQA",
    "embedUrl": "https://www.youtube.com/embed/lvzGnko1zQA?playsinline=1",
    "directUrl": "https://rr3---sn-....googlevideo.com/videoplayback?...",
    "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
    "bitrate": 131225,
    "bytes": 3101081,
    "windowBytes": 1048577,
    "truncated": true,
    "resolver": "ANDROID"
  }
}
```

- `streamUrl` - the service's own copy of the audio. Range requests work, so
  the app can seek and trim it.
- `embedUrl` - the official YouTube player. The whole track plays inside the
  app and **not one byte travels through this service**. Good enough for
  preview and for "let the user listen before they post".
- `directUrl` - the raw YouTube CDN url. Diagnostic only: see below.

### Audio

```bash
curl -o track.m4a "https://music.gemi.name.ng/api/audio/lvzGnko1zQA"
```

Query options:

| Option | Values | Effect |
|---|---|---|
| `format` | `mp4` (default), `webm` | mp4/AAC plays everywhere including iOS Safari; webm is Opus, higher bitrate. |
| `quality` | `auto` (default), `high`, `low` | `auto` picks the highest bitrate stream that fits **entirely** in the window, so the whole track plays; if nothing fits it picks the smallest stream, which stretches the window furthest. `high` is best audio and the shortest window, `low` the longest window. |

Response headers:

| Header | Meaning |
|---|---|
| `Content-Type` | `audio/mp4; codecs="mp4a.40.2"` or `audio/webm; codecs="opus"` |
| `Accept-Ranges` | `bytes` - the client can seek |
| `X-Audio-Total` | Real size of the track in bytes |
| `X-Audio-Window` | How many bytes of it the worker can serve (see below) |
| `X-Audio-Truncated` | `true` when the window is shorter than the track |
| `X-Resolver-Client` | Which InnerTube client resolved it (`ANDROID` / `IOS`) |

---

## Three ways to get the audio

| | who pulls the bytes | whole track | works in a browser |
|---|---|---|---|
| **proxy** (`/api/audio/:id`) | this service, or the Render relay | whole track | yes |
| **recipe** (`/api/recipe/:id`) | the app, from the user's own address | yes | no (CORS) |
| **embed** (`embedUrl`) | YouTube, in an iframe | yes | yes |

### Where the bytes come from

The playback CDN refuses Cloudflare egress addresses, so the worker cannot
always fetch the stream itself. It falls back to the **relay**, a second small
service on Render:

- https://storytune-relay.onrender.com - `GET /audio/{videoId}`, open CORS,
  HTTP Range support
- repo: https://github.com/Braddock20/storytune-relay
- the worker calls it automatically when its own fetch is refused, so the app
  keeps using one url; `audio.relayUrl` in `/api/song/:id` points straight
  at it

Both services accept an optional `YT_COOKIE` secret - a signed-in YouTube
cookie lifts the bot check and the playback block at the same time:

```bash
# on the worker
npx wrangler secret put YT_COOKIE < cookies.txt

# on the relay (Render dashboard -> Environment, or the Render API)
YT_COOKIE="..."
```

Without a cookie the bot check still answers some requests from Cloudflare and
none from Render, so `/api/audio/:id` returns 502/503 until one is set. The
metadata endpoints (search, suggestions, trending, song detail, recipe) are not
affected.

### Why the raw YouTube url cannot simply be handed out

A resolved media url carries an `ip=` parameter: the address that resolved
it. The playback CDN refuses the url for every other address, and it does not
let the requester rebind it - the redirect it issues re-signs the url for the
new address and still answers **403**. Measured from this worker:

- resolve from the worker, fetch from the worker - **403** (and sometimes the
  connection is dropped outright: "Network connection lost")
- resolve from the worker, fetch from a completely different address - **403**
- browsers cannot read it either: InnerTube sends no CORS headers at all, and
  `*.googlevideo.com` only allows `youtube.com` as the origin

Every project that faces this ends up behind a relay (Piped, Invidious,
cobalt, YouTube.js all ship one). The two ways out are a relay that is not
blocked, or a client that pulls the stream itself.

### 1. Proxy - the service serves the bytes

`/api/audio/:id` resolves the track and re-serves the bytes with Range
support, which is what the composer needs to trim a clip.

The window is about 1 MB from a Cloudflare egress address, and right now the
playback CDN refuses that address altogether, so `/api/audio/:id` can answer
`502 UPSTREAM_BLOCKED` while the metadata endpoints keep working. A signed-in
YouTube cookie lifts both limits:

```bash
npx wrangler secret put YT_COOKIE < cookies.txt
```

### 2. Recipe - the app pulls the audio itself

This is the "hand over a link instead of the song" path, done in a way that
actually works. The service does not ship bytes; it ships the request that
produces a signed audio url. The app replays it from **its own** address, so
the url comes back signed for that address:

```bash
curl "https://music.gemi.name.ng/api/recipe/QyYr9mEpOQE"
```

```json
{
  "ok": true,
  "endpoint": "https://www.youtube.com/youtubei/v1/player?key=...",
  "method": "POST",
  "headers": { "X-YouTube-Client-Name": "3", "X-YouTube-Client-Version": "20.10.38", "...": "..." },
  "body": { "videoId": "QyYr9mEpOQE", "context": { "client": { "clientName": "ANDROID", "...": "..." } } },
  "pick": "streamingData.adaptiveFormats -> first entry whose mimeType starts with audio/ and whose url is a plain string"
}
```

In the client module that is one call:

```js
const direct = await music.resolveDirect(videoId);
// { ok: true, url, mimeType, "audio/mp4; codecs=\"mp4a.40.2\"", bitrate, contentLength }
```

The url it returns is the **whole** track - no window, no proxy, no bandwidth
on this service, and the user's own address is never flagged. The catch: a
browser page cannot make that call, because InnerTube sends no CORS headers.
React Native, Electron and server-side clients can.

`music.playableSource(id)` tries the direct path first and falls back to the
proxied url, so one call covers both.

### 3. Embed - YouTube plays it, nothing passes through here

`audio.embedUrl` is an official YouTube player url. Drop it in an iframe and
the track plays in the app. No bytes, no proxy, no cookie, no bot check -
and it works in a browser. It cannot be captured into a canvas (cross-origin),
so it is for previewing, not for rendering the story.

---

## Reliability

YouTube answers the player endpoint with *"Sign in to confirm you're not a
bot"* whenever it sees too many requests from one address. The worker handles
this by:

- sending the player request with a **desktop Chrome User-Agent** while
  keeping the ANDROID client in the request body. The bot check looks at the
  User-Agent/TLS pair, not at the client name, and the ANDROID client is what
  returns plain, unciphered audio urls. Measured: the same request that was
  bot checked with the Android app User-Agent is answered with the Chrome one.
- trying the **ANDROID** and **IOS** InnerTube clients first (measured against
  the live endpoint - they are the only ones YouTube answers consistently),
- retrying them with a growing pause,
- caching every resolved url and every track's length in the Cloudflare Cache
  API, so a track is only ever resolved once,
- caching the audio window itself, so a played track is instant next time,
- throttling player calls inside each isolate.

Requests that still get blocked return **503** with
`{"error": {"code": "BOT_CHECK"}}`. Retrying the same request a few seconds
later usually succeeds. `GET /api/diagnose` shows the current state: the
worker egress address, which clients answer and why, and whether the CDN
serves this address.

### Optional: a YouTube cookie

If you want it to be bulletproof, give the worker a signed-in cookie. Export
the cookies for `music.youtube.com` from a browser (Netscape format) and set
them as a secret:

```bash
npx wrangler secret put YT_COOKIE < cookies.txt
```

The cookie is only sent to YouTube, is stored encrypted, and lifts the bot
check and the playback block at the same time.

### Optional: an external resolver

Set `RESOLVER_BASE` to a Piped or Invidious API base url and the worker will
fall back to it when YouTube blocks the direct path:

```bash
npx wrangler secret put RESOLVER_BASE
# -> https://pipedapi.example.com
```

---

## Service contract

`GET /openapi.json` returns the OpenAPI 3.1 description of every endpoint, so the
app side can generate a client or be wired up by tooling.

There is also a dependency-free client module:

```js
import { StoryTune } from "./client/storytune.js";

const music = new StoryTune();
const { results } = await music.search("daft punk");
const song = await music.song(results[0].videoId);

song.audio.streamUrl;                       // ready for <audio> or expo-av
song.audio.embedUrl;                        // official player, zero bytes here
music.planClip(song, 20, 30);               // where a 20 s clip fits in the window
await music.resolveDirect(results[0].videoId);  // pull the track from the device
```

The client falls back to the workers.dev mirror if the custom domain cannot be
resolved, so a DNS hiccup does not break the feature.

## Using it from the app

```js
const API = "https://music.gemi.name.ng";

// 1. the search box
const { results } = await fetch(API + "/api/search?q=" + encodeURIComponent(q)).then(r => r.json());

// 2. the user picks a track
const song = await fetch(API + "/api/song/" + results[0].videoId).then(r => r.json());

// 3a. play it and trim it to the story length (service proxy)
const audio = new Audio(song.audio.streamUrl);
audio.currentTime = 0;          // start of the story
audio.ontimeupdate = () => {
  if (audio.currentTime >= 20) { audio.pause(); postStory(); }   // 20 s clip
};
audio.play();

// 3b. or pull the whole track from the device itself (React Native / Node)
const direct = await music.resolveDirect(results[0].videoId);
if (direct.ok) { /* direct.url is signed for this device */ }
```

React Native with `expo-av`:

```js
import { Audio } from "expo-av";

const { sound } = await Audio.Sound.createAsync(
  { uri: song.audio.streamUrl },
  { shouldPlay: true },
  (status) => {
    if (status.didJustFinish) postStory();
  }
);
```

---

## Local development

```bash
npm install
npx wrangler dev
# http://localhost:8787
```

## Deploying

```bash
export CLOUDFLARE_API_TOKEN=...
export CLOUDFLARE_ACCOUNT_ID=...
npm run deploy
```

`wrangler.toml` already points `music.gemi.name.ng/*` at this worker, so
`wrangler deploy` creates the DNS record and the TLS certificate too.

## Layout

```
src/worker.js        the whole API
src/diagnose.js      the /api/diagnose report
src/demo.html        a small demo page, served at /demo
src/openapi.json     the OpenAPI 3.1 contract, served at /openapi.json
client/storytune.js  dependency-free client module for the app
scripts/deploy.sh    one command deploy
wrangler.toml        worker + custom domain
```

A live demo page sits at https://music.gemi.name.ng/demo - search, pick a
track, and it plays straight from the worker.
