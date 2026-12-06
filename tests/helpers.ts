import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Express } from 'express';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setLogLevel } from '../src/log.ts';

setLogLevel('silent');

export const API_KEY = 'k'.repeat(16) + 'test-api-key-0123456789';
export const PATH_TOKEN = 'p'.repeat(16) + 'test-path-token-0123456789';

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
