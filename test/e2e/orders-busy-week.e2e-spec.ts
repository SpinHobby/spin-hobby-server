import { afterAll, describe, expect, it, vi } from 'vitest';
import { Db } from '../../src/database/db.service.js';
import { AdminDashboardService } from '../../src/modules/admin/dashboard/admin-dashboard.service.js';
import { EXPORT_BATCH } from '../../src/modules/admin/orders/orders-export.service.js';
import { startShop } from '../support/shop.js';

/*
 * The admin's orders in a busy week: a list that pages past 100 with its tabs and search, a count of newly paid orders for the Orders
 * tab's badge, packing slips printed in a batch, the owner's CSV export, and "today" counted in Calgary.
 */
const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, staff, shopper } = shop;

const as = (who: { auth: string }) => ({ Authorization: who.auth });

/**
 * Inserts `count` orders straight into the database (the checkout is tested elsewhere): `email` gets the row number in place of #,
 * `status`, `delivery` and `paidAt` (an SQL expression of `n`) as given.
 */
async function insertOrders(
  count: number,
  {
    email = 'bulk-#@example.com',
    status = "case when n % 3 = 0 then 'shipped' else 'paid' end",
    delivery = "case when n % 10 = 0 then 'pickup' else 'ship' end",
    paidAt = 'now()',
    createdAt = "now() - n * interval '1 minute'",
  } = {},
) {
  await pglite.query(
    `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
       billing_address, shipping_address, delivery_method, paid_at, created_at)
     select (${status})::public.order_status, 'square', 1000, 0, 1000, 'standard', replace($1::text, '#', n::text),
       '{}', jsonb_build_object('firstName', 'Bulk', 'lastName', 'Buyer ' || n, 'city', 'Calgary', 'province', 'AB', 'country', 'CA'),
       ${delivery}, ${paidAt}, ${createdAt}
     from generate_series(1, ${count}) as n`,
    [email],
  );
}

/** One order with its items; returns its number. */
async function insertOrder(o: {
  email: string;
  status?: string;
  paidAt?: string | null;
  createdAt?: string;
  shipping?: Record<string, unknown>;
  items?: [string, number][];
  totalCents?: number;
}) {
  const row = await pglite.query<{ id: number }>(
    `insert into public.orders (status, provider, subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents, shipping_method,
       billing_email, billing_address, shipping_address, paid_at, created_at, carrier, tracking_number)
     values ($1::public.order_status, 'paypal', 2000, 250, 1500, 113, $2, 'standard', $3, '{}', $4, $5, coalesce($6::timestamptz, now()),
       'Canada Post', 'TRACK-1') returning id`,
    [
      o.status ?? 'paid',
      o.totalCents ?? 3363,
      o.email,
      JSON.stringify(o.shipping ?? {}),
      o.paidAt === undefined ? new Date().toISOString() : o.paidAt,
      o.createdAt ?? null,
    ],
  );
  const id = row.rows[0].id;
  for (const [name, quantity] of o.items ?? [['Miku Prize Figure', 1]])
    await pglite.query(
      `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
       values ($1, 'PRZ1', 'PRZ1_V', $2, 1000, $3)`,
      [id, name, quantity],
    );
  return id;
}

const list = async (query: string, who = staff) =>
  (await http.get(`/admin/orders?${query}`).set(as(who)).expect(200)).body;

describe('the orders list in a busy week', () => {
  it('pages past 100 orders, newest first, with the tab and search kept', async () => {
    await insertOrders(130);
    const first = await list('q=bulk-&limit=100');
    expect(first.total).toBe(130);
    expect(first.items).toHaveLength(100);
    // newest first: bulk-1 was placed a minute ago, bulk-130 two hours ago
    expect(first.items[0].billing_email).toBe('bulk-1@example.com');
    const second = await list('q=bulk-&limit=100&offset=100');
    expect(second.items).toHaveLength(30);
    expect(second.items.at(-1).billing_email).toBe('bulk-130@example.com');
    const seen = new Set([...first.items, ...second.items].map((o: { id: number }) => o.id));
    expect(seen.size).toBe(130);

    // the "To ship" tab: paid, not pickup (n % 3 != 0 and n % 10 != 0): 130 - 43 shipped - 9 paid pickups = 78
    const toShip = await list('q=bulk-&view=to-ship&limit=50&offset=50');
    expect(toShip.total).toBe(78);
    expect(toShip.items).toHaveLength(28);
    expect(
      toShip.items.every(
        (o: { status: string; delivery_method: string }) =>
          o.status === 'paid' && o.delivery_method === 'ship',
      ),
    ).toBe(true);
    // every tab's count among the orders the search matches, whatever page is shown
    expect(toShip.counts).toMatchObject({
      all: 130,
      'to-ship': 78,
      'to-pick-up': 9,
      shipped: 43,
      preorder: 0,
      refunded: 0,
    });
    expect(Date.parse(toShip.asOf)).not.toBeNaN();

    // the search also finds a name, an order number and an email, case aside
    expect(
      (await list('q=BUYER 12')).items.map((o: { billing_email: string }) => o.billing_email),
    ).toEqual(
      expect.arrayContaining([
        'bulk-12@example.com',
        'bulk-120@example.com',
        'bulk-121@example.com',
      ]),
    );
    const one = first.items[5];
    expect((await list(`q=%23${one.id}`)).items.map((o: { id: number }) => o.id)).toContain(one.id);
    expect((await list('q=bulk-7@example')).items).toHaveLength(1);
  });

  it('refuses an unknown tab and keeps the page size at 100 at most', async () => {
    await http.get('/admin/orders?view=everything').set(as(staff)).expect(400);
    expect((await list('q=bulk-&limit=500')).items).toHaveLength(100);
    // the old status filter still works alongside
    expect((await list('q=bulk-&status=shipped&limit=1')).total).toBe(43);
    await http.get('/admin/orders').set(as(shopper)).expect(403);
  });
});

describe('the new-orders badge', () => {
  it('counts the orders paid since the moment the server last gave', async () => {
    // the bulk orders above were all paid a moment ago: move them an hour back, so the badge's grace period starts empty
    await pglite.query(
      "update public.orders set paid_at = paid_at - interval '1 hour' where paid_at > now() - interval '1 minute'",
    );
    await http.get('/admin/orders/new-paid').expect(401);
    await http.get('/admin/orders/new-paid').set(as(shopper)).expect(403);
    const start = (await http.get('/admin/orders/new-paid').set(as(staff)).expect(200)).body;
    expect(start.count).toBe(0); // no moment given: the clock starts now
    expect(Date.parse(start.asOf)).not.toBeNaN();

    // an order placed earlier but paid now counts; an unpaid checkout does not
    const paid = await insertOrder({ email: 'new-1@example.com', paidAt: null, status: 'pending' });
    await insertOrder({ email: 'new-2@example.com', paidAt: null, status: 'pending' });
    await pglite.query(
      "update public.orders set status = 'paid', paid_at = now() + interval '1 second' where id = $1",
      [paid],
    );
    const later = (
      await http
        .get(`/admin/orders/new-paid?since=${encodeURIComponent(start.asOf)}`)
        .set(as(staff))
        .expect(200)
    ).body;
    expect(later.count).toBe(1);
    await http.get('/admin/orders/new-paid?since=yesterday-ish').set(as(staff)).expect(400);
    await http
      .get(`/admin/orders/new-paid?since=${encodeURIComponent(start.asOf)}&seen=x`)
      .set(as(staff))
      .expect(400);
  });

  it('counts a payment that committed just after a read, but not one that read already showed', async () => {
    const read = (await http.get('/admin/orders?view=all').set(as(staff)).expect(200)).body;
    // shown by the read: paid a few seconds before it, so it is in recentPaid
    const shown = await insertOrder({
      email: 'shown@example.com',
      paidAt: null,
      status: 'pending',
    });
    await pglite.query(
      "update public.orders set status = 'paid', paid_at = $2::timestamptz - interval '5 seconds' where id = $1",
      [shown, read.asOf],
    );
    const seenNow = (await http.get('/admin/orders?view=all').set(as(staff)).expect(200)).body;
    expect(seenNow.recentPaid).toContain(shown);
    // its payment began before that read but committed after it: paid_at is earlier than asOf, and the read never saw it
    const late = await insertOrder({
      email: 'late-commit@example.com',
      paidAt: null,
      status: 'pending',
    });
    await pglite.query(
      "update public.orders set status = 'paid', paid_at = $2::timestamptz - interval '2 seconds' where id = $1",
      [late, seenNow.asOf],
    );
    const badge = (
      await http
        .get(
          `/admin/orders/new-paid?since=${encodeURIComponent(seenNow.asOf)}&seen=${seenNow.recentPaid.join(',')}`,
        )
        .set(as(staff))
        .expect(200)
    ).body;
    expect(badge.count).toBe(1);
    // nothing seen yet is fine too
    const none = await http
      .get(`/admin/orders/new-paid?since=${encodeURIComponent(seenNow.asOf)}&seen=`)
      .set(as(staff))
      .expect(200);
    expect(none.body.count).toBeGreaterThan(badge.count);
    expect(badge.recentPaid).toEqual(expect.arrayContaining([shown, late]));
  });
});

describe('packing slips in a batch', () => {
  it('prints several orders as one page, one slip per sheet, oldest paid first, with country, phone and date', async () => {
    const us = await insertOrder({
      email: 'slip-us@example.com',
      paidAt: '2026-12-16T18:00:00Z',
      createdAt: '2026-12-16T17:55:00Z',
      shipping: {
        firstName: 'Mina',
        lastName: 'Park',
        address1: '1 Main St',
        city: 'Seattle',
        province: 'WA',
        postalCode: '98101',
        country: 'US',
        phone: '206-555-0100',
      },
      items: [['Rem 1/7 Scale Figure', 1]],
    });
    const ca = await insertOrder({
      email: 'slip-ca@example.com',
      paidAt: '2026-12-15T18:00:00Z',
      createdAt: '2026-12-15T17:55:00Z',
      shipping: {
        firstName: 'Aki',
        lastName: '<b>Tanaka</b>',
        address1: '10 Jasper Ave',
        city: 'Edmonton',
        province: 'AB',
        postalCode: 'T5J 0N3',
        country: 'CA',
        phone: '780-555-0199',
      },
      items: [
        ['Chibi Figure', 2],
        ['Can Badge Set', 1],
      ],
    });
    const html: string = (
      await http.get(`/admin/orders/packing-slips?ids=${us},${ca}`).set(as(staff)).expect(200)
    ).body.html;
    expect(html.match(/<section class="slip">/g)).toHaveLength(2);
    expect(html).toContain('.slip{break-after:page}');
    // on screen each slip after the first is set apart by a gap and a dashed rule; printed, each has its own sheet
    expect(html).toContain(
      '@media screen{.slip+.slip{margin-top:40px;padding-top:32px;border-top:2px dashed #999}}',
    );
    // packed in the order they were paid: the Canadian order (paid on the 15th) first
    expect(html.indexOf(`Packing slip #${ca}`)).toBeLessThan(html.indexOf(`Packing slip #${us}`));
    expect(html).toContain('United States');
    expect(html).toContain('206-555-0100');
    expect(html).toContain('Canada');
    expect(html).toContain('780-555-0199');
    expect(html).toContain('Ordered Dec 16, 2026');
    expect(html).toContain('Ordered Dec 15, 2026');
    expect(html).toContain('Shipping: Standard');
    expect(html).toContain('&lt;b&gt;Tanaka&lt;/b&gt;'); // escaped
    expect(html).not.toContain('$'); // never a price

    // the single slip has the same details
    const single: string = (
      await http.get(`/admin/orders/${us}/packing-slip`).set(as(staff)).expect(200)
    ).body.html;
    expect(single).toContain('United States');
    expect(single.match(/<section class="slip">/g)).toHaveLength(1);
  });

  it('refuses a missing order, a bad list and shoppers', async () => {
    await http.get('/admin/orders/packing-slips?ids=999999').set(as(staff)).expect(404);
    await http.get('/admin/orders/packing-slips?ids=1,abc').set(as(staff)).expect(400);
    await http.get('/admin/orders/packing-slips').set(as(staff)).expect(400);
    const tooMany = Array.from({ length: 101 }, (_, i) => i + 1).join(',');
    await http.get(`/admin/orders/packing-slips?ids=${tooMany}`).set(as(staff)).expect(400);
    await http.get('/admin/orders/packing-slips?ids=1').set(as(shopper)).expect(403);
  });
});

describe('the orders export', () => {
  const csvOf = async (from: string, to: string) => {
    const res = await http
      .get(`/admin/orders/export.csv?from=${from}&to=${to}`)
      .set(as(owner))
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
      })
      .expect(200);
    return { res, text: res.body as string };
  };

  it('is for the owner only and checks the period', async () => {
    const url = '/admin/orders/export.csv?from=2025-02-10&to=2025-02-10';
    await http.get(url).expect(401);
    await http.get(url).set(as(shopper)).expect(403);
    await http.get(url).set(as(staff)).expect(403);
    await http.get('/admin/orders/export.csv?from=2025-02-10').set(as(owner)).expect(400);
    await http
      .get('/admin/orders/export.csv?from=2025-02-10&to=2025-02-01')
      .set(as(owner))
      .expect(400);
    await http
      .get('/admin/orders/export.csv?from=2023-01-01&to=2025-02-01')
      .set(as(owner))
      .expect(400);
  });

  it('refuses a day that is not on the calendar, before any file starts', async () => {
    for (const [from, to] of [
      ['2026-02-30', '2026-12-18'],
      ['2026-02-31', '2026-03-01'],
      ['2026-12-01', '2026-13-01'],
    ]) {
      const res = await http
        .get(`/admin/orders/export.csv?from=${from}&to=${to}`)
        .set(as(owner))
        .expect(400);
      expect(res.headers['content-type']).toMatch(/json/);
      expect(res.body.error).toMatch(/must be a date like/);
    }
  });

  it('answers with an error, not a file with only the header, when the first read fails', async () => {
    const db = shop.app.get(Db);
    const real = db.many.bind(db);
    const many = vi
      .spyOn(db, 'many')
      .mockImplementation(async (...args: Parameters<Db['many']>) => {
        if (String(args[0]).includes('string_agg')) throw new Error('connection lost');
        return real(...args);
      });
    try {
      const res = await http
        .get('/admin/orders/export.csv?from=2025-02-10&to=2025-02-10')
        .set(as(owner))
        .expect(500);
      expect(res.headers['content-type']).toMatch(/json/);
    } finally {
      many.mockRestore();
    }
  });

  it('lists the orders paid on Calgary days, with every column, in batches', async () => {
    // more than one batch paid on Feb 10, 2025 (Calgary), plus orders either side of its midnights
    await insertOrders(EXPORT_BATCH + 20, {
      email: 'feb-#@example.com',
      status: "'shipped'",
      delivery: "'ship'",
      paidAt: "'2025-02-10T18:00:00Z'::timestamptz",
      createdAt: "'2025-02-10T17:55:00Z'::timestamptz",
    });
    const lateEvening = await insertOrder({
      email: 'late@example.com',
      status: 'shipped',
      paidAt: '2025-02-11T06:59:00Z', // 11:59 pm on Feb 10 in Calgary (already Feb 11 in UTC)
      shipping: {
        firstName: '=HYPERLINK("http://x")',
        lastName: 'Lee, Jr.',
        city: 'Austin',
        province: 'TX',
        country: 'US',
      },
      items: [
        ['Rem 1/7 Scale Figure', 1],
        ['Can Badge Set', 2],
      ],
    });
    const nextDay = await insertOrder({
      email: 'next@example.com',
      paidAt: '2025-02-11T07:00:00Z',
    });
    const dayBefore = await insertOrder({
      email: 'before@example.com',
      paidAt: '2025-02-10T06:59:00Z',
    });
    const unpaid = await insertOrder({
      email: 'unpaid@example.com',
      status: 'cancelled',
      paidAt: null,
      createdAt: '2025-02-10T18:00:00Z',
    });

    // a payment the shop learned of two days later still counts on the day it was taken, and says when it was recorded
    await pglite.query(
      `update public.orders set provider_metadata = '{"payment_recorded_at": "2025-02-12T18:00:00Z"}' where id = $1`,
      [lateEvening],
    );

    const { res, text } = await csvOf('2025-02-10', '2025-02-10');
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toContain(
      'attachment; filename="spin-hobby-orders-2025-02-10-to-2025-02-10.csv"',
    );
    expect(res.headers['cache-control']).toBe('private, no-store');
    const rows = text
      .replace(/^\ufeff/, '')
      .trimEnd()
      .split('\r\n');
    expect(rows[0]).toBe(
      'Order,Paid (Calgary time),Status,Buyer,Destination,Items,Subtotal,Discount,Shipping,Tax,Total,Refunded,Currency,Payment provider,Payment ID,Carrier,Tracking,Recorded (Calgary time)',
    );
    expect(rows).toHaveLength(1 + EXPORT_BATCH + 20 + 1);
    const ids = rows.slice(1).map((r) => Number(r.split(',')[0]));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(lateEvening);
    for (const left of [nextDay, dayBefore, unpaid]) expect(ids).not.toContain(left);

    const late = rows.find((r) => r.startsWith(`${lateEvening},`))!;
    expect(late).toBe(
      `${lateEvening},2025-02-10 23:59,Shipped,"'=HYPERLINK(""http://x"") Lee, Jr.","Austin, TX, US",1 × Rem 1/7 Scale Figure; 2 × Can Badge Set,` +
        '20.00,2.50,15.00,1.13,33.63,0.00,CAD,PayPal,,Canada Post,TRACK-1,2025-02-12 11:00',
    );
    // the next day's export has the order paid at midnight
    expect((await csvOf('2025-02-11', '2025-02-11')).text).toContain(
      `\r\n${nextDay},2025-02-11 00:00,`,
    );
  });

  it('breaks the download, rather than ending it short, when a later batch fails', async () => {
    // Feb 10, 2025 has more than one batch (the test above); the second read fails
    const db = shop.app.get(Db);
    const real = db.many.bind(db);
    let reads = 0;
    const many = vi
      .spyOn(db, 'many')
      .mockImplementation(async (...args: Parameters<Db['many']>) => {
        if (String(args[0]).includes('string_agg') && ++reads === 2)
          throw new Error('statement timeout');
        return real(...args);
      });
    try {
      await expect(csvOf('2025-02-10', '2025-02-10')).rejects.toThrow();
      expect(reads).toBe(2);
    } finally {
      many.mockRestore();
    }
  });
});

describe('the dashboard counts today in Calgary', () => {
  it('puts an order placed late in the evening in Calgary on that day, not the next', async () => {
    const dashboard = shop.app.get(AdminDashboardService);
    const orderAt = (createdAt: string, totalCents: number) =>
      insertOrder({ email: 'dash@example.com', status: 'shipped', createdAt, totalCents });
    await orderAt('2025-01-16T03:00:00Z', 1000); // 8 pm Jan 15 in Calgary, already Jan 16 in UTC
    await orderAt('2025-01-16T06:59:00Z', 2000); // 11:59 pm Jan 15 in Calgary
    await orderAt('2025-01-16T07:00:00Z', 4000); // midnight: Jan 16 in Calgary

    // "today" has no end, so compare two moments: the last minute of Jan 15 and the first of Jan 16 (Calgary)
    const lateOn15th = await dashboard.summary(new Date('2025-01-16T06:59:30Z'));
    const earlyOn16th = await dashboard.summary(new Date('2025-01-16T07:00:30Z'));
    expect(lateOn15th.ordersToday - earlyOn16th.ordersToday).toBe(2);
    expect(lateOn15th.salesTodayCents - earlyOn16th.salesTodayCents).toBe(3000);
  });

  it('keeps every order still to ship on the dashboard, however many came after it', async () => {
    // placed before the 600-odd orders above: the dashboard used to read only the newest 100 orders and lost it
    await insertOrder({
      email: 'old-to-ship@example.com',
      status: 'paid',
      createdAt: '2024-11-01T18:00:00Z',
    });
    const body = (await http.get('/admin/dashboard').set(as(staff)).expect(200)).body;
    expect(body.oldestToShipDays).toBeGreaterThan(300);
    expect(body.toShip).toBeGreaterThan(78); // the 78 bulk orders to ship, and more

    // the same number as the Orders screen's "To ship" tab, packed orders included
    await insertOrder({ email: 'packed@example.com', status: 'fulfilled' });
    const after = (await http.get('/admin/dashboard').set(as(staff)).expect(200)).body;
    const tab = (await http.get('/admin/orders?view=to-ship&limit=1').set(as(staff)).expect(200))
      .body;
    expect(after.toShip).toBe(body.toShip + 1);
    expect(after.toShip).toBe(tab.counts['to-ship']);
  });
});
