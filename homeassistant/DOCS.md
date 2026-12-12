# Transcribe Me

A podcast transcription MCP server for AI agents. Full docs: https://github.com/jeremy8883/transcribe-me

## Setup

1. In the **Configuration** tab, set:
   - `public_url`: the HTTPS address your tunnel serves this add-on on, e.g. `https://transcribe.example.com`
   - `oauth_password`: a password (12+ characters) you'll type when connecting an agent
   - `stt_api_key`: your Groq API key (https://console.groq.com/keys). Leave it empty to only use transcripts that podcasts publish themselves.
2. Start the add-on and check the **Log** tab says `listening`.
3. Expose port 8787 through a tunnel (for example the Cloudflared add-on, pointing at `http://homeassistant:8787`). Don't port-forward it from your router. To use a different port, change it in the **Network** section of this tab.
4. Add `https://<your-hostname>/mcp` to your agent as a custom connector / remote MCP server. It opens a sign-in page; enter your `oauth_password`.

Changing `oauth_password` signs out every connected agent.

Transcripts are stored in the add-on's own data folder and are included in Home Assistant backups.

## Upgrading from 1.x

2.0 supports OAuth sign-in only. `api_key` and `path_token` are gone: remove them from the Configuration tab if Home Assistant still shows them, and reconnect any agent that used them via `https://<your-hostname>/mcp`.
