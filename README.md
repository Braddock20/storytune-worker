# StoryTune

YouTube Music endpoints for the **Insta** school project - the story/status
composer needs to let people search for a song, pull it as a playable file,
edit it, and post it as a story.

Everything runs on one Cloudflare Worker with no server, no database and no
API keys to rotate.

**Live:** https://music.gemi.name.ng
(also reachable at https://storytune.talesapi.workers.dev)

---

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/search?q=&limit=&type=` | Search YouTube Music. `type=songs` keeps only catalogue tracks. |
| GET | `/api/suggest?q=` | Typeahead suggestions for the search box. |
| GET | `/api/trending` | Chart / trending tracks. |
| GET | `/api/song/{videoId}` | Track metadata plus the playable stream url. |
| GET | `/api/audio/{videoId}` | The audio itself, proxied, with HTTP Range support. |
| GET | `/api/resolve/{videoId}` | Debug: how each InnerTube client answered. |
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
      "album": "",
      "year": "",
      "type": "Song",
      "views": "",
      "duration": "3:12",
      "durationSeconds": 192,
      "thumbnail": "https://lh3.googleusercontent.com/...",
      "source": "youtube-music",
      "url": "https://music.youtube.com/watch?v=lvzGnko1zQA"
    }
  ]
}
```

### Suggestions

```bash
curl "https://music.gemi.name.ng/api/suggest?q=dua%20li"
# -> { "ok": true, "suggestions": [ { "text": "dua lipa", "query": "dua lipa" }, ... ] }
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
    "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
    "bitrate": 131225,
    "bytes": 3101081,
    "resolver": "ANDROID"
  }
}
```

### Audio

```bash
curl -o track.mp3 "https://music.gemi.name.ng/api/audio/lvzGnko1zQA"
```

Query options:

| Option | Values | Effect |
|---|---|---|
| `format` | `mp4` (default), `webm` | mp4/AAC plays everywhere including iOS Safari; webm is Opus, higher bitrate. |
| `quality` | `high` (default), `low` | `low` picks the smallest stream, which stretches the served window further. |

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

## Two things you need to know

### 1. Audio is proxied, never handed out as a raw YouTube url

A resolved YouTube media url contains an `ip=` query parameter and only
works from the address that resolved it. A phone asking YouTube for it
directly gets a 403. So the worker resolves the track and re-serves the bytes,
which also gives the app CORS and Range support for free.

### 2. The served window is about 1 MB

From a Cloudflare egress address YouTube's CDN only serves the first ~1 MB of a
stream and rejects ranges that do not start at byte 0 (verified: a range that
starts mid-file returns 403). The worker therefore serves that window and
reports the real length next to it:

- `X-Audio-Window: 1048577` - about 60 seconds at 128 kbps, 2.8 minutes at 48 kbps
- `X-Audio-Total: 3101081` - the whole track
- `X-Audio-Truncated: true`

A story clip is 15-30 seconds, so the window covers it comfortably. Use
`?quality=low` if you need more of the track, and set `currentTime` on the
audio element to trim it to the clip you want.

---

## Reliability

YouTube answers the player endpoint with *"Sign in to confirm you're not a
bot"* whenever it sees too many requests from one address. The worker handles
this by:

- trying the **ANDROID** and **IOS** InnerTube clients first (measured against
  the live endpoint - they are the only ones YouTube answers consistently),
- retrying them, then falling back to the remaining clients,
- caching every resolved url and every track's length in the Cloudflare Cache
  API, so a track is only ever resolved once,
- caching the audio window itself, so a played track is instant next time,
- throttling player calls inside each isolate.

Requests that still get blocked return **503** with
`{"error": {"code": "BOT_CHECK"}}`. Retrying the same request a few seconds
later usually succeeds.

### Optional: a YouTube cookie

If you want it to be bulletproof, give the worker a signed-in cookie. Export
the cookies for `music.youtube.com` from a browser (Netscape format) and set
them as a secret:

```bash
npx wrangler secret put YT_COOKIE < cookies.txt
```

The cookie is only sent to YouTube, is stored encrypted, and lifts the bot
check entirely.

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
music.planClip(song, 20, 30);               // where a 20 s clip fits in the window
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

// 3. play it and trim it to the story length
const audio = new Audio(song.audio.streamUrl);
audio.currentTime = 0;          // start of the story
audio.ontimeupdate = () => {
  if (audio.currentTime >= 20) { audio.pause(); postStory(); }   // 20 s clip
};
audio.play();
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
src/demo.html        a small demo page, served at /demo
src/openapi.json     the OpenAPI 3.1 contract, served at /openapi.json
client/storytune.js  dependency-free client module for the app
scripts/deploy.sh    one command deploy
wrangler.toml        worker + custom domain
```

A live demo page sits at https://music.gemi.name.ng/demo - search, pick a
track, and it plays straight from the worker.
