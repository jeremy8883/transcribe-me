import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => ['1', 'true', 'yes', 'on'].includes((v ?? '').toLowerCase()));

/** Treats an empty variable as unset (Docker and Home Assistant pass empty strings for blank options). */
const optional = <T extends z.ZodType>(t: T) => z.preprocess((v) => (v === '' ? undefined : v), t.optional());

const int = (def: number, min = 0) => z.coerce.number().int().min(min).default(def);

const schema = z.object({
  API_KEY: z.string().min(32, 'API_KEY must be at least 32 characters (use `openssl rand -hex 32`)'),
  PATH_TOKEN: optional(
    z
      .string()
      .min(32, 'PATH_TOKEN must be at least 32 characters (use `openssl rand -hex 32`)')
      .regex(/^[A-Za-z0-9_-]+$/, 'PATH_TOKEN must be URL-safe: letters, digits, _ and - only'),
  ),
  /** Externally visible origin, e.g. https://transcribe.example.com. Needed for OAuth. */
  PUBLIC_URL: optional(
    z
      .string()
      .url('PUBLIC_URL must be a URL like https://transcribe.example.com')
      .transform((v) => new URL(v))
      .refine((u) => u.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(u.hostname), 'PUBLIC_URL must use https')
      .refine((u) => u.pathname === '/' && !u.search && !u.hash, 'PUBLIC_URL must be just the origin, e.g. https://transcribe.example.com'),
  ),
  /** Password typed on the OAuth approval page. Setting it (with PUBLIC_URL) enables OAuth. */
  OAUTH_PASSWORD: optional(z.string().min(12, 'OAUTH_PASSWORD must be at least 12 characters')),

  HOST: z.string().default('0.0.0.0'),
  PORT: int(8080, 1),
  DATA_DIR: z.string().default('/data'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  STT_BASE_URL: z.string().url().default('https://api.groq.com/openai/v1'),
  STT_API_KEY: z.string().default(''),
  STT_MODEL: z.string().default('whisper-large-v3'),
  STT_CONCURRENCY: int(8, 1),
  /** Container sent to the STT provider. mp3 works everywhere; opus is smaller but not universally accepted. */
  STT_AUDIO_FORMAT: z.enum(['mp3', 'opus']).default('mp3'),
  STT_TIMEOUT_SECONDS: int(300, 10),

  CHUNK_SECONDS: int(600, 60),
  CHUNK_OVERLAP_SECONDS: int(5, 0),

  MAX_EPISODE_MINUTES: int(240, 1),
  MAX_STT_MINUTES_PER_DAY: int(600, 0),
  MAX_CONCURRENT_JOBS: int(2, 1),
  MAX_DOWNLOAD_MB: int(1500, 1),
  KEEP_AUDIO: bool,
  /** Let tool calls fetch private/LAN addresses (e.g. a feed on your own network). Off by default. */
  ALLOW_PRIVATE_URLS: bool,

  RATE_LIMIT_PER_MINUTE: int(60, 1),
  USER_AGENT: z.string().default('transcribe-me/1.0 (self-hosted podcast transcriber)'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Only report which variables are wrong and why, never their values.
    const problems = parsed.error.issues
      .map((i) => {
        const name = i.path.join('.');
        const missing = env[name] === undefined || env[name] === '';
        return missing
          ? `  ${name} is required. Set it in .env, or as ${name.toLowerCase()} in the Home Assistant add-on's Configuration tab.`
          : `  ${name}: ${i.message}`;
      })
      .join('\n');
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  const c = parsed.data;
  const problems: string[] = [];
  if (c.API_KEY === c.PATH_TOKEN) problems.push('API_KEY and PATH_TOKEN must be different secrets');
  if (c.OAUTH_PASSWORD && (c.OAUTH_PASSWORD === c.API_KEY || c.OAUTH_PASSWORD === c.PATH_TOKEN)) {
    problems.push('OAUTH_PASSWORD must differ from API_KEY and PATH_TOKEN');
  }
  if (c.OAUTH_PASSWORD && !c.PUBLIC_URL) problems.push('OAUTH_PASSWORD is set, so PUBLIC_URL is required (e.g. https://transcribe.example.com)');
  if (c.PUBLIC_URL && !c.OAUTH_PASSWORD) problems.push('PUBLIC_URL is set, so OAUTH_PASSWORD is required to enable OAuth sign-in');
  if (problems.length) throw new Error(`Invalid configuration:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  return c;
}
