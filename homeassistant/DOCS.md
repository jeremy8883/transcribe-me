# Transcribe Me

A podcast transcription MCP server for Claude. Full docs: https://github.com/jeremy8883/transcribe-me

## Setup

1. Generate a secret on any computer: `openssl rand -hex 32`.
2. In the **Configuration** tab, set:
   - `api_key`: the secret (used by Claude Code as a Bearer token)
   - `public_url`: the HTTPS address your tunnel serves this add-on on, e.g. `https://transcribe.example.com`
   - `oauth_password`: a password (12+ characters) you'll type once when connecting Claude
   - `stt_api_key`: your Groq API key (https://console.groq.com/keys). Leave it empty to only use transcripts that podcasts publish themselves.
3. Start the add-on and check the **Log** tab says `listening`.
4. Expose port 8787 through a tunnel (for example the Cloudflared add-on, pointing at `http://homeassistant:8787`). Don't port-forward it from your router. To use a different port, change it in the **Network** section of this tab.
5. In Claude: Settings → Connectors → Add custom connector → `https://<your-hostname>/mcp`. Claude opens a sign-in page; enter your `oauth_password`.

Changing `oauth_password` signs out every connected client.

`path_token` is an older alternative to OAuth: if set, the connector URL `https://<your-hostname>/mcp/<path_token>` works without signing in. Leave it empty unless you need it.

Transcripts are stored in the add-on's own data folder and are included in Home Assistant backups.
