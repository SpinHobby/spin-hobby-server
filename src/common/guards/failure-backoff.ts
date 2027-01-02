const MINUTE = 60_000;

export interface BackoffRule {
  /** Failures inside `windowMs` before the first wait. */
  limit: number;
  windowMs: number;
  /** How long each wait lasts: the first after `limit` failures, the next after one more failure, and so on; the last one repeats. */
  waitsMs: number[];
  /** A key with no failure for this long (after its wait) starts from nothing again. */
  forgetMs: number;
  /** The most keys remembered at once. */
  maxKeys: number;
}

interface Entry {
  failures: number[];
  /** How many waits it has had so far. */
  waits: number;
  blockedUntil: number;
  /** Tries let through whose answer is not known yet. */
  pending: number;
  touched: number;
}

export interface Try {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * Counts failures per key and, past a limit, lets no further try through for a growing wait; after each wait one try is let through.
 * Every try that `start` lets through is ended by exactly one of `fail`, `succeed` or `release`. Until then it counts as a failure
 * would, so many tries sent at once cannot pass the limit together.
 */
export class FailureBackoff {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly rule: BackoffRule) {}

  start(key: string, now = Date.now()): Try {
    const entry = this.current(key, now);
    if (entry.blockedUntil > now)
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000)),
      };
    const left = entry.waits ? 1 : this.rule.limit - entry.failures.length;
    if (entry.pending >= left) return { allowed: false, retryAfterSeconds: 1 };
    entry.pending += 1;
    this.keep(key, entry, now);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** The try failed. True when this is the failure that started the key's first wait. */
  fail(key: string, now = Date.now()): boolean {
    const entry = this.current(key, now);
    entry.pending = Math.max(0, entry.pending - 1);
    entry.failures.push(now);
    const waits = entry.waits > 0 || entry.failures.length >= this.rule.limit;
    if (waits) {
      const wait = this.rule.waitsMs[Math.min(entry.waits, this.rule.waitsMs.length - 1)];
      entry.blockedUntil = now + wait;
      entry.waits += 1;
      entry.failures = [];
    }
    this.keep(key, entry, now);
    return waits && entry.waits === 1;
  }

  /** The try succeeded: the key starts from nothing again. */
  succeed(key: string) {
    this.entries.delete(key);
  }

  /** The try said nothing about the key (an outage): it is not counted. */
  release(key: string) {
    const entry = this.entries.get(key);
    if (entry) entry.pending = Math.max(0, entry.pending - 1);
  }

  reset() {
    this.entries.clear();
  }

  get size() {
    return this.entries.size;
  }

  private current(key: string, now: number): Entry {
    const entry = this.entries.get(key);
    if (!entry || this.idle(entry, now))
      return {
        failures: [],
        waits: 0,
        blockedUntil: 0,
        pending: entry?.pending ?? 0,
        touched: now,
      };
    entry.failures = entry.failures.filter((t) => now - t < this.rule.windowMs);
    return entry;
  }

  private idle(entry: Entry, now: number) {
    return now - Math.max(entry.touched, entry.blockedUntil) >= this.rule.forgetMs;
  }

  /** Saves the entry as the newest one, and bounds the memory under a flood of distinct keys. */
  private keep(key: string, entry: Entry, now: number) {
    entry.touched = now;
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > this.rule.maxKeys) this.prune(now);
  }

  /** Idle keys go first, then the oldest that are not waiting (a flood must not end a wait early), then the oldest. */
  private prune(now: number) {
    for (const [key, entry] of this.entries) if (this.idle(entry, now)) this.entries.delete(key);
    const target = Math.floor(this.rule.maxKeys * 0.9);
    if (this.entries.size <= this.rule.maxKeys) return;
    for (const waitingToo of [false, true])
      for (const [key, entry] of this.entries) {
        if (this.entries.size <= target) return;
        if (waitingToo || entry.blockedUntil <= now) this.entries.delete(key);
      }
  }
}

/** Wrong passwords for one account: 10 in 15 minutes, then a wait of 1, 2, 5 and then 15 minutes before each further try. */
export const PASSWORD_RULE: BackoffRule = {
  limit: 10,
  windowMs: 15 * MINUTE,
  waitsMs: [MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE],
  forgetMs: 60 * MINUTE,
  maxKeys: 10_000,
};
