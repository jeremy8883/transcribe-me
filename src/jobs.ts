import { EventEmitter } from 'node:events';
import { log, logContext } from './log.ts';

/** Counting semaphore, used to cap concurrent STT requests across all jobs. */
export class Semaphore {
  private waiting: (() => void)[] = [];
  private available: number;
  constructor(available: number) {
    this.available = available;
  }

  async use<T>(fn: () => Promise<T>): Promise<T> {
    if (this.available > 0) this.available--;
    else await new Promise<void>((r) => this.waiting.push(r));
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.available++;
    }
  }
}

export type JobRunner = (transcriptId: string, signal: AbortSignal) => Promise<void>;

/**
 * In-process FIFO job queue with bounded concurrency. Job state lives in SQLite; this only tracks
 * what is queued/running in memory so callers can wait for completion or cancel.
 */
export class JobQueue {
  private readonly pending: string[] = [];
  private readonly running = new Map<string, AbortController>();
  private readonly events = new EventEmitter();

  private readonly concurrency: number;
  private readonly runner: JobRunner;

  constructor(concurrency: number, runner: JobRunner) {
    this.concurrency = concurrency;
    this.runner = runner;
    this.events.setMaxListeners(0);
  }

  enqueue(id: string): void {
    if (this.isActive(id)) return;
    this.pending.push(id);
    this.pump();
  }

  isActive(id: string): boolean {
    return this.running.has(id) || this.pending.includes(id);
  }

  /** Abort a running job or drop a queued one. */
  cancel(id: string): void {
    const i = this.pending.indexOf(id);
    if (i >= 0) {
      this.pending.splice(i, 1);
      this.events.emit(`done:${id}`);
    }
    this.running.get(id)?.abort(new Error('cancelled'));
  }

  /** Resolves true once the job is no longer active, or false after `ms`. */
  waitFor(id: string, ms: number): Promise<boolean> {
    if (!this.isActive(id)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.events.off(`done:${id}`, done);
        resolve(false);
      }, ms);
      this.events.once(`done:${id}`, done);
    });
  }

  /** Wait for everything to drain (tests and graceful shutdown). */
  async idle(): Promise<void> {
    while (this.pending.length || this.running.size) await new Promise((r) => setTimeout(r, 20));
  }

  /** Abort all running jobs; they stay 'processing' in the DB and are re-queued on next start. */
  shutdown(): void {
    this.pending.length = 0;
    for (const c of this.running.values()) c.abort(new Error('shutdown'));
  }

  private pump(): void {
    while (this.running.size < this.concurrency && this.pending.length) {
      const id = this.pending.shift()!;
      const controller = new AbortController();
      this.running.set(id, controller);
      void logContext
        .run({ transcriptId: id }, () => this.runner(id, controller.signal))
        .catch((err) => log.error({ err, transcriptId: id }, 'job runner crashed'))
        .finally(() => {
          this.running.delete(id);
          this.events.emit(`done:${id}`);
          this.pump();
        });
    }
  }
}
