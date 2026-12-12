import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Response } from 'express';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { safeEqual } from '../auth.ts';
import { log } from '../log.ts';
import { renderApprovalPage } from './page.ts';

/**
 * A single-user OAuth 2.1 authorization server. Clients (e.g. the Claude connector) register
 * dynamically; the person approving access proves who they are with OAUTH_PASSWORD on a small
 * HTML page. Tokens are opaque random strings; only their SHA-256 hashes are stored.
 */

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 100;
/** Failed password attempts allowed per window, across all clients (it's a single-user server). */
export const MAX_FAILED_LOGINS = 10;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;
/** Registered clients that never complete a login are removed after this long. */
const UNUSED_CLIENT_TTL_SECONDS = 24 * 60 * 60;

export const ACCESS_PREFIX = 'tm_at_';
const REFRESH_PREFIX = 'tm_rt_';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  info TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,            -- 'access' | 'refresh'
  grant_id TEXT NOT NULL,        -- one per approval; refreshes stay in the same grant
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  resource TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens(grant_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_client ON oauth_tokens(client_id);
CREATE TABLE IF NOT EXISTS oauth_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = (prefix: string) => prefix + randomBytes(32).toString('base64url');
const nowSeconds = () => Math.floor(Date.now() / 1000);
const trimSlash = (url: string) => url.replace(/\/+$/, '');

interface PendingAuthorization {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expires: number;
}

interface IssuedCode {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  resource: string;
  expires: number;
}

export interface OAuthOptions {
  db: Database.Database;
  password: string;
  /** The protected resource, e.g. https://transcribe.example.com/mcp */
  resourceUrl: URL;
}

export type ApprovalResult =
  | { kind: 'redirect'; location: string }
  | { kind: 'retry'; status: number; html: string }
  | { kind: 'gone' };

export class SqliteOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  private readonly db: Database.Database;
  private readonly password: string;
  private readonly resource: string;
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, IssuedCode>();
  private failedLogins: number[] = [];

  constructor(opts: OAuthOptions) {
    this.db = opts.db;
    this.password = opts.password;
    this.resource = trimSlash(opts.resourceUrl.href);
    this.db.exec(SCHEMA);
    this.revokeAllIfPasswordChanged();

    const db = this.db;
    this.clientsStore = {
      getClient(clientId: string) {
        const row = db.prepare('SELECT info FROM oauth_clients WHERE client_id = ?').get(clientId) as { info: string } | undefined;
        return row ? (JSON.parse(row.info) as OAuthClientInformationFull) : undefined;
      },
      registerClient(client) {
        const full = client as OAuthClientInformationFull;
        // Anyone can register (that's how dynamic registration works), so don't let abandoned
        // registrations pile up: drop clients that never got a token.
        db.prepare(
          `DELETE FROM oauth_clients WHERE created_at < ?
             AND client_id NOT IN (SELECT DISTINCT client_id FROM oauth_tokens)`,
        ).run(nowSeconds() - UNUSED_CLIENT_TTL_SECONDS);
        db.prepare('INSERT INTO oauth_clients (client_id, info, created_at) VALUES (?, ?, ?)').run(
          full.client_id,
          JSON.stringify(full),
          nowSeconds(),
        );
        log.info({ clientId: full.client_id, clientName: full.client_name }, 'oauth client registered');
        return full;
      },
    };
  }

  /**
   * Changing OAUTH_PASSWORD signs every client out. We keep a salted scrypt fingerprint of the
   * password (never the password itself) to notice the change.
   */
  private revokeAllIfPasswordChanged(): void {
    const row = this.db.prepare("SELECT value FROM oauth_meta WHERE key = 'password_fingerprint'").get() as { value: string } | undefined;
    if (row) {
      const [salt, stored] = row.value.split(':');
      if (salt && stored) {
        const current = scryptSync(this.password, Buffer.from(salt, 'hex'), 32);
        if (timingSafeEqual(current, Buffer.from(stored, 'hex'))) return;
      }
      const { changes } = this.db.prepare('DELETE FROM oauth_tokens').run();
      log.warn({ revokedTokens: changes }, 'OAUTH_PASSWORD changed: signed out all OAuth clients');
    }
    const salt = randomBytes(16);
    const fingerprint = `${salt.toString('hex')}:${scryptSync(this.password, salt, 32).toString('hex')}`;
    this.db.prepare("INSERT OR REPLACE INTO oauth_meta (key, value) VALUES ('password_fingerprint', ?)").run(fingerprint);
  }

  private checkResource(resource: URL | string | undefined): string {
    if (resource === undefined) return this.resource;
    const requested = trimSlash(typeof resource === 'string' ? resource : resource.href.replace(/#.*$/, ''));
    if (requested !== this.resource) throw new InvalidTargetError(`This server only issues tokens for ${this.resource}`);
    return this.resource;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, p] of this.pending) if (p.expires < now) this.pending.delete(id);
    for (const [code, c] of this.codes) if (c.expires < now) this.codes.delete(code);
    this.failedLogins = this.failedLogins.filter((t) => t > now - FAILED_LOGIN_WINDOW_MS);
  }

  /** GET /authorize: show the password page. The SDK has already validated client and redirect_uri. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    this.sweep();
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
    const requestId = randomBytes(24).toString('base64url');
    this.pending.set(requestId, { client, params, expires: Date.now() + PENDING_TTL_MS });
    sendHtml(res, 200, renderApprovalPage({ requestId, client, redirectUri: params.redirectUri }));
  }

  /** POST /oauth/approve: check the password, then redirect back to the client with a code. */
  approve(requestId: string, password: string, decision: 'approve' | 'deny'): ApprovalResult {
    this.sweep();
    const pending = this.pending.get(requestId);
    if (!pending) return { kind: 'gone' };
    const { client, params } = pending;
    const back = new URL(params.redirectUri);
    if (params.state !== undefined) back.searchParams.set('state', params.state);

    if (decision === 'deny') {
      this.pending.delete(requestId);
      back.searchParams.set('error', 'access_denied');
      log.info({ clientId: client.client_id }, 'oauth authorization denied');
      return { kind: 'redirect', location: back.href };
    }

    const page = (error: string) => renderApprovalPage({ requestId, client, redirectUri: params.redirectUri, error });
    if (this.failedLogins.length >= MAX_FAILED_LOGINS) {
      log.warn('oauth login locked out after too many wrong passwords');
      return { kind: 'retry', status: 429, html: page('Too many wrong passwords. Try again in 15 minutes.') };
    }
    if (!safeEqual(password, this.password)) {
      this.failedLogins.push(Date.now());
      log.warn({ clientId: client.client_id, failures: this.failedLogins.length }, 'oauth wrong password');
      return { kind: 'retry', status: 401, html: page('Wrong password.') };
    }

    this.pending.delete(requestId);
    const code = randomBytes(32).toString('base64url');
    this.codes.set(code, {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      resource: this.checkResource(params.resource),
      expires: Date.now() + CODE_TTL_MS,
    });
    back.searchParams.set('code', code);
    log.info({ clientId: client.client_id, clientName: client.client_name }, 'oauth authorization approved');
    return { kind: 'redirect', location: back.href };
  }

  private codeFor(client: OAuthClientInformationFull, code: string): IssuedCode {
    const issued = this.codes.get(code);
    if (!issued || issued.expires < Date.now() || issued.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    return issued;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.codeFor(client, code).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const issued = this.codeFor(client, code);
    this.codes.delete(code); // single use
    if (redirectUri !== undefined && redirectUri !== issued.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    if (resource !== undefined && this.checkResource(resource) !== issued.resource) {
      throw new InvalidTargetError('resource does not match the authorization request');
    }
    return this.issueTokens(client.client_id, randomUUID(), issued.resource);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const row = this.db
      .prepare("SELECT grant_id, client_id, resource, expires_at FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'")
      .get(hashToken(refreshToken)) as { grant_id: string; client_id: string; resource: string; expires_at: number } | undefined;
    if (!row || row.client_id !== client.client_id || row.expires_at < nowSeconds()) {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    if (resource !== undefined && this.checkResource(resource) !== row.resource) {
      throw new InvalidTargetError('resource does not match the original grant');
    }
    // Rotate: the old refresh token (and the grant's old access tokens) stop working.
    this.db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(row.grant_id);
    return this.issueTokens(client.client_id, row.grant_id, row.resource);
  }

  private issueTokens(clientId: string, grantId: string, resource: string): OAuthTokens {
    const access = newToken(ACCESS_PREFIX);
    const refresh = newToken(REFRESH_PREFIX);
    const insert = this.db.prepare(
      'INSERT INTO oauth_tokens (hash, kind, grant_id, client_id, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const now = nowSeconds();
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').run(now);
      insert.run(hashToken(access), 'access', grantId, clientId, resource, now + ACCESS_TOKEN_TTL_SECONDS);
      insert.run(hashToken(refresh), 'refresh', grantId, clientId, resource, now + REFRESH_TOKEN_TTL_SECONDS);
    })();
    return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS, refresh_token: refresh };
  }

  /** Synchronous check used by the request auth chain. Returns null for unknown or expired tokens. */
  lookupAccessToken(token: string): AuthInfo | null {
    const row = this.db
      .prepare("SELECT client_id, resource, expires_at FROM oauth_tokens WHERE hash = ? AND kind = 'access'")
      .get(hashToken(token)) as { client_id: string; resource: string; expires_at: number } | undefined;
    if (!row || row.expires_at < nowSeconds() || row.resource !== this.resource) return null;
    return { token, clientId: row.client_id, scopes: [], expiresAt: row.expires_at, resource: new URL(row.resource) };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const info = this.lookupAccessToken(token);
    if (!info) throw new InvalidTokenError('Invalid or expired access token');
    return info;
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const row = this.db.prepare('SELECT grant_id, client_id FROM oauth_tokens WHERE hash = ?').get(hashToken(request.token)) as
      | { grant_id: string; client_id: string }
      | undefined;
    if (row && row.client_id === client.client_id) {
      this.db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(row.grant_id);
    }
  }
}

export function sendHtml(res: Response, status: number, html: string): void {
  res.status(status);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // No scripts at all; inline styles only. form-action is left open because browsers apply it to
  // the redirect back to the client after the form is submitted.
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  res.send(html);
}
