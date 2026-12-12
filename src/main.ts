import { loadConfig } from './config.ts';
import { applyHaOptions } from './haOptions.ts';
import { log, setLogLevel } from './log.ts';
import { buildRuntime } from './runtime.ts';

function main() {
  let config;
  try {
    applyHaOptions();
    config = loadConfig();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  setLogLevel(config.LOG_LEVEL);

  const rt = buildRuntime(config);
  const recovered = rt.service.recover();
  if (recovered) log.info({ count: recovered }, 're-queued unfinished jobs');
  if (!config.STT_API_KEY) log.warn('STT_API_KEY is not set: only publisher transcripts will work');
  const auth = ['api_key', config.PATH_TOKEN && 'path_token', config.OAUTH_PASSWORD && 'oauth'].filter(Boolean);
  log.info({ auth, publicUrl: config.PUBLIC_URL?.origin }, 'auth methods enabled');

  const server = rt.app.listen(config.PORT, config.HOST, () => {
    log.info({ host: config.HOST, port: config.PORT, sttModel: config.STT_MODEL, sttHost: new URL(config.STT_BASE_URL).host }, 'listening');
  });
  // Tool calls may hold a request open for up to ~50 s while waiting for a job.
  server.requestTimeout = 120_000;
  server.headersTimeout = 125_000;

  const shutdown = (signal: string) => {
    log.info({ signal }, 'shutting down');
    server.close();
    rt.close(); // in-flight jobs stay 'processing' and are re-queued on next start
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
