# transcribe-me

A self-hosted, single-user remote MCP server for podcast transcription. Share a podcast link with Claude and it calls this server to get a full timestamped transcript. Claude then does the analysis itself.

This server **only** finds, fetches, transcribes, stores and serves transcripts. It doesn't summarise.

- **Links:** Apple Podcasts, Spotify, Pocket Casts (`pca.st` / `pocketcasts.com`), RSS feeds and direct audio URLs.
- **Pipeline:** cache → publisher transcript (`<podcast:transcript>`: VTT/SRT/JSON/HTML/text) → speech-to-text. STT uses any OpenAI-compatible `/audio/transcriptions` endpoint (default: Groq Whisper large-v3), in parallel ~10-minute chunks.
- **Storage:** SQLite with FTS5 full-text search over everything you've transcribed.
- **Transport:** MCP Streamable HTTP. Auth is a Bearer API key (Claude Code / Desktop) or a secret URL path (the Claude app's custom connectors).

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

You need a domain on Cloudflare (for the tunnel) and an STT API key ([Groq](https://console.groq.com/keys) by default). Generate the two secrets with `openssl rand -hex 32` (run it twice).

Treat `PATH_TOKEN` like a password. Anyone with the full `/mcp/<PATH_TOKEN>` URL can use the server. To revoke it, change it and update the connector in Claude.

### Option A: Home Assistant OS add-on

The image is prebuilt for arm64 and amd64 and published to `ghcr.io/jeremy8883/transcribe-me`. Home Assistant only pulls it; nothing builds on the device.

1. **Settings → Apps → App store → ⋮ → Repositories**, add `https://github.com/jeremy8883/transcribe-me`.
2. Install **Transcribe Me**. In its **Configuration** tab, set `api_key`, `path_token` and `stt_api_key`, then start it.
3. It listens on host port **8787**. In the Cloudflared add-on, add a hostname whose service is `http://homeassistant:8787`.

Data lives in the add-on's `/data` folder and is included in Home Assistant backups.

**Releasing an update:** bump `version` in `homeassistant/config.yaml` and push to `master`. Wait for the **Build image** workflow to go green, then click Update on the add-on (or reload the store first: **App store → ⋮ → Check for updates**). Pushes without a version bump only update the `:latest` tag, which Home Assistant ignores.

### Option B: Docker Compose

```sh
git clone https://github.com/jeremy8883/transcribe-me && cd transcribe-me
cp .env.example .env   # paste in API_KEY, PATH_TOKEN and STT_API_KEY
docker compose up -d --build
curl http://127.0.0.1:8080/healthz      # {"ok":true}
```

Data (SQLite DB, temporary audio) lives in `./data`, mounted at `/data`.

### Without STT

If `STT_API_KEY` is empty, the server still works for episodes whose feed publishes a transcript. Anything else is refused with an explanation.

## Exposing it with Cloudflare Tunnel

Claude connects to remote MCP servers **from Anthropic's cloud**, not from your phone or laptop. The server therefore needs a public HTTPS URL on the standard port (443): Claude can't reach non-standard ports, `localhost` or your LAN. A Cloudflare Tunnel provides that without opening any ports on your router.

1. In the Cloudflare dashboard, go to **Zero Trust → Networks → Tunnels → Create a tunnel**, choose **Cloudflared**, and name it (e.g. `transcribe-me`).
2. Copy the tunnel token from the install command it shows and put it in `.env` as `CLOUDFLARE_TUNNEL_TOKEN=...`.
3. Uncomment the `cloudflared` service in `docker-compose.yml` and run `docker compose up -d`.
4. In the tunnel's **Public Hostname** tab, add:
   - Subdomain/domain: e.g. `transcribe.example.com`
   - Service: `HTTP`, URL: `transcribe-me:8080` (the compose service name; use `localhost:8080` if cloudflared runs directly on the host)
5. Check: `curl https://transcribe.example.com/healthz` should return `{"ok":true}`.

Notes:
- **Don't put Cloudflare Access** (Zero Trust login) in front of this hostname. Claude can't complete an interactive login. The server does its own auth.
- If Claude can't connect, look under **Security → Events** for that hostname. Bot Fight Mode or WAF rules can block Anthropic's servers; add a skip rule for the hostname if so.
- Long `transcribe` calls hold the request for up to 50 s, well within Cloudflare's 100 s limit.

## Adding it to Claude (web and mobile)

Custom connectors are added on the web and then sync to the mobile apps. They need a paid Claude plan.

1. Go to claude.ai → **Settings → Connectors → Add custom connector**.
2. Name: `Transcribe`. URL: `https://transcribe.example.com/mcp/<PATH_TOKEN>`
3. Leave the OAuth Client ID/Secret fields empty, then click **Add**.
4. In a chat, enable the connector from the tools menu. Then try: *"Transcribe this and give me the key takeaways: https://podcasts.apple.com/…"*

The mobile app can't send custom headers, which is why the token is in the path.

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
| `API_KEY`, `PATH_TOKEN` | required | ≥ 32 chars, must differ; `PATH_TOKEN` URL-safe |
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
| `RATE_LIMIT_PER_MINUTE` | 60 | Per credential |
| `LOG_LEVEL` | info | JSON logs; never include secrets or transcript text |

## How link resolution works

- **Apple Podcasts:** iTunes Lookup API → feed URL → match the episode by GUID. If the episode has dropped out of the feed, falls back to Apple's own copy of the audio URL.
- **Spotify:** reads the episode title, show name, date and duration from the page's meta tags → finds the show via the iTunes Search API → fuzzy-matches the episode by title (± date). If the show isn't in Apple's directory, it's reported as a likely **Spotify exclusive**. If the show is found but the episode isn't, the result says so and suggests `list_episodes`.
- **Pocket Casts:** follows the `pca.st` redirect and reads the show and episode slugs from the `pocketcasts.com/podcast/<show>/<uuid>/<episode>/<uuid>` URL, plus the page's meta tags or RSS link if it can be read (Pocket Casts often returns 403 to non-browser clients). Then resolves like Spotify.
- **RSS:** treated as a show. Use `list_episodes`, then `transcribe(feed_url, episode_guid)`.
- **Direct audio:** transcribed as-is, with no metadata.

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
  app.ts, auth.ts         Express app, auth middleware (OAuth seam), healthz
  ratelimit.ts, log.ts    token-bucket limiter, JSON logging with request ids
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

### Adding OAuth later

`src/auth.ts` has a chain of `Authenticator`s, with a `TODO(oauth)` describing the plan. It uses the MCP SDK's `mcpAuthRouter` (PKCE + dynamic client registration) with a single-user, password-gated `/authorize` page, adds an OAuth authenticator ahead of the API-key one, and advertises `/.well-known/oauth-protected-resource` in the 401 `WWW-Authenticate` header.
