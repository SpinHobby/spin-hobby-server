import { createHmac } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { startShop } from '../support/shop.js';

/* Is Square keeping the website's stock fresh? GET /health and the admin's Square readiness list say. */
const shop = await startShop();
afterAll(shop.close);
const { http, staff } = shop;
const unique = () => Math.random().toString(36).slice(2);

describe('Square stock freshness on GET /health', () => {
  const sign = (raw: string) =>
    createHmac('sha256', 'whsec')
      .update('https://api.spinhobby.com/webhooks/square' + raw)
      .digest('base64');
  const health = async () => {
    const saved = {
      DATABASE_URL: process.env.DATABASE_URL,
      SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    };
    process.env.DATABASE_URL = 'postgresql://unused-in-tests';
    process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
    const supabase = mockFetch({
      '/auth/v1/settings': () => ({ external: { email: true } }),
      '/storage/v1/bucket/product-images': () => ({}),
    });
    try {
      return (await http.get('/health')).body;
    } finally {
      supabase.restore();
      for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  };

  it('reports the scheduled sync interval and the last Square webhook, keeping every existing field', async () => {
    process.env.SQUARE_SYNC_INTERVAL_MINUTES = '5';
    try {
      const before = await health();
      expect(before).toMatchObject({
        success: true,
        status: 'ok',
        checks: {
          config: { ok: true },
          database: { ok: true },
          schema: { ok: true },
          migrations: {},
          auth: { ok: true },
          storage: { ok: true },
          squareStock: {
            ok: true,
            syncIntervalMinutes: 5,
            lastWebhookAt: null,
            lastWebhookAgeMinutes: null,
          },
        },
        integrations: { square: 'configured', email: 'configured' },
        environment: expect.any(String),
        time: expect.any(String),
      });
      expect(before).toHaveProperty('version');

      const event = JSON.stringify({
        event_id: `evt-${unique()}`,
        type: 'inventory.count.updated',
        created_at: new Date().toISOString(),
        data: { object: { inventory_counts: [] } },
      });
      await http
        .post('/webhooks/square')
        .set('Content-Type', 'application/json')
        .set('x-square-hmacsha256-signature', 'forged')
        .send(event)
        .expect(401);
      expect((await health()).checks.squareStock.lastWebhookAt).toBeNull(); // a forged delivery doesn't count
      await http
        .post('/webhooks/square')
        .set('Content-Type', 'application/json')
        .set('x-square-hmacsha256-signature', sign(event))
        .send(event)
        .expect(200);
      const after = (await health()).checks.squareStock;
      expect(after).toMatchObject({ ok: true, syncIntervalMinutes: 5, lastWebhookAgeMinutes: 0 });
      expect(Date.now() - new Date(after.lastWebhookAt).getTime()).toBeLessThan(60_000);

      // the admin's Square readiness list shows the same
      const readiness = (
        await http.get('/admin/square/readiness').set('Authorization', staff.auth).expect(200)
      ).body.readiness;
      expect(readiness).toMatchObject({
        syncIntervalMinutes: 5,
        lastWebhookAt: after.lastWebhookAt,
        lastWebhookAgeMinutes: 0,
      });
    } finally {
      delete process.env.SQUARE_SYNC_INTERVAL_MINUTES;
    }
  });
});
