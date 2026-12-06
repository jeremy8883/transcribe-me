import { existsSync, readFileSync } from 'node:fs';

/**
 * Home Assistant add-ons receive their settings as /data/options.json (written by the Supervisor
 * from the add-on's Configuration tab) rather than environment variables. Map each option to the
 * env var of the same name in upper case (`stt_api_key` → `STT_API_KEY`), without overriding
 * variables that are already set. Outside Home Assistant the file doesn't exist and this is a no-op.
 */
export function applyHaOptions(env: NodeJS.ProcessEnv = process.env, file = env.HA_OPTIONS_FILE ?? '/data/options.json'): boolean {
  if (!existsSync(file)) return false;
  let options: Record<string, unknown>;
  try {
    options = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Could not read add-on options from ${file}: ${(err as Error).message}`);
  }
  for (const [name, value] of Object.entries(options)) {
    if (value === null || value === undefined || value === '') continue;
    const key = name.toUpperCase();
    if (env[key] === undefined || env[key] === '') env[key] = String(value);
  }
  return true;
}
