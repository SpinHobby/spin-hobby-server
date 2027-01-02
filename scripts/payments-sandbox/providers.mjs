// The script's own look at the two sandboxes, to compare what they hold with what the shop recorded. It only ever reads (and asks PayPal for
// the access token that reading needs); every payment and refund goes through the shop's own API.
import { facts, guardedFetch } from './provider-guard.mjs';

const TIMEOUT_MS = 30_000;
const SQUARE = 'https://connect.squareupsandbox.com';
const PAYPAL = 'https://api-m.sandbox.paypal.com';

/** The provider could not be reached or read; the case can't be finished. */
export class Unreachable extends Error {}
/** The provider answered that it has no such order or payment: a difference, since the shop recorded it. */
export class NotHeld extends Error {}

export class ProviderReader {
  constructor(settings) {
    this.settings = settings;
    this.fetch = guardedFetch(globalThis.fetch, {
      standIn: settings.standIn,
      tell: () => undefined,
      mock: () => null,
    });
  }

  async read(provider, url, init) {
    let res;
    try {
      res = await this.fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const body = await res.json().catch(() => ({}));
      if (res.ok) return body;
      const { codes = [] } = facts(body);
      throw new (res.status === 404 ? NotHeld : Unreachable)(
        `${provider} answered ${res.status} when asked (${[...codes, body.error].filter((c) => typeof c === 'string').join(', ') || 'no code'})`,
      );
    } catch (error) {
      if (error instanceof Unreachable || error instanceof NotHeld) throw error;
      throw new Unreachable(`${provider} could not be reached`);
    }
  }

  square(path) {
    const { keys, squareApiVersion } = this.settings;
    return this.read('Square', `${SQUARE}${path}`, {
      headers: {
        authorization: `Bearer ${keys.SQUARE_ACCESS_TOKEN}`,
        ...(squareApiVersion ? { 'square-version': squareApiVersion } : {}),
      },
    });
  }

  async paypal(path) {
    const { keys } = this.settings;
    const basic = Buffer.from(`${keys.PAYPAL_CLIENT_ID}:${keys.PAYPAL_CLIENT_SECRET}`);
    const { access_token: token } = await this.read('PayPal', `${PAYPAL}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic.toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    if (!path) return null;
    return this.read('PayPal', `${PAYPAL}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  }

  /** Why Square's keys can't be used for this check, or null. */
  async squareProblem() {
    try {
      const { location } = await this.square(
        `/v2/locations/${encodeURIComponent(this.settings.keys.SQUARE_LOCATION_ID)}`,
      );
      if (location?.currency !== 'CAD')
        return `the sandbox location sells in ${location?.currency ?? 'an unknown currency'}, and the shop charges CAD. Make a Canadian sandbox test account (docs/PAYMENTS-SANDBOX.md)`;
      if (location.status !== 'ACTIVE') return 'the sandbox location is not active';
      return null;
    } catch (error) {
      return error.message;
    }
  }

  async paypalProblem() {
    try {
      await this.paypal(null);
      return null;
    } catch (error) {
      return error.message;
    }
  }
}
