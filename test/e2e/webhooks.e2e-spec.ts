import { createHmac } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { SquareSyncService } from '../../src/modules/square-sync/square-sync.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite } = shop;

describe('webhooks', () => {
  const sign = (raw: string) =>
    createHmac('sha256', 'whsec')
      .update('https://api.spinhobby.com/webhooks/square' + raw)
      .digest('base64');

  it('verifies Square signatures, applies IN_STOCK counts, and ignores duplicates', async () => {
    const event = JSON.stringify({
      event_id: 'evt-1',
      type: 'inventory.count.updated',
      created_at: new Date().toISOString(),
      data: {
        object: {
          inventory_counts: [
            { catalog_object_id: 'BDG1_V', state: 'IN_STOCK', quantity: '7' },
            { catalog_object_id: 'BDG1_V', state: 'SOLD', quantity: '99' },
            { catalog_object_id: 'UNKNOWN_V', state: 'IN_STOCK', quantity: '3' },
          ],
        },
      },
    });
    await http
      .post('/webhooks/square')
      .set('Content-Type', 'application/json')
      .set('x-square-hmacsha256-signature', 'bad')
      .send(event)
      .expect(401);
    await http
      .post('/webhooks/square')
      .set('Content-Type', 'application/json')
      .set('x-square-hmacsha256-signature', sign(event))
      .send(event)
      .expect(200, { success: true });
    await http
      .post('/webhooks/square')
      .set('Content-Type', 'application/json')
      .set('x-square-hmacsha256-signature', sign(event))
      .send(event)
      .expect(200, { success: true, duplicate: true });
    const stock = await pglite.query<any>(
      "select quantity from public.inventory_snapshots where square_variation_id = 'BDG1_V'",
    );
    expect(stock.rows[0].quantity).toBe(7);
    expect((await http.get('/products?q=Can%20Badge')).body.items[0].status).toBe('in');
  });
});

describe('Square stock counts that arrive late or out of order', () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  let n = 0;
  const product = async (stock = 2) => {
    const id = `LATE${++n}`;
    return seedProduct(pglite, { id, name: id, category: 'Figures', priceCents: 3000, stock });
  };
  /** One signed delivery. `at`: the event's time; each count can carry its own (`calculated_at`). */
  const deliver = (at: string, ...counts: Record<string, string>[]) => {
    const raw = JSON.stringify({
      event_id: `evt-late-${++n}`,
      type: 'inventory.count.updated',
      created_at: at,
      data: { object: { inventory_counts: counts.map((c) => ({ state: 'IN_STOCK', ...c })) } },
    });
    const signature = createHmac('sha256', 'whsec')
      .update('https://api.spinhobby.com/webhooks/square' + raw)
      .digest('base64');
    return http
      .post('/webhooks/square')
      .set('Content-Type', 'application/json')
      .set('x-square-hmacsha256-signature', signature)
      .send(raw)
      .expect(200, { success: true });
  };
  const held = async (id: string) =>
    (
      await pglite.query<{ quantity: number; synced_at: string; square_updated_at: string }>(
        'select quantity, synced_at, square_updated_at from public.inventory_snapshots where square_variation_id = $1',
        [id],
      )
    ).rows[0];
  const alerted = () => vi.spyOn(shop.app.get(OrderAlertsService), 'notifyOversold');

  it('a count older than the one in force changes nothing and raises no alert', async () => {
    const id = await product();
    await deliver(ago(5), { catalog_object_id: id, quantity: '1', calculated_at: ago(6) });
    await deliver(ago(3), { catalog_object_id: id, quantity: '0', calculated_at: ago(4) });
    const before = await held(id);
    expect(before.quantity).toBe(0);
    const alert = alerted();
    // the event is newer, the count it carries is not
    await deliver(ago(1), { catalog_object_id: id, quantity: '-1', calculated_at: ago(6) });
    // no time of its own: its event's
    await deliver(ago(5), { catalog_object_id: id, quantity: '-1' });
    expect(await held(id)).toEqual(before);
    expect(alert).not.toHaveBeenCalled();
    // a count that is not ours to judge still reaches the check, as before
    await deliver(ago(1), { catalog_object_id: 'NOT_LISTED_V', quantity: '-1' });
    expect(alert).toHaveBeenCalledWith('NOT_LISTED_V', -1);
    alert.mockRestore();
  });

  it("only counts at the shop's own location are applied, one without a location too", async () => {
    const id = await product();
    const before = await held(id);
    const alert = alerted();
    await deliver(ago(3), { catalog_object_id: id, quantity: '-4', location_id: 'BOOTH' });
    expect(await held(id)).toEqual(before);
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
    await deliver(
      ago(2),
      { catalog_object_id: id, quantity: '6', location_id: 'LOC1' },
      { catalog_object_id: id, quantity: '9', location_id: 'BOOTH' },
    );
    expect((await held(id)).quantity).toBe(6);
    await deliver(ago(1), { catalog_object_id: id, quantity: '5' });
    expect((await held(id)).quantity).toBe(5);
  });

  it('after a sync, a count older than what Square told the sync is left out, and a newer one is applied', async () => {
    const id = await product();
    const item = id.replace('_V', '');
    const at = ago(10);
    const square = mockFetch({
      '/v2/catalog/search': () => ({ objects: [] }),
      '/v2/catalog/batch-retrieve': () => ({
        objects: [
          {
            id: item,
            type: 'ITEM',
            item_data: {
              name: item,
              variations: [
                {
                  id,
                  type: 'ITEM_VARIATION',
                  item_variation_data: { price_money: { amount: 3000 } },
                },
              ],
            },
          },
        ],
      }),
      '/v2/inventory/counts/batch-retrieve': () => ({
        counts: [{ catalog_object_id: id, quantity: '4', calculated_at: at }],
      }),
    });
    try {
      const sync = shop.app.get(SquareSyncService);
      await sync.syncItems([item]);
      await deliver(ago(11), { catalog_object_id: id, quantity: '9' });
      expect((await held(id)).quantity).toBe(4);
      await deliver(ago(9), { catalog_object_id: id, quantity: '3' });
      expect((await held(id)).quantity).toBe(3);
      // the sync itself always has the last word, and never moves the time back
      await sync.syncItems([item]);
      const after = await held(id);
      expect(after.quantity).toBe(4);
      expect(Date.parse(after.square_updated_at)).toBeGreaterThan(Date.parse(at));
    } finally {
      square.restore();
    }
  });
});
