# Transcribe Me

A podcast transcription MCP server for Claude. Full docs: https://github.com/jeremy8883/transcribe-me

## Setup

1. Generate two secrets, e.g. on any computer: `openssl rand -hex 32` (run it twice).
2. In the **Configuration** tab, set:
   - `api_key`: the first secret (used by Claude Code as a Bearer token)
   - `path_token`: the second secret (used in the Claude app connector URL)
   - `stt_api_key`: your Groq API key (https://console.groq.com/keys). Leave it empty to only use transcripts that podcasts publish themselves.
3. Start the add-on and check the **Log** tab says `listening`.
4. In the Cloudflared add-on, add a hostname that points to `http://homeassistant:8787`.
5. In Claude: Settings → Connectors → Add custom connector →
   `https://<your-hostname>/mcp/<path_token>`.

Transcripts are stored in the add-on's own data folder and are included in Home Assistant backups.
