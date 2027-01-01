import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { AppError } from '../errors.js';
import { rateLimitDisabled, rateLimitPerMinute } from '../../config/app.config.js';

/** How many keys one limiter remembers before it drops some. */
export const MAX_KEYS = 10_000;

/** Sliding-window counter: remembers when each key last hit, and refuses once `limit` hits fall inside `windowMs`. */
export class RateLimiter {
  /** Each key's hits, with the window they are counted over (one limiter serves routes with different windows). */
  private readonly hits = new Map<string, { times: number[]; windowMs: number }>();

  constructor(private readonly maxKeys = MAX_KEYS) {}

  hit(
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now(),
  ): { allowed: boolean; retryAfterSeconds: number } {
    const recent = (this.hits.get(key)?.times ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      this.hits.set(key, { times: recent, windowMs });
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000)),
      };
    }
    recent.push(now);
    this.hits.set(key, { times: recent, windowMs });
    if (this.hits.size > this.maxKeys) this.prune(now);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  reset() {
    this.hits.clear();
  }

  /**
   * Bounds memory under a flood of distinct addresses: drops the keys with no hit left inside their own window. If that isn't enough,
   * the shortest windows go first (the general per-minute counters before the hour-long ones), least recently used first, down to 90%
   * so that a flood doesn't start this again on every request.
   */
  private prune(now: number) {
    const last = (times: number[]) => times.at(-1) ?? 0;
    for (const [key, { times, windowMs }] of this.hits)
      if (now - last(times) >= windowMs) this.hits.delete(key);
    if (this.hits.size <= this.maxKeys) return;
    const order = [...this.hits].sort(
      ([, a], [, b]) => a.windowMs - b.windowMs || last(a.times) - last(b.times),
    );
    for (const [key] of order.slice(0, this.hits.size - Math.floor(this.maxKeys * 0.9)))
      this.hits.delete(key);
  }
}

export interface RateLimitRule {
  limit: number;
  windowMs: number;
}
const RULE_KEY = 'spinhobby:rate-limit';
const SKIP_KEY = 'spinhobby:rate-limit-skip';
/** Per-route limit, counted per IP in addition to the global one. */
export const RateLimit = (rule: RateLimitRule) => SetMetadata(RULE_KEY, rule);
/** Exempt a route or controller (webhooks, health checks, images). */
export const SkipRateLimit = () => SetMetadata(SKIP_KEY, true);

const MESSAGE = 'Too many requests. Please wait a moment and try again.';

/** Per-IP limits: a generous global ceiling (shared Wi-Fi at conventions) plus tighter ones on sensitive routes. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly limiter = new RateLimiter();

  constructor(private readonly reflector: Reflector) {}

  reset() {
    this.limiter.reset();
  }

  canActivate(context: ExecutionContext): boolean {
    if (rateLimitDisabled()) return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(SKIP_KEY, targets)) return true;
    const http = context.switchToHttp();
    const ip = http.getRequest<Request>().ip ?? 'unknown';

    const globalLimit = rateLimitPerMinute();
    const checks: { bucket: string; rule: RateLimitRule }[] = [
      {
        bucket: 'global',
        rule: {
          limit: Number.isFinite(globalLimit) && globalLimit > 0 ? globalLimit : 300,
          windowMs: 60_000,
        },
      },
    ];
    const rule = this.reflector.getAllAndOverride<RateLimitRule | undefined>(RULE_KEY, targets);
    if (rule)
      checks.push({ bucket: `${context.getClass().name}.${context.getHandler().name}`, rule });

    for (const { bucket, rule: r } of checks) {
      const result = this.limiter.hit(`${bucket}|${ip}`, r.limit, r.windowMs);
      if (!result.allowed) {
        http.getResponse<Response>().setHeader('Retry-After', String(result.retryAfterSeconds));
        throw new AppError(MESSAGE, 429, 'RATE_LIMITED', {
          retryAfterSeconds: result.retryAfterSeconds,
        });
      }
    }
    return true;
  }
}
