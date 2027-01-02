import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startProviderStandIn, type StandInQuirks } from '../support/provider-stand-in.js';

/*
 * `npm run payments:sandbox` (scripts/payments-sandbox.mjs) against a local stand-in for Square and PayPal. No sandbox is ever contacted
 * here: this proves that the script runs, compares, reports and refuses, not how the providers behave.
 */
const ROOT = join(import.meta.dirname, '..', '..');
const SLOW = 900_000; // a run builds the API, makes a database and starts the API twice
const temp = mkdtempSync(join(tmpdir(), 'payments-sandbox-spec-'));
afterAll(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5 }));

const KEYS = {
  SQUARE_ACCESS_TOKEN: 'made-up-square-token',
  SQUARE_APPLICATION_ID: 'sandbox-sq0idb-made-up',
  SQUARE_LOCATION_ID: 'MADEUPLOCATION',
  PAYPAL_CLIENT_ID: 'made-up-paypal-id',
  PAYPAL_CLIENT_SECRET: 'made-up-paypal-secret',
};
const SANDBOX = { ...KEYS, SQUARE_ENVIRONMENT: 'sandbox', PAYPAL_ENV: 'sandbox' };

/** What a shell has besides our settings: none of the names the script reads, whatever this test run was started with. */
const shell = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      !/^(SQUARE_|PAYPAL_|PAYMENTS_|(DEV_)?DATABASE_URL$|NODE_ENV$|APP_ENV$|RENDER$)/.test(name),
  ),
);

let runs = 0;
/** Runs the command with these settings in its env file, and returns what it printed, its exit code and its report. */
async function run(
  settings: Record<string, string>,
  { args = [], env = {} }: { args?: string[]; env?: Record<string, string> } = {},
) {
  runs += 1;
  const file = join(temp, `keys-${runs}.env`);
  const out = join(temp, `report-${runs}`);
  writeFileSync(
    file,
    Object.entries(settings)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n'),
  );
  const child = spawn(
    process.execPath,
    ['scripts/payments-sandbox.mjs', '--env-file', file, '--out', out, ...args],
    { cwd: ROOT, env: { ...shell, ...env } },
  );
  let printed = '';
  child.stdout.on('data', (chunk) => (printed += String(chunk)));
  child.stderr.on('data', (chunk) => (printed += String(chunk)));
  const code = await new Promise((resolve) => child.once('close', resolve));
  const saved = (type: string) => {
    if (!existsSync(out)) throw new Error(`No report was saved:\n${printed}`);
    const name = readdirSync(out).find((f) => f.endsWith(type))!;
    return readFileSync(join(out, name), 'utf8');
  };
  return { code, printed, saved, json: () => JSON.parse(saved('.json')) };
}

async function against(
  quirks: StandInQuirks,
  settings: Record<string, string>,
  args: string[] = [],
) {
  const standIn = await startProviderStandIn(quirks);
  try {
    const result = await run(settings, { args, env: { PAYMENTS_SANDBOX_STAND_IN: standIn.url } });
    return { ...result, requests: standIn.requests, payments: [...standIn.payments.values()] };
  } finally {
    await standIn.close();
  }
}
type Case = {
  id: string;
  result: string;
  reason?: string;
  calls: { status?: number; codes?: string[]; lost?: string }[];
  checks: { what: string; ok: boolean; expected: unknown; found: unknown }[];
};
const results = (report: { cases: Case[] }) =>
  Object.fromEntries(report.cases.map((c) => [c.id, c.result]));

describe('payments:sandbox, against a stand-in', () => {
  it(
    'passes every case, saves a full report and keeps the keys out of it',
    async () => {
      const before = Math.floor(Date.now() / 1000);
      const { code, printed, saved, json, requests, payments } = await against({}, SANDBOX);
      const report = json();
      const odd = report.cases.filter((c: Case) => !['pass', 'by hand'].includes(c.result));
      expect(odd, printed).toEqual([]);
      expect(code, printed).toBe(0);
      expect(report).toMatchObject({ finished: true, standIn: true });
      expect(Object.keys(results(report))).toEqual([
        'square-good-card',
        'square-declined-then-good',
        'square-wrong-cvv',
        'square-wrong-postal-code',
        'square-charged-twice',
        'square-sale-price',
        'square-discount-code',
        'square-part-refund',
        'square-full-refund',
        'square-cancel-paid',
        'square-one-cent',
        'square-one-dollar',
        'square-cancel-declined',
        'paypal-create',
        'paypal-capture-too-early',
        'paypal-declined',
        'paypal-approved',
        'paypal-part-refund',
        'paypal-rest-refund',
        'square-3ds',
      ]);
      // order numbers, and so every key at the provider, start at the clock: never those of an earlier run
      expect(report.firstOrderId).toBeGreaterThanOrEqual(before);
      const charges = requests.filter((r) => r.path === '/square/v2/payments');
      expect(charges[0].body.idempotency_key).toBe(`spin-hobby-payment-${report.firstOrderId}`);
      // one order is never paid twice at Square
      const paidOrders = payments.map((p) => p.order_id);
      expect(new Set(paidOrders).size).toBe(paidOrders.length);
      expect(payments.map((p) => p.amount_money.amount)).toEqual(expect.arrayContaining([1, 100]));

      const everything = [printed, saved('.md'), saved('.json')].join('\n');
      for (const key of Object.values(KEYS)) expect(everything).not.toContain(key);
      expect(everything).not.toContain('stand-in-token');
      expect(everything).not.toContain('sandbox.buyer');
      expect(everything).not.toContain('Jasper');
      expect(saved('.md')).toContain('local stand-in, not a sandbox');
    },
    SLOW,
  );

  it(
    'says which answer differs, with the provider codes, and what a lost connection left open',
    async () => {
      const { code, printed, json } = await against(
        {
          squareMinimum: 50,
          squareDropsOn: 'cnon:card-nonce-rejected-cvv',
          neverApproved: true,
          squareLookup: (kind, held, order) => {
            const down = { status: 503, body: {} };
            const total = order?.total_money.amount;
            // the 1 dollar order: a difference first, then no answer
            if (total === 100)
              return kind === 'orders'
                ? { status: 200, body: { order: { ...held, reference_id: 'another' } } }
                : down;
            if (kind !== 'payments') return undefined;
            // the sale: no answer, and nothing that differs
            if (order?.line_items[0].base_price_money.amount === 4000) return down;
            // the discount code: Square does not know the payment
            if (order?.total_discount_money.amount === 390) return { status: 404, body: {} };
            return undefined;
          },
        },
        SANDBOX,
        ['--skip-build', '--paypal-wait', '0'],
      );
      const report = json();
      expect(report.finished, printed).toBe(true);
      expect(code, printed).toBe(1);
      const byId = (id: string): Case => report.cases.find((c: Case) => c.id === id);
      const differs = report.cases.filter((c: Case) => c.result === 'differs');
      expect(
        differs.map((c: Case) => c.id),
        printed,
      ).toEqual(['square-discount-code', 'square-one-cent', 'square-one-dollar']);
      expect(byId('square-one-cent').calls).toContainEqual(
        expect.objectContaining({ status: 400, codes: ['INVALID_REQUEST_ERROR/AMOUNT_TOO_LOW'] }),
      );
      expect(printed).toMatch(/DIFFERS\s+Square: An order of 1 cent/);
      expect(byId('square-wrong-cvv')).toMatchObject({
        result: 'not run',
        reason: 'Square: connection lost, so the outcome is not known',
      });
      // what was found before Square stopped answering still counts, and is printed
      const noAnswer = 'Square answered 503 when asked (no code)';
      const failed = (id: string) => byId(id).checks.filter((c) => !c.ok);
      expect(byId('square-one-dollar').reason).toBe(noAnswer);
      expect(failed('square-one-dollar')).toMatchObject([{ found: 'another' }]);
      expect(printed).toMatch(/names the shop's order: expected "spin-hobby-\d+", found "another"/);
      expect(byId('square-sale-price')).toMatchObject({ result: 'not run', reason: noAnswer });
      expect(failed('square-sale-price')).toEqual([]);
      expect(failed('square-discount-code')).toMatchObject([
        { found: 'Square answered 404 when asked (no code)' },
      ]);
      expect(printed).toMatch(/\b3 differ,/);
      // a case that was not run shows what it saw too
      expect(printed).toContain('the buyer is told the card was declined: expected');
      expect(byId('square-wrong-postal-code').result).toBe('pass'); // the run goes on
      expect(byId('paypal-approved').reason).toMatch(/nobody approved/);
      expect(byId('paypal-rest-refund').result).toBe('not run');
    },
    SLOW,
  );

  it(
    'runs the provider that has keys, and says why a sandbox account cannot be used',
    async () => {
      const { code, printed, json, requests } = await against(
        { currency: 'USD' },
        { ...SANDBOX, PAYPAL_CLIENT_SECRET: '' },
        ['--skip-build'],
      );
      const report = json();
      expect(code, printed).toBe(1);
      const reason = (id: string) => report.cases.find((c: Case) => c.id === id).reason;
      expect(reason('square-good-card')).toMatch(/sells in USD/);
      expect(reason('paypal-create')).toBe('no keys (PAYPAL_CLIENT_SECRET)');
      expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        'GET /square/v2/locations/MADEUPLOCATION',
      ]);
    },
    SLOW,
  );
});

describe('payments:sandbox refuses to start', () => {
  it.each<[string, Record<string, string>, RegExp]>([
    ['production Square', { SQUARE_ENVIRONMENT: 'production' }, /SQUARE_ENVIRONMENT must be/],
    ['production Square, older name', { SQUARE_ENV: 'production' }, /SQUARE_ENVIRONMENT must be/],
    ['Square with no environment', { SQUARE_ENVIRONMENT: '' }, /SQUARE_ENVIRONMENT must be/],
    ['live PayPal', { PAYPAL_ENV: 'live' }, /PAYPAL_ENV must be/],
    ['PayPal with no environment', { PAYPAL_ENV: '' }, /PAYPAL_ENV must be/],
    ['a production application id', { SQUARE_APPLICATION_ID: 'sq0idp-x' }, /not a sandbox one/],
    ['a deployed shop', { NODE_ENV: 'production' }, /deployed shop/],
    ['another database', { DATABASE_URL: 'postgresql://u:p@db.example.com/x' }, /not on this/],
    [
      'no keys at all',
      Object.fromEntries(Object.keys(KEYS).map((name) => [name, ''])),
      /No sandbox keys/,
    ],
  ])(
    'with %s',
    async (_what, change, message) => {
      const { code, printed } = await run({ ...SANDBOX, ...change });
      expect(printed).toMatch(message);
      expect(code).toBe(2);
      expect(printed).not.toContain('Building');
      for (const key of Object.values(KEYS)) expect(printed).not.toContain(key);
    },
    60_000,
  );

  it('with production settings in the shell, whatever the file says', async () => {
    const { code, printed } = await run(SANDBOX, { env: { SQUARE_ENVIRONMENT: 'production' } });
    expect(printed).toMatch(/SQUARE_ENVIRONMENT must be/);
    expect(code).toBe(2);
  }, 60_000);

  it('with a key file that git would pick up, or a stand-in on another computer', async () => {
    const tracked = await run(SANDBOX, { args: ['--env-file', '.env.example'] });
    expect(tracked.printed).toMatch(/not ignored by git/);
    expect(tracked.code).toBe(2);
    const away = await run(SANDBOX, {
      env: { PAYMENTS_SANDBOX_STAND_IN: 'https://example.com' },
    });
    expect(away.printed).toMatch(/must be an address on this computer/);
    expect(away.code).toBe(2);
  }, 60_000);
});

describe('the guard around every outgoing call', () => {
  it('lets only the two sandboxes through, and tells no more than status and codes', async () => {
    // (a plain script without types, so its name is kept from the compiler)
    const script: string = '../../scripts/payments-sandbox/provider-guard.mjs';
    const { guardedFetch } = (await import(script)) as {
      guardedFetch: (...args: unknown[]) => typeof fetch;
    };
    const told: unknown[] = [];
    const reached: string[] = [];
    const guarded = guardedFetch(
      async (url: string) => {
        reached.push(url);
        return Response.json({ payment: { id: 'PAY-1', status: 'COMPLETED' }, secret: 'x' });
      },
      { standIn: null, tell: (call: unknown) => told.push(call), mock: () => null },
    );
    for (const address of [
      'https://connect.squareup.com/v2/payments',
      'https://api-m.paypal.com/v2/checkout/orders',
      'https://api.resend.com/emails',
    ])
      await expect(guarded(address, { method: 'POST' })).rejects.toThrow(/may not call/);
    expect(reached).toEqual([]);
    await guarded('https://connect.squareupsandbox.com/v2/payments/PAY-1');
    expect(reached).toEqual(['https://connect.squareupsandbox.com/v2/payments/PAY-1']);
    expect(told).toEqual([
      {
        provider: 'Square',
        method: 'GET',
        path: '/v2/payments/{id}',
        status: 200,
        state: 'COMPLETED',
      },
    ]);
  });
});
