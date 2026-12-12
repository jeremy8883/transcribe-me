/**
 * Smoke test: call every tool against a running server.
 *
 *   MCP_URL=https://transcribe.example.com/mcp OAUTH_PASSWORD=... pnpm smoke
 *
 * It signs in with OAUTH_PASSWORD like any other client (it shows up as "transcribe-me smoke test").
 *
 * Options:
 *   --url <episode link>   episode to use (default: a recent Hard Fork episode on Apple Podcasts)
 *   --transcribe           also run transcribe + get_transcript (may spend STT credits)
 *   --delete               delete the transcript afterwards
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { passwordLogin } from './oauthLogin.ts';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const mcpUrl = process.env.MCP_URL;
const password = process.env.OAUTH_PASSWORD;
if (!mcpUrl || !password) {
  console.error('Set MCP_URL (e.g. https://transcribe.example.com/mcp) and OAUTH_PASSWORD.');
  process.exit(2);
}
const episodeUrl = opt('url') ?? 'https://podcasts.apple.com/us/podcast/hard-fork/id1528594034';

const client = new Client({ name: 'transcribe-me-smoke', version: '1.0.0' });
const { accessToken } = await passwordLogin(mcpUrl, password, { clientName: 'transcribe-me smoke test' });
const headers = { authorization: `Bearer ${accessToken}` };
await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers } }));

let failures = 0;
async function call(name: string, a: Record<string, unknown>): Promise<string> {
  const started = Date.now();
  const r = await client.callTool({ name, arguments: a });
  const text = (r.content as { text: string }[])[0]?.text ?? '';
  const ok = !r.isError;
  if (!ok) failures++;
  console.log(`\n=== ${name}(${JSON.stringify(a)}) ${ok ? 'OK' : 'ERROR'} in ${Date.now() - started} ms`);
  console.log(text.length > 1500 ? `${text.slice(0, 1500)}\n… (${text.length} chars)` : text);
  return text;
}
const field = (text: string, key: string) => new RegExp(`^${key}: (.*)$`, 'm').exec(text)?.[1];

const tools = (await client.listTools()).tools.map((t) => t.name);
console.log('tools:', tools.join(', '));

const resolved = await call('resolve_link', { url: episodeUrl });
const feed = field(resolved, 'feed_url');
if (feed) {
  const eps = await call('list_episodes', { feed_url_or_show_name: feed, limit: 3 });
  const guid = field(eps, '   episode_guid') ?? /episode_guid: (.+)/.exec(eps)?.[1];
  if (flag('transcribe')) {
    const isShow = field(resolved, 'type') === 'show';
    const t = await call('transcribe', isShow && guid ? { url: feed, episode_guid: guid } : { url: episodeUrl });
    const id = field(t, 'transcript_id');
    if (id) {
      let status = field(t, 'status');
      while (status === 'processing' || status === 'queued') {
        await new Promise((r) => setTimeout(r, 10_000));
        status = field(await call('get_transcript', { id, max_chars: 1000 }), 'status');
      }
      await call('get_transcript', { id, start_seconds: 60, end_seconds: 120 });
      const firstWord = /\] (\w{5,})/.exec(t)?.[1];
      if (firstWord) await call('search_transcripts', { query: firstWord, limit: 3 });
      if (flag('delete')) await call('delete_transcript', { id });
    }
  }
}
await call('list_episodes', { feed_url_or_show_name: 'hard fork', limit: 2 });
await call('list_transcripts', { limit: 5 });
await call('search_transcripts', { query: 'artificial intelligence', limit: 3 });

await client.close();
console.log(failures ? `\n${failures} tool call(s) returned errors` : '\nall tool calls succeeded');
process.exit(failures ? 1 : 0);
