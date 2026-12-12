import { randomUUID } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import {
  BearerApiKeyAuthenticator,
  OAuthAccessTokenAuthenticator,
  PathTokenAuthenticator,
  requireAuth,
  type Authenticator,
} from './auth.ts';
import { ACCESS_PREFIX, sendHtml, type SqliteOAuthProvider } from './oauth/provider.ts';
import { renderExpiredPage } from './oauth/page.ts';
import { TokenBucketLimiter, rateLimit } from './ratelimit.ts';
import { log, logContext, redactPath } from './log.ts';

export interface AppOptions {
  apiKey: string;
  /** Optional secret URL segment (/mcp/<token>) for clients that can't do OAuth or send headers. */
  pathToken?: string;
  rateLimitPerMinute: number;
  /** Enables OAuth sign-in. `publicUrl` is the externally visible origin, e.g. https://transcribe.example.com */
  oauth?: { provider: SqliteOAuthProvider; publicUrl: URL };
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
            // originalUrl, not path: routers mounted with app.use() rewrite req.path. Query strings are dropped.
            path: redactPath(req.originalUrl.split('?')[0]!),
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

  const authenticators: Authenticator[] = [];
  let resourceMetadataUrl: string | undefined;
  if (opts.oauth) {
    const { provider, publicUrl } = opts.oauth;
    const resourceUrl = new URL('/mcp', publicUrl);
    resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
    // The SDK's endpoints rate-limit by client IP. Behind a tunnel every request comes from the
    // tunnel's IP, which is fine for one user; skip the library's proxy-header sanity warnings.
    const limits = { rateLimit: { validate: false } };
    app.use(
      mcpAuthRouter({
        provider,
        issuerUrl: publicUrl,
        resourceServerUrl: resourceUrl,
        resourceName: 'Transcribe Me',
        authorizationOptions: limits,
        tokenOptions: limits,
        revocationOptions: limits,
        // Secrets never expire: an expired one would silently break the connector after a month.
        clientRegistrationOptions: { ...limits, clientSecretExpirySeconds: 0 },
      }),
    );
    // Some clients look for the metadata at the root rather than under /mcp.
    app.get('/.well-known/oauth-protected-resource', (_req, res) => {
      res.redirect(307, resourceMetadataUrl!);
    });
    app.post('/oauth/approve', express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === 'string' ? v : '');
      const result = provider.approve(str(body.request), str(body.password), body.decision === 'deny' ? 'deny' : 'approve');
      if (result.kind === 'redirect') res.redirect(302, result.location);
      else if (result.kind === 'retry') sendHtml(res, result.status, result.html);
      else sendHtml(res, 400, renderExpiredPage());
    });
    authenticators.push(new OAuthAccessTokenAuthenticator(provider, ACCESS_PREFIX));
  }
  authenticators.push(new BearerApiKeyAuthenticator(opts.apiKey));
  if (opts.pathToken) authenticators.push(new PathTokenAuthenticator(opts.pathToken));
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
  app.all(['/mcp', '/mcp/:token'], requireAuth(authenticators, { resourceMetadataUrl }), rateLimit(limiter), json, mcpHandler);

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
