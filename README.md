# transcribe-me

A self-hosted, single-user remote MCP server for transcribing podcasts and audio files. Share a podcast episode link or a direct link to an audio or video file (MP3, MP4, and similar) with your agent, and it can get a full timestamped transcript. Your agent can then do its own analysis, such as summarising key points, etc.

It finds the transcription where possible, and uses whisper STT as a fallback.

This is a personal project, and is primarily vibe coded.

## Tools

| Tool | What it does |
|---|---|
| `resolve_link(url, episode_guid?)` | Identify a link: show, episode, feed, GUID, audio URL, duration, date, whether a publisher transcript exists |
| `list_episodes(feed_url_or_show_name, limit=10)` | Recent episodes of a show; returns candidates if a name is ambiguous |
| `transcribe(url, episode_guid?, language?, wait_seconds=45)` | Start (or reuse) a transcript; returns it inline if done within `wait_seconds` (max 50) |
| `get_transcript(id, format, start_seconds?, end_seconds?, offset, max_chars)` | Status/progress, or text as `segments` / `plain` / `srt` / `vtt`; time windows; pagination via `next_offset` |
| `search_transcripts(query, limit=10)` | Full-text search over spoken text, with timestamps and snippets |
| `list_transcripts(limit=20, status?)` | Stored transcripts, newest first |
| `delete_transcript(id)` | Delete a transcript and any cached audio |

## Setup

### Configuration

Everything is set through environment variables (see `.env.example`). In the Home Assistant add-on, the same settings are in the **Configuration** tab, in lower case (`PUBLIC_URL` → `public_url`).

### Required

| Variable | |
|---|---|
| `PUBLIC_URL` | HTTPS origin the server is reachable at, e.g. `https://transcribe.example.com`. Agents connect to `<PUBLIC_URL>/mcp` |
| `OAUTH_PASSWORD` | At least 12 characters. You type it on the sign-in page when you connect an agent. Generate one quickly with `openssl rand -base64 32` |
| `STT_API_KEY` | API key for your speech-to-text provider ([Groq](https://console.groq.com/keys) by default). If left empty, the server only uses transcripts that podcasts publish themselves |

### Optional

| Variable | Default | |
|---|---|---|
| `STT_BASE_URL` | `https://api.groq.com/openai/v1` | Any OpenAI-compatible transcription API. For OpenAI, use `https://api.openai.com/v1`; Groq is a little cheaper and faster |
| `STT_MODEL` | empty | Leave empty for the recommended model for your provider (currently `whisper-large-v3` on Groq, `whisper-1` on OpenAI), updated with new releases. Set it to pin a model; it must support `verbose_json` segment timestamps (`gpt-4o-*-transcribe` models don't) |
| `MAX_EPISODE_MINUTES` | 240 | Longer episodes are refused |
| `MAX_STT_MINUTES_PER_DAY` | 600 | Daily speech-to-text budget, in minutes of audio (per UTC day) |
| `MAX_CONCURRENT_JOBS` | 2 | Episodes processed at once |
| `MAX_DOWNLOAD_MB` | 1500 | |
| `KEEP_AUDIO` | false | Keep the original download in `/data/audio/<id>/` |
| `PORT` | 8080 | Listening port. In the Home Assistant add-on, change the host port under **Configuration → Network** instead |
| `ALLOW_PRIVATE_URLS` | false | Allow fetching private/LAN addresses (see [Network safety](#network-safety)) |
| `LOG_LEVEL` | info | JSON logs; never include secrets or transcript text |
| `STT_CONCURRENCY` | 8 | Parallel chunk uploads, shared across all jobs |
| `STT_AUDIO_FORMAT` | `mp3` | `mp3` (32 kbps) or `opus` (24 kbps), mono 16 kHz |
| `CHUNK_SECONDS` / `CHUNK_OVERLAP_SECONDS` | 600 / 5 | |
| `RATE_LIMIT_PER_MINUTE` | 60 | MCP requests per minute, per connected agent |

### Option A: Docker Compose

```sh
git clone https://github.com/jeremy8883/transcribe-me && cd transcribe-me
cp .env.example .env   # fill in PUBLIC_URL, OAUTH_PASSWORD and STT_API_KEY
docker compose up -d --build
curl http://127.0.0.1:8080/healthz      # {"ok":true}
```

It listens on `127.0.0.1:8080`; set `PORT` in `.env` to change it.

Data (SQLite DB, temporary audio) lives in `./data`, mounted at `/data`.

### Option B: Home Assistant OS add-on

The Home Assistant image is prebuilt for arm64 and amd64 and published to `ghcr.io/jeremy8883/transcribe-me`. To set up, go to your HA admin, then:

1. **Settings → Apps → App store → ⋮ → Repositories**, add `https://github.com/jeremy8883/transcribe-me`.
2. Install **Transcribe Me**. In its **Configuration** tab, set `public_url`, `oauth_password` and `stt_api_key`, then start it.
3. It listens on host port **8787** by default, or change it in the add-on's **Configuration → Network** section.

Data lives in the add-on's `/data` folder and is included in Home Assistant backups.

## Exposing your server publicly

You will likely need to expose your MCP server publically, to expose it to your agent.

As per regular security practices, DO NOT port-forward it from your router. Put it behind a tunnel or reverse proxy that terminates HTTPS, such as [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/), Tailscale Funnel, ngrok, or your own reverse proxy. The server does its own auth, so don't add an interactive login (e.g. Cloudflare Access) in front of it.

Long `transcribe` calls hold the request for up to 50 s, so the proxy's timeout needs to be longer than that.

## Adding it to your agent

Here are the instructions for adding your server to Claude. Instructions will be similar for other agents.

1. Go to claude.ai → **Settings → Connectors → Add custom connector**.
2. Name: `Transcribe`. URL: `https://transcribe.example.com/mcp`
3. Leave the OAuth Client ID/Secret fields empty, then click **Add**, then **Connect**.
4. A sign-in page from your server opens. Enter `OAUTH_PASSWORD` and click **Allow**.
5. In a chat, enable the connector from the tools menu. Then try: *"Transcribe this and give me the key takeaways: https://podcasts.apple.com/…"*

## Authentication notes

- Access tokens last an hour and refresh tokens 30 days; each refresh issues a new pair and invalidates the old one. Only SHA-256 hashes of tokens are stored.
- After 10 wrong passwords in 15 minutes, sign-in is locked for the rest of that window.
- **Changing `OAUTH_PASSWORD` signs out every client.** Reconnect the connector afterwards.

## Costs

Speech-to-text calls will costs money. Publisher transcripts and cache hits are free, of course. Prices below are from the providers' pages as of December 2026; check before you rely on them.

| Provider / model | Per hour of audio | Notes |
|---|---|---|
| **Groq `whisper-large-v3`** (default) | **~$0.11** | Very fast. Chunks run in parallel, so downloading the audio is often the slowest step |
| Groq `whisper-large-v3-turbo` | ~$0.04 | Faster and cheaper, slightly less accurate |
| OpenAI `whisper-1` | ~$0.36 | $0.006/min |

Groq bills each request for at least 10 s; at 10-minute chunks that's negligible. With the default `MAX_STT_MINUTES_PER_DAY=600` (10 hours), the worst case on Groq is about **$1.10/day**.

## How it works

When you share an episode link, the server:

1. **Finds the episode** from the link:
   - **Apple Podcasts:** looks up the show's RSS feed in Apple's directory and finds the episode in it.
   - **Spotify:** reads the episode and show names from the page, finds the same show in Apple's directory, and matches the episode by title and date. Spotify exclusives can't be transcribed, because their audio isn't published anywhere else.
   - **Pocket Casts:** reads the show and episode names from the link, then matches them the same way as Spotify.
   - **A direct audio link** (e.g. an `.mp3`): uses it as-is.
2. **Uses the publisher's own transcript** if the feed includes one. That's free and instant.
3. **Otherwise transcribes the audio:** it downloads it, splits it into 10-minute chunks, transcribes them in parallel, and stitches them back together with timestamps.
4. **Saves the transcript locally,** so asking about the same episode again costs nothing.

## Network safety

Everything the server fetches comes from a tool call, or from a feed or page a tool call pointed at. It only fetches public internet addresses. It will refuse:

- private, loopback, link-local and other non-public IP addresses (IPv4 and IPv6), including IPv4 addresses hidden inside IPv6 ones;
- local hostnames: single-label names like `homeassistant`, and `.local`, `.lan`, `.home`, `.internal`, `.home.arpa`, `.localhost`;
- redirects to any of the above (every hop is checked);
- public-looking names whose DNS answer is a private address (checked when connecting, so a name can't change its answer between checks).

The `STT_BASE_URL` isn't restricted, since you configure it yourself; it can be a local Whisper server.

If you host feeds on your own network, you can set `ALLOW_PRIVATE_URLS=true`, however it is not recommended.

## What's supported

**Supported:**

- Podcast episode links from Apple Podcasts, Spotify and Pocket Casts
- Direct links to audio files: MP3, M4A, AAC, OGG, Opus, WAV, FLAC
- Direct links to video files (MP4, WebM); only the soundtrack is transcribed
- Episodes up to 4 hours (`MAX_EPISODE_MINUTES`) and 1.5 GB (`MAX_DOWNLOAD_MB`)

**Not supported:**

- Spotify exclusives, since their audio isn't published anywhere else
- Live streams and internet radio
- Streaming playlists (`.m3u8` / HLS, DASH)
- Pages with an embedded player (YouTube, Vimeo, etc.). You need to give it the media file's URL instead
- Anything on your own network, unless `ALLOW_PRIVATE_URLS` is set (see [Network safety](#network-safety))

## Development

```sh
pnpm install
pnpm test        # unit + integration tests (needs ffmpeg on PATH)
pnpm typecheck
cp .env.example .env    # fill in secrets
DATA_DIR=./data pnpm dev   # reads .env, restarts on changes
```

Layout:

```
src/
  main.ts, runtime.ts     entrypoint, wiring
  haOptions.ts            maps Home Assistant add-on options to env vars
  app.ts, auth.ts         Express app, auth middleware, healthz
  oauth/                  single-user OAuth 2.1 server (SQLite-backed provider, sign-in page)
  ratelimit.ts, log.ts    token-bucket limiter, JSON logging with request ids
  net/guard.ts            blocks fetches to private/local addresses
  config.ts, db.ts        env config, SQLite + FTS5 store
  service.ts, jobs.ts     transcribe orchestration + cache + guardrails; in-process job queue
  pipeline.ts             publisher transcript → download → encode → chunk → STT → stitch
  mcp/                    tool definitions, response rendering
  resolve/                Apple, Spotify, Pocket Casts, RSS, direct audio; iTunes client; fuzzy matching
  transcripts/            formats/windowing/pagination, chunk stitching, publisher transcript parsing
  audio/                  download + reusable ffmpeg helpers (cut/concat, for a future "good bits" feed)
  stt/                    OpenAI-compatible STT client with retries
tests/                    vitest; fixtures/ are recorded Apple/Spotify/iTunes/RSS responses
scripts/smoke.ts          calls every tool against a running server
scripts/oauthLogin.ts     signs in without a browser (used by the smoke test and tests)
homeassistant/            Home Assistant add-on manifest (pulls the prebuilt image)
.github/workflows/        tests, then builds + publishes the multi-arch image to ghcr.io
```

### Making a release

1. Bump `version` in `homeassistant/config.yaml` and push to `master`.
2. Wait for the **Build image** workflow to go green. It publishes `ghcr.io/jeremy8883/transcribe-me:<version>` for arm64 and amd64.
3. In Home Assistant, click **Update** on the add-on. If it isn't offered yet, reload the store first: **App store → ⋮ → Check for updates**.

Pushes without a version bump only update the `:latest` and `:sha-*` tags, which Home Assistant ignores. A version that's already published is never overwritten.

### Smoke test

```sh
pnpm install
export MCP_URL=https://transcribe.example.com/mcp OAUTH_PASSWORD=<your password>
pnpm smoke                                              # read-only tools
pnpm smoke --transcribe                                 # also transcribes (may cost STT credits)
pnpm smoke --url <episode link> --transcribe --delete   # pick an episode; delete afterwards
```

The smoke test signs in with `OAUTH_PASSWORD` like any other agent.
