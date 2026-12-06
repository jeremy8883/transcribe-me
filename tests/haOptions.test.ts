import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyHaOptions } from '../src/haOptions.ts';
import { loadConfig } from '../src/config.ts';
import { API_KEY, PATH_TOKEN, tempDir } from './helpers.ts';

describe('applyHaOptions', () => {
  it('maps add-on options to upper-case env vars that loadConfig understands', () => {
    const file = join(tempDir(), 'options.json');
    writeFileSync(
      file,
      JSON.stringify({ api_key: API_KEY, path_token: PATH_TOKEN, stt_api_key: '', keep_audio: true, max_episode_minutes: 90 }),
    );
    const env: NodeJS.ProcessEnv = { DATA_DIR: '/data', MAX_EPISODE_MINUTES: '30' };
    expect(applyHaOptions(env, file)).toBe(true);
    expect(env.API_KEY).toBe(API_KEY);
    expect(env.STT_API_KEY).toBeUndefined(); // empty options are skipped
    expect(env.KEEP_AUDIO).toBe('true');
    expect(env.MAX_EPISODE_MINUTES).toBe('30'); // existing env wins
    const c = loadConfig(env);
    expect(c.KEEP_AUDIO).toBe(true);
    expect(c.PATH_TOKEN).toBe(PATH_TOKEN);
  });

  it('is a no-op outside Home Assistant', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(applyHaOptions(env, '/nonexistent/options.json')).toBe(false);
    expect(env).toEqual({});
  });
});
