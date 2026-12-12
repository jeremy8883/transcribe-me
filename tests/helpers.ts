import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Express } from 'express';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { setLogLevel } from '../src/log.ts';
import { SqliteOAuthProvider } from '../src/oauth/provider.ts';

setLogLevel('silent');

export const PUBLIC_URL = 'https://transcribe.example';
export const OAUTH_PASSWORD = 'correct horse battery staple';
/** The minimum environment loadConfig() accepts. */
export const AUTH_ENV = { PUBLIC_URL, OAUTH_PASSWORD };

/** A fresh OAuth provider on its own SQLite file, for tests that build the app directly. */
export function testOAuth(password = OAUTH_PASSWORD) {
  const db = new Database(join(tempDir('oauth-'), 'auth.sqlite'));
  const publicUrl = new URL(PUBLIC_URL);
  const provider = new SqliteOAuthProvider({ db, password, resourceUrl: new URL('/mcp', publicUrl) });
  return { provider, publicUrl, db };
}

export async function listen(app: Express): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export function tempDir(prefix = 'tm-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
