# transcribe-me

A self-hosted, single-user remote MCP server for podcast transcription. It allows you to share a podcast link with your agent, so it can get a full timestamped transcript. Your agent can then do its own analysis, such as summarising key points, etc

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

You'll need:

- an STT API key ([Groq](https://console.groq.com/keys) by default);
- `API_KEY`, for Claude Code and scripts: generate it with `openssl rand -hex 32`;
- `PUBLIC_URL` and `OAUTH_PASSWORD`, for the Claude app: the HTTPS address you'll expose it on (see [Exposing it](#exposing-it)), and a password of 12+ characters that you type once when connecting.

See [Authentication](#authentication) for how these work.

Run it either as a **Home Assistant add-on** or with **Docker Compose**.

### Option A: Home Assistant OS add-on

The Home Assistant image is prebuilt for arm64 and amd64 and published to `ghcr.io/jeremy8883/transcribe-me`. To set up, go to your HA admin, then:

1. **Settings → Apps → App store → ⋮ → Repositories**, add `https://github.com/jeremy8883/transcribe-me`.
2. Install **Transcribe Me**. In its **Configuration** tab, set `api_key`, `public_url`, `oauth_password` and `stt_api_key`, then start it.
3. It listens on host port **8787** (change it in the add-on's **Configuration → Network** section). Expose that through a tunnel (see [Exposing it](#exposing-it)).

Data lives in the add-on's `/data` folder and is included in Home Assistant backups.

### Option B: Docker Compose

```sh
git clone https://github.com/jeremy8883/transcribe-me && cd transcribe-me
cp .env.example .env   # fill in API_KEY, PUBLIC_URL, OAUTH_PASSWORD and STT_API_KEY
docker compose up -d --build
curl http://127.0.0.1:8080/healthz      # {"ok":true}
```

It listens on `127.0.0.1:8080`; set `PORT` in `.env` to change it.

Data (SQLite DB, temporary audio) lives in `./data`, mounted at `/data`.

### Without STT

If `STT_API_KEY` is empty, the server still works for episodes whose feed publishes a transcript. Anything else is refused with an explanation.

## Exposing it

Claude connects to remote MCP servers **from Anthropic's cloud**, not from your phone or laptop, so the server needs a public HTTPS URL on port 443. It can't be `localhost` or a LAN address.

> [!WARNING]
> Don't port-forward it from your router. Put it behind a tunnel or reverse proxy that terminates HTTPS, such as [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/), Tailscale Funnel, ngrok, or your own reverse proxy. The server does its own auth, so don't add an interactive login (e.g. Cloudflare Access) in front of it: Claude can't complete one.

Check it with `curl https://<your-hostname>/healthz`, which should return `{"ok":true}`. Long `transcribe` calls hold the request for up to 50 s, so the proxy's timeout needs to be longer than that.

## Adding it to Claude (web and mobile)

Custom connectors are added on the web and then sync to the mobile apps. They need a paid Claude plan.

1. Go to claude.ai → **Settings → Connectors → Add custom connector**.
2. Name: `Transcribe`. URL: `https://transcribe.example.com/mcp`
3. Leave the OAuth Client ID/Secret fields empty, then click **Add**, then **Connect**.
4. A sign-in page from your server opens. Enter `OAUTH_PASSWORD` and click **Allow**.
5. In a chat, enable the connector from the tools menu. Then try: *"Transcribe this and give me the key takeaways: https://podcasts.apple.com/…"*

## Authentication

| Method | Used by | How |
|---|---|---|
| **OAuth** (needs `PUBLIC_URL` + `OAUTH_PASSWORD`) | Claude app connectors | Claude registers itself, sends you to a sign-in page on your server, and gets short-lived tokens. |
| **API key** (`API_KEY`) | Claude Code, scripts | `Authorization: Bearer <API_KEY>` |
| **Path token** (`PATH_TOKEN`, optional) | Connectors, if you don't want OAuth | Connector URL `https://<host>/mcp/<PATH_TOKEN>`. Anyone with the full URL can use the server, so treat it like a password. Leave it empty to turn it off. |

OAuth details:

- The sign-in page shows the name the app registered with and the address it will send you back to. Only click **Allow** right after adding the connector yourself.
- Access tokens last an hour and refresh tokens 30 days; each refresh issues a new pair and invalidates the old one. Only SHA-256 hashes of tokens are stored.
- After 10 wrong passwords in 15 minutes, sign-in is locked for the rest of that window.
- **Changing `OAUTH_PASSWORD` signs out every client.** Reconnect the connector afterwards.

## Adding it to Claude Code

```sh
claude mcp add --transport http transcribe-me https://transcribe.example.com/mcp \
  --header "Authorization: Bearer <API_KEY>"
```

Then run `/mcp` inside Claude Code to check it's connected.

## Smoke test

```sh
pnpm install
MCP_URL=https://transcribe.example.com/mcp API_KEY=<API_KEY> pnpm smoke                 # read-only tools
MCP_URL=https://transcribe.example.com/mcp API_KEY=<API_KEY> pnpm smoke --transcribe    # also transcribes (may cost STT credits)
pnpm smoke --url <episode link> --transcribe --delete                                    # pick an episode; delete afterwards
```

## Costs

Only speech-to-text costs money. Publisher transcripts and cache hits are free. Prices below are from the providers' pages as of December 2026; check before you rely on them.

| Provider / model | Per hour of audio | Notes |
|---|---|---|
| **Groq `whisper-large-v3`** (default) | **~$0.11** | Very fast. Chunks run in parallel, so downloading the audio is often the slowest step |
| Groq `whisper-large-v3-turbo` | ~$0.04 | Faster and cheaper, slightly less accurate |
| OpenAI `whisper-1` | ~$0.36 | $0.006/min |

Groq bills each request for at least 10 s; at 10-minute chunks that's negligible. With the default `MAX_STT_MINUTES_PER_DAY=600` (10 hours), the worst case on Groq is about **$1.10/day**.

## Configuration

Everything is set through environment variables (see `.env.example`):

| Variable | Default | |
|---|---|---|
| `API_KEY` | required | ≥ 32 chars |
| `PUBLIC_URL` | empty | HTTPS origin the server is reachable at, e.g. `https://transcribe.example.com`. With `OAUTH_PASSWORD`, enables OAuth |
| `OAUTH_PASSWORD` | empty | ≥ 12 chars; typed on the OAuth sign-in page |
| `PATH_TOKEN` | empty | Optional; ≥ 32 chars, URL-safe, different from `API_KEY` |
| `STT_BASE_URL` | `https://api.groq.com/openai/v1` | Any OpenAI-compatible endpoint |
| `STT_API_KEY` | empty | Empty disables STT |
| `STT_MODEL` | `whisper-large-v3` | Must support `verbose_json` segment timestamps (`gpt-4o-*-transcribe` models don't) |
| `STT_CONCURRENCY` | 8 | Parallel chunk uploads, shared across all jobs |
| `STT_AUDIO_FORMAT` | `mp3` | `mp3` (32 kbps) or `opus` (24 kbps), mono 16 kHz |
| `CHUNK_SECONDS` / `CHUNK_OVERLAP_SECONDS` | 600 / 5 | |
| `MAX_EPISODE_MINUTES` | 240 | |
| `MAX_STT_MINUTES_PER_DAY` | 600 | Per UTC day |
| `MAX_CONCURRENT_JOBS` | 2 | Episodes processed at once |
| `MAX_DOWNLOAD_MB` | 1500 | |
| `KEEP_AUDIO` | false | Keep the original download in `/data/audio/<id>/` |
| `PORT` | 8080 | Listening port. In the Home Assistant add-on, change the host port under **Configuration → Network** instead |
| `ALLOW_PRIVATE_URLS` | false | Allow fetching private/LAN addresses (see below) |
| `RATE_LIMIT_PER_MINUTE` | 60 | Per credential |
| `LOG_LEVEL` | info | JSON logs; never include secrets or transcript text |

## How link resolution works

- **Apple Podcasts:** iTunes Lookup API → feed URL → match the episode by GUID. If the episode has dropped out of the feed, falls back to Apple's own copy of the audio URL.
- **Spotify:** reads the episode title, show name, date and duration from the page's meta tags → finds the show via the iTunes Search API → fuzzy-matches the episode by title (± date). If the show isn't in Apple's directory, it's reported as a likely **Spotify exclusive**. If the show is found but the episode isn't, the result says so and suggests `list_episodes`.
- **Pocket Casts:** follows the `pca.st` redirect and reads the show and episode slugs from the `pocketcasts.com/podcast/<show>/<uuid>/<episode>/<uuid>` URL, plus the page's meta tags or RSS link if it can be read (Pocket Casts often returns 403 to non-browser clients). Then resolves like Spotify.
- **RSS:** treated as a show. Use `list_episodes`, then `transcribe(feed_url, episode_guid)`.
- **Direct audio:** transcribed as-is, with no metadata.

## Network safety

Everything the server fetches comes from a tool call, or from a feed or page a tool call pointed at. So it only fetches public internet addresses. It refuses:

- private, loopback, link-local and other non-public IP addresses (IPv4 and IPv6), including IPv4 addresses hidden inside IPv6 ones;
- local hostnames: single-label names like `homeassistant`, and `.local`, `.lan`, `.home`, `.internal`, `.home.arpa`, `.localhost`;
- redirects to any of the above (every hop is checked);
- public-looking names whose DNS answer is a private address (checked when connecting, so a name can't change its answer between checks).

The STT endpoint isn't restricted, since you configure it yourself; it can be a local Whisper server. If you host feeds on your own network, set `ALLOW_PRIVATE_URLS=true`.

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
homeassistant/            Home Assistant add-on manifest (pulls the prebuilt image)
.github/workflows/        tests, then builds + publishes the multi-arch image to ghcr.io
```

### Making a release

1. Bump `version` in `homeassistant/config.yaml` and push to `master`.
2. Wait for the **Build image** workflow to go green. It publishes `ghcr.io/jeremy8883/transcribe-me:<version>` for arm64 and amd64.
3. In Home Assistant, click **Update** on the add-on. If it isn't offered yet, reload the store first: **App store → ⋮ → Check for updates**.

Pushes without a version bump only update the `:latest` and `:sha-*` tags, which Home Assistant ignores. A version that's already published is never overwritten.
