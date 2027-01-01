import { afterAll, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(() => shop.close());
const { http, staff, shopper, pglite } = shop;
const asStaff = { Authorization: staff.auth };

const products = (await http.get('/products?limit=100').expect(200)).body.items as {
  id: string;
  status: string;
  name: string;
}[];
const sold = products.find((p) => p.status === 'out');
const inStock = products.find((p) => p.status === 'in' || p.status === 'low');

describe('"Ask us to find one" on sold items', () => {
  it('has a sold item and one in stock to test with', () => {
    expect(sold).toBeTruthy();
    expect(inStock).toBeTruthy();
  });

  it('takes a request for a sold item, once per person, and not for an item in stock', async () => {
    await http
      .post('/requests')
      .send({ productId: sold!.id, email: 'ana@example.com', note: 'Boxed only' })
      .expect(200);
    await http
      .post('/requests')
      .send({ productId: sold!.id, email: 'ANA@example.com' })
      .expect(200);
    await http
      .post('/requests')
      .send({ productId: sold!.id, email: 'ben@example.com' })
      .expect(200);
    await http
      .post('/requests')
      .send({ productId: inStock!.id, email: 'ana@example.com' })
      .expect(400);
    await http.post('/requests').send({ productId: 'nope', email: 'ana@example.com' }).expect(404);
    await http.post('/requests').send({ productId: sold!.id, email: 'not-an-email' }).expect(400);
  });

  it('shows staff the requests counted per item, and not shoppers', async () => {
    const listed = (await http.get('/admin/requests').set(asStaff).expect(200)).body;
    expect(listed.waiting).toBe(2);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({ productId: sold!.id, name: sold!.name, count: 2 });
    expect(listed.items[0].requests.map((r: { email: string }) => r.email).sort()).toEqual([
      'ana@example.com',
      'ben@example.com',
    ]);
    expect(
      listed.items[0].requests.find((r: { email: string }) => r.email === 'ana@example.com').note,
    ).toBe('Boxed only');
    await http.get('/admin/requests').set({ Authorization: shopper.auth }).expect(403);
  });

  it('answers everyone waiting, closes the requests, and refuses a listing that cannot be bought', async () => {
    // "found" must point at something a shopper can buy: the sold listing itself cannot be
    await http
      .post(`/admin/requests/${sold!.id}/answer`)
      .set(asStaff)
      .send({ found: true, message: 'One more arrived.' })
      .expect(400);
    const mail = mockFetch({ 'api.resend.com': () => ({ id: 'e' }) });
    try {
      await answerAll(mail);
    } finally {
      mail.restore();
    }
  });

  const answerAll = async (mail: ReturnType<typeof mockFetch>) => {
    const answered = await http
      .post(`/admin/requests/${sold!.id}/answer`)
      .set(asStaff)
      .send({ found: true, message: 'One more arrived.', buyProductId: inStock!.id })
      .expect(200);
    expect(answered.body.sent).toBe(2);
    expect(mail.calls).toHaveLength(2);
    expect(mail.calls[0].body).toMatchObject({ subject: `We found one: ${sold!.name}` });
    expect(String((mail.calls[0].body as { html: string }).html)).toContain('One more arrived.');
    expect((await http.get('/admin/requests').set(asStaff).expect(200)).body.items).toEqual([]);
    // nothing waits any more
    await http
      .post(`/admin/requests/${sold!.id}/answer`)
      .set(asStaff)
      .send({ found: false })
      .expect(404);
    // the same person can ask again later
    await http
      .post('/requests')
      .send({ productId: sold!.id, email: 'ana@example.com' })
      .expect(200);
    const again = await http
      .post(`/admin/requests/${sold!.id}/answer`)
      .set(asStaff)
      .send({ found: false, message: 'The maker stopped making it.' })
      .expect(200);
    expect(again.body.sent).toBe(1);
    expect(mail.calls[2].body).toMatchObject({ subject: `About your request: ${sold!.name}` });
  };

  describe('when an email does not go out', () => {
    const ask = (...names: string[]) =>
      Promise.all(
        names.map((n) =>
          http
            .post('/requests')
            .send({ productId: sold!.id, email: `${n}@example.com` })
            .expect(200),
        ),
      );
    const answer = () =>
      http.post(`/admin/requests/${sold!.id}/answer`).set(asStaff).send({ found: false });
    const statuses = async (...names: string[]) =>
      (
        await pglite.query<{ email: string; status: string }>(
          'select email, status from public.item_requests where email = any($1) order by email',
          [names.map((n) => `${n}@example.com`)],
        )
      ).rows.map((r) => r.status);
    const to = (m: ReturnType<typeof mockFetch>) =>
      m.calls.map((c) => (c.body as { to: string[] }).to[0]).sort();

    it('one without an answer stops nobody else, and nobody is emailed twice', async () => {
      await ask('one', 'two', 'three');
      const mail = mockFetch({
        'api.resend.com': (init) => {
          if (String(init?.body).includes('two@')) throw new Error('timeout');
          return { id: 'e' };
        },
      });
      try {
        const res = await answer().expect(200);
        expect(res.body).toEqual({ success: true, sent: 2, failed: 0, unsure: 1 });
        await answer().expect(404);
        expect(to(mail)).toEqual(['one@example.com', 'three@example.com', 'two@example.com']);
        expect(await statuses('one', 'two', 'three')).toEqual(Array(3).fill('not_found'));
      } finally {
        mail.restore();
      }
    });

    it('a refused one goes back to waiting, and only that one is tried again', async () => {
      await ask('four', 'five');
      let refuse = true;
      const mail = mockFetch({
        'api.resend.com': (init) =>
          refuse && String(init?.body).includes('five@')
            ? new Response('{}', { status: 422 })
            : { id: 'e' },
      });
      try {
        expect((await answer().expect(200)).body).toMatchObject({ sent: 1, failed: 1, unsure: 0 });
        expect(await statuses('four', 'five')).toEqual(['waiting', 'not_found']); // five, four
        refuse = false;
        mail.calls.length = 0;
        expect((await answer().expect(200)).body).toMatchObject({ sent: 1, failed: 0, unsure: 0 });
        expect(to(mail)).toEqual(['five@example.com']);
      } finally {
        mail.restore();
      }
    });
  });

  it('puts recently sold items on the home page', async () => {
    const home = (await http.get('/homepage').expect(200)).body;
    expect(Array.isArray(home.recentlySold)).toBe(true);
    for (const p of home.recentlySold) expect(p.status).toBe('out');
  });

  it('puts the one that ran out last first, whatever was written to the products since', async () => {
    const two = products.filter((p) => p.status === 'in' || p.status === 'low').slice(0, 2);
    const [last, earlier] = two.map((p) => p.id) as [string, string];
    const held = await pglite.query<{ id: string; quantity: number }>(
      `select p.square_item_id as id, s.quantity from public.inventory_snapshots s
         join public.catalog_products p on p.default_variation_id = s.square_variation_id
        where p.square_item_id = any($1::text[])`,
      [[last, earlier]],
    );
    const setStock = (id: string, quantity: number) =>
      pglite.query(
        `update public.inventory_snapshots set quantity = $2, synced_at = now()
          where square_variation_id = (select default_variation_id from public.catalog_products where square_item_id = $1)`,
        [id, quantity],
      );
    const first = async () =>
      (await http.get('/homepage').expect(200)).body.recentlySold
        .slice(0, 2)
        .map((p: { id: string }) => p.id);
    try {
      for (const id of [last, earlier])
        await pglite.query(
          "insert into public.product_images (square_item_id, image_url, sort_order) values ($1, 'https://items-images.example/sold.jpg', 90)",
          [id],
        );
      await setStock(earlier, 0);
      await setStock(last, 0);
      expect(await first()).toEqual([last, earlier]);
      // the earlier one is written again, with nothing new to say
      await pglite.query(
        'update public.catalog_products set synced_at = now() where square_item_id = $1',
        [earlier],
      );
      await setStock(earlier, 0);
      expect(await first()).toEqual([last, earlier]);
    } finally {
      await pglite.query('delete from public.product_images where sort_order = 90');
      for (const h of held.rows) await setStock(h.id, h.quantity);
    }
  });

  it('puts the series with the most to buy on the home page, each with a photo', async () => {
    // two things to buy in one series, each with a photo
    const two = products.filter((p) => p.status === 'in' || p.status === 'low').slice(0, 2);
    expect(two).toHaveLength(2);
    for (const [i, p] of two.entries()) {
      await pglite.query(
        `insert into public.product_metadata (square_item_id, series) values ($1, 'Test Series')
         on conflict (square_item_id) do update set series = excluded.series`,
        [p.id],
      );
      await pglite.query(
        'insert into public.product_images (square_item_id, image_url, sort_order) values ($1, $2, $3)',
        [p.id, `https://sq.example/series-${i}.jpg`, 90 + i],
      );
    }
    const home = (await http.get('/homepage').expect(200)).body;
    expect(home.topSeries.map((s: { name: string }) => s.name)).toContain('Test Series');
    const counts = home.topSeries.map((s: { count: number }) => s.count);
    expect(counts).toEqual([...counts].sort((a: number, b: number) => b - a));
    for (const s of home.topSeries) {
      expect(s.count).toBeGreaterThanOrEqual(2);
      expect(typeof s.name).toBe('string');
      expect(typeof s.image).toBe('string');
    }
  });
});
