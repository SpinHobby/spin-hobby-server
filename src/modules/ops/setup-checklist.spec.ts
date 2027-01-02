import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setupChecklist, setupEnvironment, type SetupFacts } from './setup-checklist.js';

/** A live shop with everything the checklist asks for; each test takes away or changes what it is about. */
const LIVE: Record<string, string> = {
  NODE_ENV: 'production',
  OWNER_EMAILS: 'owner@shop.com, second@shop.com',
  STAFF_EMAILS: 'staff@shop.com',
  RESEND_API_KEY: 'x',
  FROM_EMAIL: 'shop@shop.com',
  RESEND_DAILY_LIMIT: '500',
  RESEND_MONTHLY_LIMIT: '0',
  SHOP_MAILING_ADDRESS: '1 Street',
  SQUARE_ACCESS_TOKEN: 'x',
  SQUARE_LOCATION_ID: 'x',
  SQUARE_APPLICATION_ID: 'x',
  SQUARE_ENV: 'production',
  SQUARE_WEBHOOK_SIGNATURE_KEY: 'x',
  SQUARE_WEBHOOK_URL: 'https://api.shop.com/webhooks/square',
  SQUARE_SYNC_INTERVAL_MINUTES: '5',
  PAYPAL_CLIENT_ID: 'x',
  PAYPAL_CLIENT_SECRET: 'x',
  PAYPAL_ENV: 'live',
  PAYPAL_WEBHOOK_ID: 'x',
  SENTRY_DSN: 'x',
};
const FACTS: SetupFacts = {
  settings: {
    payment_provider: 'square',
    ship_from_postal: 'T2P 1J9',
    ship_from_city: 'Calgary',
    ship_from_province: 'AB',
  },
  squareWebhook: { ageMinutes: 90 },
};

const before = process.env;
beforeEach(() => {
  process.env = {};
});
afterEach(() => {
  process.env = before;
});

/** The whole list with these settings over the full ones; `undefined` takes a setting away. */
function list(change: Record<string, string | undefined> = {}, facts: Partial<SetupFacts> = {}) {
  process.env = {};
  for (const [name, value] of Object.entries({ ...LIVE, ...change }))
    if (value !== undefined) process.env[name] = value;
  return setupChecklist({ ...FACTS, ...facts }).flatMap((g) => g.items);
}
const one = (key: string, ...given: Parameters<typeof list>) => {
  const item = list(...given).find((i) => i.key === key);
  if (!item) throw new Error(`no item ${key}`);
  return item;
};
const keys = (items: ReturnType<typeof list>, state: string) =>
  items.filter((i) => i.state === state).map((i) => i.key);
const paypalPays = { settings: { ...FACTS.settings!, payment_provider: 'paypal' } };
const nothing = Object.fromEntries(Object.keys(LIVE).map((name) => [name, undefined]));

describe('the checklist of server settings', () => {
  it('has nothing to fix on a live shop with everything set, and every key once', () => {
    const items = list();
    expect(keys(items, 'missing')).toEqual([]);
    expect(keys(items, 'check')).toEqual(['square.subscriptions', 'safety.monitor']);
    expect(keys(list({}, paypalPays), 'check')).toContain('paypal.subscriptions');
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
    for (const i of items) {
      expect(i.says && i.where && i.title).toBeTruthy();
      expect(i.key.startsWith(`${i.group}.`)).toBe(true);
      if (i.state === 'missing' || i.state === 'check') expect(i.fix).toBeTruthy();
    }
  });

  it('says what an empty live server lacks, with a step for each', () => {
    const items = list({ ...nothing, NODE_ENV: 'production' });
    expect(keys(items, 'missing')).toEqual([
      'alerts.owners',
      'alerts.newOrder',
      'email.key',
      'email.from',
      'email.address',
      'square.token',
      'square.location',
      'square.application',
      'square.mode',
      'square.webhookKey',
      'square.webhookUrl',
      'square.sync',
      'safety.sentry',
    ]);
    for (const i of items.filter((x) => x.state === 'missing')) expect(i.fix).toBeTruthy();
  });

  describe('which copy of the shop it is', () => {
    it('calls nothing a fault on a computer with no settings', () => {
      const items = list({ ...nothing, NODE_ENV: 'development' });
      expect(setupEnvironment()).toBe('local');
      expect([...keys(items, 'missing'), ...keys(items, 'check')]).toEqual([]);
      expect(items.find((i) => i.key === 'email.key')?.where).toContain('.env');
    });

    it('asks staging only for what staging needs', () => {
      const items = list({
        ...nothing,
        NODE_ENV: 'production',
        APP_ENV: 'staging',
        OWNER_EMAILS: 'owner@shop.com',
      });
      expect(setupEnvironment()).toBe('staging');
      expect(keys(items, 'missing')).toEqual([
        'email.key',
        'email.from',
        'square.token',
        'square.location',
        'square.application',
      ]);
      expect(items.find((i) => i.key === 'square.mode')?.state).toBe('ok');
    });

    it('warns of live payment keys outside the live shop, also for a provider not in use', () => {
      const staging = list({ APP_ENV: 'staging' });
      expect(keys(staging, 'missing')).toEqual(['square.mode', 'paypal.mode']);
      const local = list({ NODE_ENV: 'development', SQUARE_ENV: 'sandbox' });
      expect(keys(local, 'missing')).toEqual(['paypal.mode']);
    });

    it('wants the API manual off on staging', () => {
      const key = 'safety.docs';
      expect(one(key, { APP_ENV: 'staging', API_DOCS: 'on' }).state).toBe('missing');
      expect(one(key, { APP_ENV: 'staging' }).state).toBe('ok');
      expect(one(key, { API_DOCS: 'on' }).state).toBe('ok');
    });
  });

  describe('alerts', () => {
    it('counts the addresses', () => {
      expect(one('alerts.owners').says).toBe('2 addresses set.');
      expect(one('alerts.staff').says).toBe('1 address set.');
      expect(one('alerts.newOrder').says).toContain('(3)');
      expect(one('alerts.newOrder', { ORDER_ALERT_EMAILS: 'a@shop.com' }).says).toBe(
        'Sent to the 1 address on its list.',
      );
    });

    it('tells off on purpose from nobody named', () => {
      const off = one('alerts.newOrder', { ORDER_ALERT_EMAILS: 'off' });
      expect(off.state).toBe('off');
      expect(off.says).toContain('payment problems go to 3 addresses');
      expect(one('alerts.newOrder', { ORDER_ALERT_EMAILS: 'the boss' }).state).toBe('missing');
      const nobody = { OWNER_EMAILS: undefined, STAFF_EMAILS: undefined };
      expect(one('alerts.newOrder', { ...nobody, ORDER_ALERT_EMAILS: 'off' }).state).toBe(
        'missing',
      );
    });

    it('counts the alert addresses EMAIL_ALLOWLIST holds back', () => {
      const change = { ORDER_ALERT_EMAILS: 'a@else.com,b@else.com,owner@shop.com' };
      const staging = { ...change, APP_ENV: 'staging' };
      const key = 'alerts.allowlist';
      expect(one(key, change).state).toBe('ok');
      const held = one(key, { ...staging, EMAIL_ALLOWLIST: 'tester@shop.com' });
      expect(held.state).toBe('missing');
      expect(held.says).toContain('2 addresses of the 3');
      expect(held.says).toContain('and the owner and staff addresses, get email');
      expect(one(key, { ...staging, EMAIL_ALLOWLIST: '@else.com' }).state).toBe('check');
      // on the live shop it also keeps receipts from shoppers
      const live = one(key, { ...change, EMAIL_ALLOWLIST: '@else.com' });
      expect(live.state).toBe('missing');
      expect(live.says).toContain('and the owner and staff addresses, get email');
    });

    it('notices alert addresses that can never get email', () => {
      const item = one('alerts.allowlist', { ORDER_ALERT_EMAILS: 'a@shop.test' });
      expect(item).toMatchObject({ state: 'missing' });
      expect(item.says).toContain('can never receive email');
    });

    it.each([
      ['alerts.payments', 'PAYMENT_ALERT_INTERVAL_MINUTES', '0', '2'],
      ['alerts.recovery', 'PAYMENT_RECOVERY_INTERVAL_MINUTES', '0', '2'],
      ['alerts.refunds', 'REFUND_CHECK_INTERVAL_MINUTES', '0', '5'],
      ['alerts.timeout', 'PAYMENT_PROVIDER_TIMEOUT_SECONDS', '46', '45'],
    ])('%s follows %s', (key, name, bad, good) => {
      expect(one(key, { [name]: bad }).state).toBe('missing');
      expect(one(key, { [name]: good }).state).toBe('ok');
      expect(one(key).state).toBe('ok');
    });
  });

  it('says when the email limits are the defaults, and when one is not a number', () => {
    const item = one('email.daily', { RESEND_DAILY_LIMIT: undefined });
    expect(item.state).toBe('check');
    expect(item.says).toContain('default of 100 emails a day');
    expect(one('email.daily').says).toBe('500 emails a day.');
    expect(one('email.monthly').says).toContain('No limit');
    expect(one('email.daily', { RESEND_DAILY_LIMIT: 'lots' }).state).toBe('missing');
    expect(one('email.transport', { MAIL_TRANSPORT: 'off' }).state).toBe('missing');
  });

  describe('Square and PayPal', () => {
    const noPaypal = { PAYPAL_CLIENT_ID: undefined, PAYPAL_WEBHOOK_ID: undefined, PAYPAL_ENV: '' };
    const noSquare = Object.fromEntries(
      Object.keys(LIVE)
        .filter((name) => name.startsWith('SQUARE'))
        .map((name) => [name, undefined]),
    );

    it('lists a provider checkout does not use as off, and the one it uses as missing', () => {
      const unused = list(noPaypal).filter((i) => i.group === 'paypal');
      expect(keys(unused, 'missing')).toEqual([]);
      expect(unused.find((i) => i.key === 'paypal.client')?.state).toBe('off');
      const used = list(noPaypal, paypalPays);
      expect(keys(used, 'missing')).toEqual(['paypal.client', 'paypal.mode', 'paypal.webhook']);
      const square = list(noSquare, {
        ...paypalPays,
        squareWebhook: { ageMinutes: null },
      }).filter((i) => i.group === 'square');
      // but the live shop reads its stock from Square whoever takes the payments
      expect(keys(square, 'missing')).toEqual(['square.token', 'square.location']);
      expect(new Set(square.slice(2).map((i) => i.state))).toEqual(new Set(['off']));
      for (const i of square.slice(0, 2)) expect(i.says).not.toContain('Checkout does not use');
    });

    it('asks for the Square token on the live shop also when the database does not answer', () => {
      const facts = { settings: null, squareWebhook: null };
      expect(keys(list(noSquare, facts), 'missing')).toEqual(['square.token', 'square.location']);
      const staging = list({ ...noSquare, APP_ENV: 'staging' }, paypalPays);
      expect(staging.find((i) => i.key === 'square.token')?.state).toBe('off');
    });

    it('says what a missing webhook setting costs, with and without the stock sync', () => {
      const off = { SQUARE_SYNC_INTERVAL_MINUTES: '0' };
      const never = 'until someone runs a sync';
      for (const [key, name] of [
        ['square.webhookKey', 'SQUARE_WEBHOOK_SIGNATURE_KEY'],
        ['square.webhookUrl', 'SQUARE_WEBHOOK_URL'],
      ]) {
        expect(one(key, { [name]: undefined }).says).toContain('until the next sync');
        expect(one(key, { ...off, [name]: undefined }).says).toContain(never);
        expect(one('square.sync', { ...off, [name]: undefined }).says).toContain(never);
      }
      expect(one('square.sync', off).says).toContain("only when Square's message arrives");
      const none = { squareWebhook: { ageMinutes: null } };
      expect(one('square.lastWebhook', {}, none).says).toContain('only through the stock sync');
      expect(one('square.lastWebhook', off, none).says).toContain('only when someone runs a sync');
    });

    it("still asks for Square's webhook and sync when Square only holds the stock", () => {
      const items = list(
        {
          SQUARE_WEBHOOK_SIGNATURE_KEY: undefined,
          SQUARE_SYNC_INTERVAL_MINUTES: '0',
          SQUARE_APPLICATION_ID: undefined,
        },
        paypalPays,
      );
      expect(keys(items, 'missing')).toEqual(['square.webhookKey', 'square.sync']);
    });

    it("looks at the age of Square's last message", () => {
      const key = 'square.lastWebhook';
      expect(one(key)).toMatchObject({ state: 'ok', says: 'The last one came 1 hour ago.' });
      expect(one(key, {}, { squareWebhook: { ageMinutes: null } }).state).toBe('check');
      const old = one(key, {}, { squareWebhook: { ageMinutes: 5 * 1440 } });
      expect(old).toMatchObject({ state: 'check' });
      expect(old.says).toContain('5 days');
    });
  });

  it('asks for the return address only while labels are on, naming what is missing', () => {
    const key = 'couriers.returnAddress';
    expect(one(key).state).toBe('off');
    const on = { SHIPPING_LABELS: 'on', EASYPOST_API_KEY: 'x' };
    const item = one(
      key,
      { ...on, SHIP_FROM_PHONE: '1' },
      { settings: { ...FACTS.settings!, ship_from_city: null } },
    );
    expect(item.says).toBe('No label can be bought. Still missing: the street, the city.');
    expect(one(key, { ...on, SHIP_FROM_PHONE: '1', SHIP_FROM_STREET: '1' }).state).toBe('ok');
    expect(one('couriers.key', { SHIPPING_LABELS: 'on' }).state).toBe('missing');
    expect(one('couriers.key').state).toBe('off');
  });

  it('asks for the rest of eBay once one key is set, and for the notices only with live keys', () => {
    expect(list().filter((i) => i.group === 'ebay' && i.state === 'missing')).toEqual([]);
    expect(keys(list({ EBAY_CLIENT_ID: 'x', EBAY_SYNC_INTERVAL_MINUTES: '0' }), 'missing')).toEqual(
      ['ebay.secret', 'ebay.ruName', 'ebay.tokenKey', 'ebay.mode', 'ebay.sync'],
    );
    const live = { EBAY_CLIENT_ID: 'x', EBAY_ENVIRONMENT: 'production' };
    expect(one('ebay.verification', live).state).toBe('missing');
    expect(one('ebay.deletion', live).state).toBe('missing');
    expect(one('ebay.verification', { ...live, EBAY_VERIFICATION_TOKEN: 'short' }).state).toBe(
      'missing',
    );
    expect(
      one('ebay.verification', { ...live, EBAY_VERIFICATION_TOKEN: 'a'.repeat(40) }).state,
    ).toBe('ok');
  });

  it('says what is true of a local copy with the pretend inbox, and of eBay before it is set up', () => {
    const local = { NODE_ENV: 'development', MAIL_TRANSPORT: 'mailpit', RESEND_API_KEY: undefined };
    expect(one('email.key', local)).toMatchObject({ state: 'off' });
    expect(one('email.key', local).says).toContain('pretend inbox');
    expect(one('ebay.sync').state).toBe('off');
    expect(one('ebay.sync', { EBAY_CLIENT_ID: 'x' }).says).toBe('Runs every 2 minutes.');
  });

  describe('optional features', () => {
    const switches: [string, string][] = [
      ['optional.sales', 'SALE_EVENTS'],
      ['optional.signup', 'EMAIL_SIGNUP'],
      ['optional.pickup', 'LOCAL_PICKUP'],
      ['optional.restock', 'RESTOCK_EMAILS'],
      ['optional.arrivals', 'FOLLOW_ARRIVALS'],
      ['optional.broadcasts', 'EMAIL_BROADCASTS'],
      ['optional.winBack', 'WIN_BACK'],
      ['optional.notes', 'WISHLIST_NOTES'],
      ['optional.faces', 'FACE_POINTS'],
      ['optional.holdPaypal', 'HOLD_PAYPAL_UNITS'],
    ];
    it.each(switches)('%s is off, never a fault, until %s is on', (key, name) => {
      const off = one(key, { SHOP_MAILING_ADDRESS: undefined });
      expect(off.state).toBe('off');
      expect(off.fix).toContain(`${name}=on`);
      expect(off.fix).toContain('flag');
      expect(one(key, { [name]: 'on', LOCAL_PICKUP_INSTRUCTIONS: 'Here' }).state).toBe('ok');
    });

    it('says when one is on but still lacks what it needs', () => {
      expect(one('optional.pickup', { LOCAL_PICKUP: 'on' })).toMatchObject({ state: 'missing' });
      for (const [key, name] of switches.filter(([k]) => /signup|arrivals|broadc|win/.test(k)))
        expect(one(key, { [name]: 'on', SHOP_MAILING_ADDRESS: undefined }).state).toBe('missing');
    });
  });

  it('still answers when the database does not, and guesses nothing', () => {
    const facts = { settings: null, squareWebhook: null };
    const full = list({}, facts);
    expect(keys(full, 'missing')).toEqual([]);
    expect(keys(full, 'check')).toEqual(
      expect.arrayContaining(['square.lastWebhook', 'couriers.postal']),
    );
    const none = one('paypal.client', { PAYPAL_CLIENT_ID: undefined }, facts);
    expect(none.state).toBe('check');
    expect(none.says).toContain('The database did not answer');
  });
});
