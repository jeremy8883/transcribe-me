import { AsyncLocalStorage } from 'node:async_hooks';
import { pino, type Logger } from 'pino';

interface LogContext {
  requestId?: string;
  transcriptId?: string;
}

export const logContext = new AsyncLocalStorage<LogContext>();

/**
 * JSON logger. Never pass secrets, request headers, full MCP URLs or transcript text to it.
 * The redact list is a safety net, not the primary defence.
 */
export let log: Logger = makeLogger('info');

export function makeLogger(level: string): Logger {
  return pino({
    level,
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    mixin: () => ({ ...logContext.getStore() }),
    redact: {
      paths: ['authorization', 'headers.authorization', 'req.headers.authorization', 'token', 'apiKey', 'text'],
      censor: '[redacted]',
    },
  });
}

export function setLogLevel(level: string): void {
  log = makeLogger(level);
}

/**
 * Replace anything after /mcp/ with a placeholder. Older versions put a secret in that position
 * (/mcp/<PATH_TOKEN>); an old connector still using it must not leak it into the logs.
 */
export function redactPath(path: string): string {
  return path.replace(/^\/mcp\/[^/?]+/, '/mcp/:token');
}
