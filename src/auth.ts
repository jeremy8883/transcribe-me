import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * The MCP endpoint only accepts OAuth access tokens (`Authorization: Bearer tm_at_...`) issued by
 * the built-in authorization server in src/oauth/.
 */
export interface Principal {
  /** Stable id for the credential, used as the rate-limit key. Never contains the secret. */
  id: string;
  clientId: string;
}

/** Anything that can look up an OAuth access token (implemented by SqliteOAuthProvider). */
export interface AccessTokenLookup {
  lookupAccessToken(token: string): { clientId: string } | null;
}

/** Constant-time comparison that also hides length differences by comparing digests. */
export function safeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

declare global {
  namespace Express {
    interface Request {
      principal?: Principal;
      requestId?: string;
    }
  }
}

/**
 * Require a valid OAuth access token. A 401 points the client at the protected resource
 * metadata (`resource_metadata`), which is how MCP clients discover where to sign in.
 */
export function requireAuth(tokens: AccessTokenLookup, resourceMetadataUrl: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization?.trim() ?? '');
    const info = match ? tokens.lookupAccessToken(match[1]!) : null;
    if (info) {
      req.principal = { id: `oauth:${info.clientId}`, clientId: info.clientId };
      return next();
    }
    // error="invalid_token" tells a client holding an expired token to refresh it.
    const error = match ? ', error="invalid_token"' : '';
    res.setHeader('WWW-Authenticate', `Bearer realm="transcribe-me", resource_metadata="${resourceMetadataUrl}"${error}`);
    res.status(401).json({ error: 'unauthorized' });
  };
}
