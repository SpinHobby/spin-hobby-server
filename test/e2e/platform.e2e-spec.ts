import { afterAll, describe, expect, it, vi } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { ORIGIN, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http } = shop;

describe('platform', () => {
  it('reports liveness and detailed health', async () => {
    await http.get('/health/live').expect(200);
    process.env.DATABASE_URL = 'postgresql://unused-in-tests'; // the test DB driver is injected
    process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
    const supabase = mockFetch({
      '/auth/v1/settings': () => ({ external: { email: true } }),
      '/storage/v1/bucket/product-images': () => new Response('{}', { status: 404 }),
    });
    try {
      const res = await http.get('/health').expect(200);
      expect(res.body).toMatchObject({
        success: true,
        status: 'ok',
        checks: {
          config: { ok: true, missing: [] },
          database: { ok: true },
          schema: { ok: true, missingTables: [] },
          auth: { ok: true, password: true },
          storage: { ok: false, error: 'bucket_missing' }, // storage problems are reported but don't fail readiness
        },
        integrations: {
          paypal: 'configured',
          square: 'configured',
          email: 'configured',
          cashierAi: 'not_configured',
        },
      });
      delete process.env.SUPABASE_PUBLISHABLE_KEY;
      const degraded = await http.get('/health').expect(503);
      expect(degraded.body.checks.config.missing).toEqual(['SUPABASE_PUBLISHABLE_KEY']);
      expect(degraded.body.checks.auth).toMatchObject({ ok: false, error: 'not_configured' });
    } finally {
      supabase.restore();
      process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
    }
  });

  it('keeps the shape of /health and /health/live, which Render and the release notes read', async () => {
    const supabase = mockFetch({
      '/auth/v1/settings': () => ({ external: { email: true } }),
      '/storage/v1/bucket/product-images': () => ({}),
    });
    try {
      const live = (await http.get('/health/live').expect(200)).body;
      expect(live).toEqual({ success: true, status: 'live', time: live.time });
      const { body } = await http.get('/health').expect(200);
      expect(Object.keys(body)).toEqual([
        'success',
        'status',
        'checks',
        'integrations',
        'environment',
        'version',
        'time',
        'shopTime',
      ]);
      expect(Object.keys(body.checks)).toEqual([
        'config',
        'database',
        'schema',
        'migrations',
        'auth',
        'storage',
        'squareStock',
        'payments',
        'discountCodes',
      ]);
    } finally {
      supabase.restore();
    }
  });

  it('/health/shop answers 503 in plain words while a payment is unanswered, and 200 otherwise', async () => {
    const supabase = mockFetch({
      '/auth/v1/settings': () => ({ external: { email: true } }),
      '/storage/v1/bucket/product-images': () => ({}),
    });
    const clock = vi.spyOn(Date, 'now');
    let later = 0;
    clock.mockImplementation(() => new Date().getTime() + later);
    /** The next answer is a new check: past the 30 seconds an answer is reused. */
    const nextCheck = () => (later += 31_000);
    try {
      // closed for maintenance is a choice, not a fault
      await http
        .put('/admin/settings')
        .set('Authorization', shop.owner.auth)
        .send({ maintenance_mode: true })
        .expect(200);
      const fine = await http.get('/health/shop').expect(200);
      expect(fine.body).toMatchObject({ success: true, status: 'ok', problems: [] });
      expect(fine.headers['cache-control']).toBe('no-store');
      const head = await http.head('/health/shop').expect(200);
      expect(head.text ?? '').toBe('');
      await http
        .put('/admin/settings')
        .set('Authorization', shop.owner.auth)
        .send({ maintenance_mode: false })
        .expect(200);

      const order = await shop.pglite.query<{ id: number }>(
        `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
                                    billing_address, shipping_address, provider_metadata)
         values ('pending', 'square', 98765, 0, 98765, 'standard', 'fan@example.com', '{}', '{}',
                 jsonb_build_object('capture_started_at', now() - interval '40 minutes')) returning id`,
      );
      await http.get('/health/shop').expect(200); // the answer from a moment ago
      nextCheck();
      const stuck = await http.get('/health/shop').expect(503);
      expect(stuck.body).toMatchObject({ success: false, status: 'attention' });
      expect(stuck.body.problems).toEqual([
        { check: 'payments', says: expect.stringContaining('A payment needs a person') },
      ]);
      expect(stuck.text).not.toMatch(/fan@|example\.com|98765|987\.65/);
      expect(stuck.text).not.toContain(`"${order.rows[0].id}"`);
      await http.head('/health/shop').expect(503);
      await http.get('/health').expect(200); // unchanged: the API itself works

      await shop.pglite.query(
        "update public.orders set provider_payment_id = 'pay-1', status = 'paid', paid_at = now() where id = $1",
        [order.rows[0].id],
      );
      nextCheck();
      await http.get('/health/shop').expect(200);
    } finally {
      clock.mockRestore();
      supabase.restore();
    }
  });

  it('returns JSON 404s in the storefront error shape', async () => {
    const res = await http.get('/nope').expect(404);
    expect(res.body).toEqual({ success: false, error: 'Route not found.' });
  });

  it('refuses unknown browser origins and allows configured ones', async () => {
    await http.get('/products').set('Origin', 'https://evil.example').expect(403);
    await http.get('/products').set('Origin', 'http://localhost:61234').expect(200); // any localhost port outside production
    const ok = await http.get('/products').set('Origin', ORIGIN).expect(200);
    expect(ok.headers['access-control-allow-origin']).toBe(ORIGIN);
    const preflight = await http
      .options('/cart/quote')
      .set('Origin', 'https://spinhobby.com')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(preflight.status).toBeLessThan(300);
    expect(preflight.headers['access-control-allow-origin']).toBe('https://spinhobby.com');
  });
});
