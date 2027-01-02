import { Logger } from '@nestjs/common';
import { rateLimitDisabled } from '../../config/app.config.js';
import { networkOf, secretKey } from '../../common/guards/caller-key.js';

const HOUR = 60 * 60_000;
/** Distinct unknown codes an address may send in an hour before those it has sent already are answered without a look-up. */
export const REMEMBER_AFTER = 15;
/** Distinct unknown codes looked up for one address in an hour; past that, only codes it is known to have right are. */
export const LOOKUP_CEILING = 40;
const MAX_ADDRESSES = 10_000;
const MAX_REAL_CODES = 100;

interface Seen {
  /** Codes that do not exist, and when each was first looked up. */
  unknown: Map<string, number>;
  /** Codes this address sent that do exist, which are always looked up. */
  real: Set<string>;
  /** Codes being looked up for the first time: sent again meanwhile, they are looked up too. */
  asking: Set<string>;
  lastLogged: number;
}

/**
 * Discount codes that do not exist, counted per address so they cannot be tried out without end. Each distinct code counts once, as the
 * cart asks for its price again and again. It only ever decides whether a code is looked up: the cart is always priced.
 */
export class UnknownCodes {
  private readonly logger = new Logger(UnknownCodes.name);
  private readonly addresses = new Map<string, Seen>();

  constructor(private readonly clock: () => number = () => Date.now()) {}

  /** Looks the code up with `find`, or answers null (no such code) without doing so once this address has sent too many. */
  async find<T>(ip: string, code: string, find: () => Promise<T | null>): Promise<T | null> {
    if (rateLimitDisabled()) return find();
    const now = this.clock();
    const seen = this.seen(secretKey('address', networkOf(ip)), now);
    const key = secretKey('code', code);
    const before = seen.unknown.has(key);
    if (!seen.real.has(key)) {
      const count = seen.unknown.size;
      if (before ? count >= REMEMBER_AFTER && !seen.asking.has(key) : count >= LOOKUP_CEILING)
        return null;
      // counted before the answer is known, so many sent at once cannot pass the ceiling together
      if (!before) {
        seen.unknown.set(key, now);
        seen.asking.add(key);
      }
    }
    let row: T | null;
    try {
      row = await find();
    } catch (error) {
      if (!before) seen.unknown.delete(key);
      throw error;
    } finally {
      if (!before) seen.asking.delete(key);
    }
    if (row) {
      seen.unknown.delete(key);
      if (seen.real.size < MAX_REAL_CODES) seen.real.add(key);
    } else {
      seen.real.delete(key);
      if (!seen.unknown.has(key)) seen.unknown.set(key, now);
      if (seen.unknown.size >= REMEMBER_AFTER && now - seen.lastLogged >= HOUR) {
        seen.lastLogged = now;
        this.logger.warn('One address sent many discount codes that do not exist.');
      }
    }
    return row;
  }

  reset() {
    this.addresses.clear();
  }

  /** What this address sent in the last hour; the address becomes the newest, and the oldest are dropped past the cap. */
  private seen(address: string, now: number): Seen {
    const seen = this.addresses.get(address) ?? {
      unknown: new Map<string, number>(),
      real: new Set<string>(),
      asking: new Set<string>(),
      lastLogged: -Infinity,
    };
    for (const [key, at] of seen.unknown) if (now - at >= HOUR) seen.unknown.delete(key);
    this.addresses.delete(address);
    this.addresses.set(address, seen);
    for (const oldest of this.addresses.keys()) {
      if (this.addresses.size <= MAX_ADDRESSES) break;
      this.addresses.delete(oldest);
    }
    return seen;
  }
}
