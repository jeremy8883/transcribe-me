import type { NextFunction, Request, Response } from 'express';

/** In-memory token bucket per key. Refills continuously at `perMinute`; burst size equals `perMinute`. */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; updated: number }>();

  private readonly perMinute: number;
  private readonly now: () => number;

  constructor(perMinute: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.now = now;
  }

  /** Returns 0 if allowed, otherwise the number of seconds to wait. */
  take(key: string): number {
    const t = this.now();
    const rate = this.perMinute / 60_000;
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, updated: t };
    b.tokens = Math.min(this.perMinute, b.tokens + (t - b.updated) * rate);
    b.updated = t;
    this.buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) / rate / 1000);
  }
}

export function rateLimit(limiter: TokenBucketLimiter) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.principal?.id ?? 'anonymous';
    const wait = limiter.take(key);
    if (wait > 0) {
      res.setHeader('Retry-After', String(wait));
      res.status(429).json({ error: 'rate_limited', retry_after_seconds: wait });
      return;
    }
    next();
  };
}
