// Loaded into the API that `npm run payments:sandbox` starts (node --import), before any of its code. It wraps `fetch`, so that in this run
//   - only the Square and PayPal SANDBOX addresses can be called, whatever the settings say: any other address is refused here;
//   - the script hears what each provider answered (status and error codes only: never a header, a key or a body);
//   - PayPal can be asked for a declined payment (its documented PayPal-Mock-Response header, sandbox only);
//   - the test suite can put a local stand-in in the providers' place (PAYMENTS_SANDBOX_STAND_IN, this computer only).
// The shop's own code is not changed by any of this, and nothing under src/ knows about it.

/** The two addresses a run may reach. */
export const SANDBOX_HOSTS = {
  'https://connect.squareupsandbox.com': 'Square',
  'https://api-m.sandbox.paypal.com': 'PayPal',
};
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The stand-in's address, or null when the real sandboxes are used. Anything but this computer is an error. */
export function standInUrl(value) {
  if (!value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('PAYMENTS_SANDBOX_STAND_IN is not an address.');
  }
  if (!LOOPBACK.has(url.hostname))
    throw new Error('PAYMENTS_SANDBOX_STAND_IN must be an address on this computer.');
  return url.origin;
}

/** Which provider `url` belongs to, and where to send the call (the stand-in, when there is one); null for any other address. */
export function providerFor(url, standIn) {
  const { origin, pathname, search } = new URL(url);
  const provider = SANDBOX_HOSTS[origin];
  if (!provider) return null;
  const address = standIn ? `${standIn}/${provider.toLowerCase()}${pathname}${search}` : url;
  return { provider, address, pathname };
}

const KNOWN_PARTS = new Set(
  'v1 v2 oauth2 token orders payments refunds locations checkout captures capture refund'.split(
    ' ',
  ),
);
/** The path without its ids, for the report. */
export const plainPath = (pathname) =>
  pathname
    .split('/')
    .map((part) => (!part || KNOWN_PARTS.has(part) ? part : '{id}'))
    .join('/');

const text = (value) => (typeof value === 'string' ? value : undefined);
/** What the report keeps of an answer: its status words and error codes. */
export function facts(body) {
  const codes = [
    ...(Array.isArray(body?.errors)
      ? body.errors.map((e) => [text(e?.category), text(e?.code)].filter(Boolean).join('/'))
      : []),
    ...(Array.isArray(body?.details) ? body.details.map((d) => text(d?.issue)) : []),
  ].filter(Boolean);
  const state =
    text(body?.payment?.status) ??
    text(body?.refund?.status) ??
    text(body?.order?.state) ??
    text(body?.status);
  return { ...(codes.length ? { codes } : {}), ...(state ? { state } : {}) };
}

/** Wraps `original` (a fetch); `tell` hears about every provider call, and `mock()` names the PayPal refusal to ask for, if any. */
export function guardedFetch(original, { standIn, tell, mock }) {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const target = providerFor(url, standIn);
    if (!target)
      throw new Error(`Refused by the sandbox check: this run may not call ${new URL(url).host}.`);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const call = { provider: target.provider, method, path: plainPath(target.pathname) };
    const issue =
      target.provider === 'PayPal' && target.pathname.endsWith('/capture') ? mock() : null;
    const options = issue
      ? {
          ...init,
          headers: {
            ...init.headers,
            'PayPal-Mock-Response': JSON.stringify({ mock_application_codes: issue }),
          },
        }
      : init;
    try {
      const res = await original(
        input instanceof Request ? new Request(target.address, input) : target.address,
        options,
      );
      const body = await res
        .clone()
        .json()
        .catch(() => null);
      tell({ ...call, status: res.status, ...facts(body) });
      return res;
    } catch (error) {
      tell({
        ...call,
        lost: error?.name === 'TimeoutError' ? 'no answer in time' : 'connection lost',
      });
      throw error;
    }
  };
}

if (process.env.PAYMENTS_SANDBOX_GUARD === 'on' && process.send) {
  let issue = null;
  globalThis.fetch = guardedFetch(globalThis.fetch, {
    standIn: standInUrl(process.env.PAYMENTS_SANDBOX_STAND_IN),
    tell: (call) => process.send({ call }),
    mock: () => {
      const asked = issue;
      issue = null;
      return asked;
    },
  });
  process.on('message', (message) => {
    if (message?.mockPayPal) issue = message.mockPayPal;
    // messages keep their order, so once this is answered every call made before it has been told
    if (message?.ping) process.send({ pong: message.ping });
  });
}
