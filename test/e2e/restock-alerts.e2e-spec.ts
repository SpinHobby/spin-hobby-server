import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, shopper, staff } = shop;

/** Presses "Notify me", signed in as `who` or as a guest (null). */
const notifyMe = async (
  variationId: string,
  who: { auth: string } | null = shopper,
  email = 'fan@example.com',
) => {
  const req = http.post('/alerts');
  if (who) req.set('Authorization', who.auth);
  await req.send({ email, variationId }).expect(200);
};
const mine = async (who = shopper) =>
  (await http.get('/alerts/mine').set('Authorization', who.auth).expect(200)).body.alerts;
const productIds = async (who = shopper) => (await mine(who)).map((a: any) => a.product.id);
const cancel = (id: string, who = shopper) =>
  http.delete(`/alerts/${id}`).set('Authorization', who.auth);

beforeEach(async () => {
  await pglite.query('delete from public.stock_alerts');
});

describe("a shopper's restock alerts", () => {
  it('lists the waiting ones, newest first, with the product as the catalog has it', async () => {
    expect(await mine()).toEqual([]);
    await notifyMe('BDG1_V');
    await notifyMe('OLD1_V');
    await pglite.query(
      "update public.stock_alerts set created_at = now() - interval '1 hour' where square_variation_id = 'BDG1_V'",
    );
    const alerts = await mine();
    expect(alerts.map((a: any) => a.product.id)).toEqual(['OLD1', 'BDG1']);
    const catalog = (await http.get('/products?limit=60').expect(200)).body.items;
    expect(alerts[1]).toEqual({
      id: expect.any(String),
      product: catalog.find((p: any) => p.id === 'BDG1'),
    });
  });

  it('includes an alert on a variation other than the one the shop shows', async () => {
    await pglite.query(
      `insert into public.catalog_variations (square_variation_id, square_item_id, name, price_cents)
       values ('BDG1_LARGE', 'BDG1', 'Large', 2400)`,
    );
    await notifyMe('BDG1_LARGE');
    expect(await productIds()).toEqual(['BDG1']);
  });

  it('leaves out sent alerts, ones set while signed out, and hidden products', async () => {
    await notifyMe('PRZ1_V');
    await pglite.query('update public.stock_alerts set notified_at = now()');
    await notifyMe('BDG1_V', null); // the account's own email, but nobody was signed in
    await notifyMe('HID1_V');
    expect(await mine()).toEqual([]);
  });

  it('cancels one, once', async () => {
    await notifyMe('BDG1_V');
    await notifyMe('OLD1_V');
    const alert = (await mine()).find((a: any) => a.product.id === 'BDG1');
    await cancel(alert.id).expect(200, { success: true });
    expect(await productIds()).toEqual(['OLD1']);
    await cancel(alert.id).expect(404, { success: false, error: 'Alert not found.' });
  });

  it("answers 404 for someone else's alert, an unknown one and an id that is no id", async () => {
    await notifyMe('BDG1_V', staff, 'helper@spinhobby.com');
    const [theirs] = await mine(staff);
    for (const id of [theirs.id, randomUUID(), 'not-an-id'])
      await cancel(id).expect(404, { success: false, error: 'Alert not found.' });
    expect(await productIds(staff)).toEqual(['BDG1']);
  });

  it('stays with the account that set it when someone else types the same email', async () => {
    await notifyMe('BDG1_V');
    await notifyMe('BDG1_V', staff);
    expect(await productIds(staff)).toEqual([]);
    expect(await productIds()).toEqual(['BDG1']);
  });

  it('joins the account when a shopper who asked as a guest asks again signed in', async () => {
    await notifyMe('BDG1_V', null);
    await notifyMe('BDG1_V');
    expect(await productIds()).toEqual(['BDG1']);
  });

  it('is only for signed-in customers', async () => {
    await http.get('/alerts/mine').expect(401);
    await http.delete(`/alerts/${randomUUID()}`).expect(401);
  });
});
