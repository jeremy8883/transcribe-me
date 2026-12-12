import { mkdirSync } from 'node:fs';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { join } from 'node:path';
import type { Express } from 'express';
import { createApp } from './app.ts';
import type { Config } from './config.ts';
import { Store } from './db.ts';
import { JobQueue, Semaphore } from './jobs.ts';
import { guardedFetch, publicOnlyNetworkFetch } from './net/guard.ts';
import { SqliteOAuthProvider } from './oauth/provider.ts';
import { createMcpServer } from './mcp/server.ts';
import { runTranscriptJob } from './pipeline.ts';
import type { Http } from './resolve/http.ts';
import { TranscriptionService } from './service.ts';
import { OpenAiCompatibleStt, type SttClient } from './stt/client.ts';

export interface Runtime {
  app: Express;
  store: Store;
  jobs: JobQueue;
  service: TranscriptionService;
  close(): void;
}

// Node's "happy eyeballs" gives each address only 250 ms to connect before trying the next, and
// fails outright if all are slower. From high-latency locations (e.g. Australia → EU/US podcast
// hosts) that makes fetch fail with ETIMEDOUT against perfectly healthy servers.
setDefaultAutoSelectFamilyAttemptTimeout(2500);

/** Build the whole server. `overrides` lets tests swap in fake HTTP / STT. */
export function buildRuntime(config: Config, overrides: { fetch?: typeof fetch; stt?: SttClient | null } = {}): Runtime {
  mkdirSync(join(config.DATA_DIR, 'audio'), { recursive: true });
  const store = new Store(join(config.DATA_DIR, 'transcribe-me.sqlite'));
  // Everything fetched on behalf of a tool call is limited to the public internet (see net/guard.ts).
  // The STT client below talks to a URL you configured, so it uses plain fetch.
  const podcastFetch = config.ALLOW_PRIVATE_URLS
    ? (overrides.fetch ?? fetch)
    : guardedFetch(overrides.fetch ?? publicOnlyNetworkFetch());
  const http: Http = { fetch: podcastFetch, userAgent: config.USER_AGENT };
  const stt: SttClient | null =
    overrides.stt !== undefined
      ? overrides.stt
      : config.STT_API_KEY
        ? new OpenAiCompatibleStt({
            baseUrl: config.STT_BASE_URL,
            apiKey: config.STT_API_KEY,
            model: config.STT_MODEL,
            timeoutMs: config.STT_TIMEOUT_SECONDS * 1000,
            fetch: overrides.fetch,
          })
        : null;
  const sttSlots = new Semaphore(config.STT_CONCURRENCY);
  const jobs = new JobQueue(config.MAX_CONCURRENT_JOBS, (id, signal) => runTranscriptJob({ config, store, http, stt, sttSlots }, id, signal));
  const service = new TranscriptionService({ config, store, http, jobs, sttEnabled: stt !== null });
  const oauth =
    config.PUBLIC_URL && config.OAUTH_PASSWORD
      ? {
          publicUrl: config.PUBLIC_URL,
          provider: new SqliteOAuthProvider({ db: store.db, password: config.OAUTH_PASSWORD, resourceUrl: new URL('/mcp', config.PUBLIC_URL) }),
        }
      : undefined;
  const app = createApp({
    apiKey: config.API_KEY,
    pathToken: config.PATH_TOKEN,
    oauth,
    rateLimitPerMinute: config.RATE_LIMIT_PER_MINUTE,
    createMcpServer: () => createMcpServer({ config, store, http, jobs, service }),
  });
  return {
    app,
    store,
    jobs,
    service,
    close() {
      jobs.shutdown();
      store.close();
    },
  };
}
