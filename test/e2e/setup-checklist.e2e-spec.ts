import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../../src/database/db.service.js';
import { StoreService } from '../../src/modules/store/store.service.js';
import { SquareFreshnessService } from '../../src/modules/square-sync/square-freshness.service.js';
import type { SetupGroup } from '../../src/modules/ops/setup-checklist.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { app, http, owner, staff, shopper } = shop;

const before = { ...process.env };
afterEach(() => {
  process.env = { ...before };
  vi.restoreAllMocks();
});

const setup = () => http.get('/admin/ops/setup').set('Authorization', owner.auth).expect(200);
const items = (body: { groups: SetupGroup[] }) => body.groups.flatMap((g) => g.items);

/** Every setting .env.example names, but those the running test server itself stands on. */
const SETTINGS = [
  ...readFileSync(join(import.meta.dirname, '..', '..', '.env.example'), 'utf8').matchAll(
    /^#? ?([A-Z][A-Z0-9_]+)=/gm,
  ),
]
  .map((m) => m[1])
  .filter((name) => !/^(NODE_ENV|APP_ENV|PORT|SUPABASE_JWT_SECRET|SUPABASE_URL)$/.test(name));

describe('GET /admin/ops/setup', () => {
  it('is for the owner only', async () => {
    await http.get('/admin/ops/setup').expect(401);
    await http.get('/admin/ops/setup').set('Authorization', shopper.auth).expect(403);
    await http.get('/admin/ops/setup').set('Authorization', staff.auth).expect(403);
    const { body } = await setup();
    expect(body).toMatchObject({ success: true, environment: 'local' });
    expect(body.groups.map((g: SetupGroup) => g.key)).toEqual([
      'alerts',
      'email',
      'square',
      'paypal',
      'couriers',
      'ebay',
      'safety',
      'optional',
    ]);
    for (const i of items(body))
      expect(Object.keys(i).sort()).toEqual([
        'fix',
        'group',
        'key',
        'says',
        'state',
        'title',
        'where',
      ]);
  });

  it.each(['local', 'staging', 'live'])(
    'never returns a value, a part of one or an email address (%s)',
    async (environment) => {
      const MARK = 'zqxmarker';
      expect(SETTINGS).toEqual(expect.arrayContaining(['SQUARE_ACCESS_TOKEN', 'EBAY_TOKEN_KEY']));
      for (const name of SETTINGS)
        process.env[name] = /EMAIL/.test(name) ? `${MARK}@${MARK}.com` : `${MARK}-${name}-${MARK}`;
      if (environment !== 'local') process.env.NODE_ENV = 'production';
      if (environment === 'staging') process.env.APP_ENV = 'staging';
      // switches on, so that what hides behind them is listed too
      for (const name of ['LOCAL_PICKUP', 'SHIPPING_LABELS', 'EMAIL_SIGNUP', 'EMAIL_BROADCASTS'])
        process.env[name] = 'on';
      // the owner of this test stays an owner
      process.env.OWNER_EMAILS = `boss@spinhobby.com,${MARK}@${MARK}.com`;
      const res = await setup();
      expect(res.body.environment).toBe(environment);
      expect(items(res.body).find((i) => i.key === 'square.token')?.state).toBe('ok');
      expect(res.text.toLowerCase()).not.toContain(MARK);
      expect(res.text).not.toContain('@');
    },
  );

  it('reads the payment provider and the webhook from the database', async () => {
    const db = app.get(Db);
    process.env.NODE_ENV = 'production';
    delete process.env.PAYPAL_WEBHOOK_ID;
    const states = async () =>
      Object.fromEntries(items((await setup()).body).map((i) => [i.key, i.state]));
    await db.exec("update public.store_settings set payment_provider = 'square'");
    expect(await states()).toMatchObject({
      'paypal.webhook': 'off',
      'square.lastWebhook': 'check',
    });
    await db.exec("update public.store_settings set payment_provider = 'paypal'");
    expect(await states()).toMatchObject({ 'paypal.webhook': 'missing' });
  });

  it('still lists the settings when the database does not answer', async () => {
    vi.spyOn(StoreService.prototype, 'settings').mockRejectedValue(new Error('down'));
    vi.spyOn(SquareFreshnessService.prototype, 'report').mockRejectedValue(new Error('down'));
    process.env.NODE_ENV = 'production';
    const { body } = await setup();
    const webhook = items(body).find((i) => i.key === 'square.lastWebhook');
    expect(webhook).toMatchObject({ state: 'check' });
    expect(webhook?.says).toContain('The database did not answer');
  });

  it('leaves the public health page as it was', async () => {
    const { body } = await http.get('/health');
    expect(JSON.stringify(body)).not.toContain('alerts.owners');
    expect(body.setup).toBeUndefined();
  });
});
