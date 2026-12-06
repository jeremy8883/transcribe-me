import { randomUUID } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { BearerApiKeyAuthenticator, PathTokenAuthenticator, requireAuth, type Authenticator } from './auth.js';
import { TokenBucketLimiter, rateLimit } from './ratelimit.js';
import { log, logContext, redactPath } from './log.js';

export interface AppOptions {
  apiKey: string;
  pathToken: string;
  rateLimitPerMinute: number;
  /** Builds a fresh MCP server per request (stateless Streamable HTTP). */
  createMcpServer: () => McpServer;
}

export function createApp(opts: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by');

  // Request id + access log. The path is redacted so the secret path token is never logged.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    const started = performance.now();
    res.on('finish', () => {
      logContext.run({ requestId }, () =>
        log.info(
          {
            method: req.method,
            path: redactPath(req.path),
            status: res.statusCode,
            ms: Math.round(performance.now() - started),
            auth: req.principal?.method,
          },
          'request',
        ),
      );
    });
    logContext.run({ requestId }, next);
  });

  // Unauthenticated liveness probe. Deliberately reveals nothing about the service.
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  const authenticators: Authenticator[] = [
    // TODO(oauth): new OAuthAuthenticator(...) goes first; see auth.ts.
    new BearerApiKeyAuthenticator(opts.apiKey),
    new PathTokenAuthenticator(opts.pathToken),
  ];
  const limiter = new TokenBucketLimiter(opts.rateLimitPerMinute);

  const mcpHandler = async (req: Request, res: Response) => {
    if (req.method !== 'POST') {
      // Stateless server: no standalone SSE stream (GET) and no sessions to DELETE.
      res.setHeader('Allow', 'POST');
      res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
      return;
    }
    const server = opts.createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log.error({ err }, 'mcp request failed');
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  };

  const json = express.json({ limit: '1mb' });
  app.all(['/mcp', '/mcp/:token'], requireAuth(authenticators), rateLimit(limiter), json, mcpHandler);

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // Express error handler (e.g. malformed JSON body). Never echo request content back.
  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) log.error({ err }, 'unhandled error');
    res.status(status).json({ error: status === 500 ? 'internal_error' : 'bad_request' });
  });

  return app;
}
