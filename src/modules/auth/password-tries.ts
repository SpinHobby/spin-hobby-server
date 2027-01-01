import { Logger } from '@nestjs/common';
import { rateLimitDisabled } from '../../config/app.config.js';
import { AppError, WrongPasswordError } from '../../common/errors.js';
import { networkOf, secretKey } from '../../common/guards/caller-key.js';
import { FailureBackoff, PASSWORD_RULE } from '../../common/guards/failure-backoff.js';

const KNOWN_FOR_MS = 30 * 86_400_000;
const MAX_KNOWN = 10_000;
const tooMany = (retryAfterSeconds: number) => {
  const minutes = Math.ceil(retryAfterSeconds / 60);
  const wait = minutes === 1 ? '1 minute' : `${minutes} minutes`;
  return new AppError(
    `Too many wrong passwords for this account. Wait ${wait} and try again, or use 'Forgot password' to set a new one.`,
    429,
    'TOO_MANY_TRIES',
    { retryAfterSeconds },
  );
};

/**
 * Wrong passwords counted per account, whichever addresses they come from (the per-address limit is RateLimitGuard's). An address that
 * signed in to the account, or used it signed in, in the last 30 days has a count of its own, so other people's wrong passwords never keep its owner out.
 * Everything is the same for an email that has no account. In memory only, like the rate limits: a deploy starts it again.
 */
export class PasswordTries {
  private readonly logger = new Logger(PasswordTries.name);
  private readonly tries = new FailureBackoff(PASSWORD_RULE);
  /** When each account + address last signed in, oldest first. */
  private readonly known = new Map<string, number>();

  constructor(private readonly clock: () => number = () => Date.now()) {}

  /** Runs one sign-in with a password. Only the answer "wrong password" counts against the account; an outage never does. */
  async run<T>(account: string, ip: string, signIn: () => Promise<T>): Promise<T> {
    if (rateLimitDisabled()) return signIn();
    const home = this.homeKey(account, ip);
    const key = this.isKnown(home) ? home : secretKey('account', account.toLowerCase());
    const { allowed, retryAfterSeconds } = this.tries.start(key, this.clock());
    if (!allowed) throw tooMany(retryAfterSeconds);
    try {
      const session = await signIn();
      if (key === home) this.tries.succeed(key);
      else this.tries.release(key); // what other addresses got wrong still counts for them
      this.remember(account, ip);
      return session;
    } catch (error) {
      if (!(error instanceof WrongPasswordError)) this.tries.release(key);
      else if (this.tries.fail(key, this.clock()))
        this.logger.warn('Too many wrong passwords for one account: further tries have to wait.');
      throw error;
    }
  }

  /** This address has proven it is the account's own (it signed in, or set a new password). */
  remember(account: string, ip: string) {
    this.recognise(account, ip);
    this.tries.succeed(this.homeKey(account, ip));
  }

  /**
   * The account is signed in at this address (however it signed in, and also from before a deploy), so the address is its own. Its
   * count of wrong passwords stays: a session alone must not give endless tries.
   */
  recognise(account: string, ip: string) {
    const home = this.homeKey(account, ip);
    this.known.delete(home);
    this.known.set(home, this.clock());
    for (const [key, at] of this.known) {
      if (this.known.size <= MAX_KNOWN && this.clock() - at < KNOWN_FOR_MS) break;
      this.known.delete(key);
    }
  }

  reset() {
    this.tries.reset();
    this.known.clear();
  }

  private homeKey(account: string, ip: string) {
    return secretKey('home', account.toLowerCase(), networkOf(ip));
  }

  private isKnown(home: string) {
    const at = this.known.get(home);
    return at !== undefined && this.clock() - at < KNOWN_FOR_MS;
  }
}
