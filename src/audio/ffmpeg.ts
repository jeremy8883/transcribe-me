import { spawn } from 'node:child_process';

/**
 * Thin, reusable ffmpeg/ffprobe wrappers. Kept generic on purpose: a future "cut the good bits
 * into a new MP3" feature can build on `cut` and `concat` without touching the STT pipeline.
 */

export class FfmpegError extends Error {
  readonly stderr: string;
  constructor(message: string, stderr: string) {
    super(message);
    this.stderr = stderr;
    this.name = 'FfmpegError';
  }
}

export function run(cmd: string, args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    // Only keep the tail of stderr; ffmpeg is chatty.
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
    child.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') reject(new FfmpegError(`${cmd} is not installed`, ''));
      else reject(err);
    });
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else {
        const lastLine = stderr.trim().split('\n').pop() ?? '';
        reject(new FfmpegError(`${cmd} exited with code ${code}: ${lastLine}`, stderr));
      }
    });
  });
}

const FF = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];

/** Duration in seconds, from container metadata (falls back to decoding if needed). */
export async function probeDuration(file: string, signal?: AbortSignal): Promise<number> {
  const { stdout } = await run(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file],
    signal,
  );
  const d = Number(stdout.trim());
  if (Number.isFinite(d) && d > 0) return d;
  throw new FfmpegError("Couldn't determine the audio duration; the file may not be audio.", stdout);
}

export type SttAudioFormat = 'mp3' | 'opus';

export const extensionFor = (f: SttAudioFormat) => (f === 'mp3' ? 'mp3' : 'ogg');

/**
 * Re-encode to speech-friendly mono 16 kHz at a low bitrate (Whisper resamples to 16 kHz anyway).
 * 10 minutes is ~2.4 MB as 32 kbps MP3, far below the 25 MB upload limit.
 */
export async function encodeForStt(src: string, dst: string, format: SttAudioFormat, signal?: AbortSignal): Promise<void> {
  const codec = format === 'mp3' ? ['-c:a', 'libmp3lame', '-b:a', '32k'] : ['-c:a', 'libopus', '-b:a', '24k', '-application', 'voip'];
  await run('ffmpeg', [...FF, '-i', src, '-vn', '-map_metadata', '-1', '-ac', '1', '-ar', '16000', ...codec, dst], signal);
}

/**
 * Extract [start, start+duration) from src. With `reencode: false` (default) this is a fast stream
 * copy, accurate to the nearest audio frame (~26 ms for MP3), which is fine for STT chunks.
 */
export async function cut(
  src: string,
  dst: string,
  start: number,
  duration: number,
  opts: { reencode?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  const codec = opts.reencode ? [] : ['-c', 'copy'];
  await run('ffmpeg', [...FF, '-ss', start.toFixed(3), '-t', duration.toFixed(3), '-i', src, '-vn', ...codec, dst], opts.signal);
}

/** Concatenate files with the same codec parameters (concat demuxer, stream copy). */
export async function concat(listFile: string, dst: string, signal?: AbortSignal): Promise<void> {
  await run('ffmpeg', [...FF, '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', dst], signal);
}
