import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Authentication is a chain of Authenticators. Each one either recognises a credential on the
 * request (returns a Principal), positively rejects it (returns 'reject'), or abstains (null).
 * The first non-null answer wins; if every authenticator abstains, the request gets a 401.
 *
 * TODO(oauth): add an OAuthAuthenticator here that validates access tokens issued by an
 * OAuth 2.1 authorization server (PKCE + dynamic client registration, single-user,
 * password-gated /authorize page). The MCP SDK ships Express helpers for this
 * (`mcpAuthRouter` and `requireBearerAuth` in `@modelcontextprotocol/sdk/server/auth/*`):
 *   1. Implement OAuthServerProvider backed by the SQLite store (clients, codes, tokens).
 *   2. Mount mcpAuthRouter(...) in app.ts before the /mcp routes; it serves
 *      /.well-known/oauth-authorization-server, /authorize, /token, /register.
 *   3. Serve /.well-known/oauth-protected-resource and point the 401's
 *      WWW-Authenticate header at it (see `unauthorized()` below).
 *   4. Put the OAuth authenticator before BearerApiKeyAuthenticator, which can stay as-is
 *      (an API key is just a different kind of bearer token).
 */
export interface Principal {
  /** Stable id for the credential, used as the rate-limit key. Never contains the secret. */
  id: string;
  method: 'api_key' | 'path_token' | 'oauth';
}

export type AuthDecision = Principal | 'reject' | null;

export interface Authenticator {
  authenticate(req: Request): AuthDecision;
}

/** Constant-time comparison that also hides length differences by comparing digests. */
export function safeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

export class BearerApiKeyAuthenticator implements Authenticator {
  private readonly apiKey: string;
  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  authenticate(req: Request): AuthDecision {
    const header = req.headers.authorization;
    if (!header) return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) return 'reject';
    return safeEqual(match[1]!, this.apiKey) ? { id: 'api_key', method: 'api_key' } : 'reject';
  }
}

/** Matches the `:token` route param on /mcp/:token (for clients that cannot send headers). */
export class PathTokenAuthenticator implements Authenticator {
  private readonly pathToken: string;
  constructor(pathToken: string) {
    this.pathToken = pathToken;
  }

  authenticate(req: Request): AuthDecision {
    const token = req.params?.token;
    if (typeof token !== 'string' || token === '') return null;
    return safeEqual(token, this.pathToken) ? { id: 'path_token', method: 'path_token' } : 'reject';
  }
}

declare global {
  namespace Express {
    interface Request {
      principal?: Principal;
      requestId?: string;
    }
  }
}

function unauthorized(res: Response): void {
  // TODO(oauth): add `resource_metadata="<origin>/.well-known/oauth-protected-resource"` so clients can discover OAuth.
  res.setHeader('WWW-Authenticate', 'Bearer realm="transcribe-me"');
  res.status(401).json({ error: 'unauthorized' });
}

export function requireAuth(authenticators: Authenticator[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    for (const a of authenticators) {
      const decision = a.authenticate(req);
      if (decision === 'reject') return unauthorized(res);
      if (decision) {
        req.principal = decision;
        return next();
      }
    }
    unauthorized(res);
  };
}
