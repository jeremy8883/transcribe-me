import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Authentication is a chain of Authenticators. Each one either recognises a credential on the
 * request (returns a Principal), positively rejects it (returns 'reject'), or abstains (null).
 * The first non-null answer wins; if every authenticator abstains, the request gets a 401.
 *
 * OAuth access tokens (see src/oauth/) are checked by OAuthAccessTokenAuthenticator, which runs
 * before the API-key check; both arrive as `Authorization: Bearer ...`.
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

/** Anything that can look up an OAuth access token (implemented by SqliteOAuthProvider). */
export interface AccessTokenLookup {
  lookupAccessToken(token: string): { clientId: string } | null;
}

/** Recognises our OAuth access tokens by their prefix; other bearer tokens are left to the API-key check. */
export class OAuthAccessTokenAuthenticator implements Authenticator {
  private readonly tokens: AccessTokenLookup;
  private readonly prefix: string;
  constructor(tokens: AccessTokenLookup, prefix: string) {
    this.tokens = tokens;
    this.prefix = prefix;
  }

  authenticate(req: Request): AuthDecision {
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization?.trim() ?? '');
    if (!match || !match[1]!.startsWith(this.prefix)) return null;
    const info = this.tokens.lookupAccessToken(match[1]!);
    return info ? { id: `oauth:${info.clientId}`, method: 'oauth' } : 'reject';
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

function unauthorized(res: Response, resourceMetadataUrl?: string): void {
  // resource_metadata is how MCP clients discover that they can sign in with OAuth.
  const discovery = resourceMetadataUrl ? `, resource_metadata="${resourceMetadataUrl}"` : '';
  res.setHeader('WWW-Authenticate', `Bearer realm="transcribe-me"${discovery}`);
  res.status(401).json({ error: 'unauthorized' });
}

export function requireAuth(authenticators: Authenticator[], opts: { resourceMetadataUrl?: string } = {}) {
  const deny = (res: Response) => unauthorized(res, opts.resourceMetadataUrl);
  return (req: Request, res: Response, next: NextFunction): void => {
    for (const a of authenticators) {
      const decision = a.authenticate(req);
      if (decision === 'reject') return deny(res);
      if (decision) {
        req.principal = decision;
        return next();
      }
    }
    deny(res);
  };
}
