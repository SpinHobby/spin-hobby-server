import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

// Times sent without a zone, on the shop's clock (Calgary, UTC-6 since 2026-03-08).
process.env.SALE_EVENTS = 'on';
const shop = await startShop();
afterAll(async () => {
  delete process.env.SALE_EVENTS;
  await shop.close();
});
const { http, staff, owner } = shop;

describe('a time sent without a zone is shop time', () => {
  const sale = (startsAt: string, endsAt: string) =>
    http.post('/admin/sales').set('Authorization', staff.auth).send({
      name: 'Boxing Day',
      percentOff: 10,
      scope: 'section',
      section: 'figures',
      startsAt,
      endsAt,
    });
  afterEach(async () => {
    const { sales } = (await http.get('/admin/sales').set('Authorization', staff.auth).expect(200))
      .body;
    for (const s of sales)
      await http.delete(`/admin/sales/${s.id}`).set('Authorization', staff.auth).expect(200);
  });

  it('a sale typed as midnight Dec 26 starts at midnight in Calgary (06:00 UTC), whatever the server clock says', async () => {
    const res = await sale('2027-12-26T00:00', '2027-12-27T00:00:00').expect(200);
    expect(res.body.sale).toMatchObject({
      startsAt: '2027-12-26T06:00:00.000Z',
      endsAt: '2027-12-27T06:00:00.000Z',
    });
  });

  it('a date alone is midnight at the start of that day in Calgary; an exact ISO time is kept as sent', async () => {
    const res = await sale('2027-12-26', '2027-12-27T00:00:00-05:00').expect(200);
    expect(res.body.sale).toMatchObject({
      startsAt: '2027-12-26T06:00:00.000Z',
      endsAt: '2027-12-27T05:00:00.000Z',
    });
  });

  it('refuses a time it would have to guess the zone of, saying how to write one', async () => {
    const res = await sale('Dec 26, 2027', '2027-12-27T00:00').expect(400);
    expect(res.body.error).toMatch(
      /startsAt must be a date and time.*2026-12-26T09:00 \(Calgary time\)/,
    );
    await sale('2027-02-30T00:00', '2027-03-02T00:00').expect(400);
  });

  it('a discount code typed without a zone runs on Calgary days too', async () => {
    const res = await http
      .post('/admin/discounts')
      .set('Authorization', owner.auth)
      .send({
        code: 'ZONELESS',
        kind: 'percent',
        value: 10,
        startsAt: '2027-12-26',
        endsAt: '2027-12-31T23:59:59',
      })
      .expect((r) => expect(r.status).toBeLessThan(300));
    const code = res.body.code ?? res.body.discount ?? res.body;
    expect(code.starts_at ?? code.startsAt).toBe('2027-12-26T06:00:00.000Z');
    expect(code.ends_at ?? code.endsAt).toBe('2028-01-01T05:59:59.000Z');
  });
});
