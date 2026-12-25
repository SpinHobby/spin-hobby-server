import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, shopper, staff } = shop;

const home = {
  firstName: 'Aki',
  lastName: 'Tanaka',
  phone: '780-555-0100',
  address: {
    address1: '10 Jasper Ave',
    address2: 'Unit 4',
    city: 'Edmonton',
    province: 'AB',
    postalCode: 'T5J 0N3',
    country: 'CA',
  },
};
const inCity = (city: string) => ({ ...home, address: { ...home.address, city } });

const list = async (who = shopper) =>
  (await http.get('/account/addresses').set('Authorization', who.auth).expect(200)).body.addresses;
/** The list as [city, is the default], in the order shown. */
const cities = async (who = shopper) =>
  (await list(who)).map((a: any) => [a.city, a.isDefault]) as [string, boolean][];

/** Adds an address made `daysAgo` days ago (so that "newest" does not depend on how fast the test runs) and returns its id. */
const add = async (city: string, daysAgo = 0, who = shopper): Promise<string> => {
  const res = await http
    .post('/account/addresses')
    .set('Authorization', who.auth)
    .send(inCity(city))
    .expect(200);
  await pglite.query(
    'update public.customer_addresses set created_at = now() - make_interval(days => $2::int) where id = $1',
    [res.body.address.id, daysAgo],
  );
  return res.body.address.id;
};

beforeEach(async () => {
  await pglite.query('delete from public.customer_addresses');
});

describe('saved addresses', () => {
  it('starts empty, and the first one saved becomes the default', async () => {
    expect(await list()).toEqual([]);
    const { body } = await http
      .post('/account/addresses')
      .set('Authorization', shopper.auth)
      .send(home)
      .expect(200);
    const saved = {
      id: expect.any(String),
      firstName: 'Aki',
      lastName: 'Tanaka',
      phone: '780-555-0100',
      ...home.address,
      isDefault: true,
    };
    expect(body).toEqual({ success: true, address: saved });
    expect(await list()).toEqual([body.address]);
  });

  it('lists the default first, then the newest', async () => {
    await add('Edmonton', 3);
    await add('Calgary', 2);
    await add('Regina', 1);
    expect(await cities()).toEqual([
      ['Edmonton', true],
      ['Regina', false],
      ['Calgary', false],
    ]);
  });

  it('refuses a bad address with a clear message, and saves nothing', async () => {
    await http
      .post('/account/addresses')
      .set('Authorization', shopper.auth)
      .send({ ...home, address: { ...home.address, country: 'JP' } })
      .expect(400, { success: false, error: 'We ship to Canada and the United States.' });
    expect(await list()).toEqual([]);
  });

  it('replaces an address without changing which one is the default', async () => {
    const first = await add('Edmonton', 2);
    const second = await add('Calgary', 1);
    const replace = (id: string, city: string) =>
      http
        .put(`/account/addresses/${id}`)
        .set('Authorization', shopper.auth)
        .send({ ...inCity(city), phone: '' })
        .expect(200);
    const { body } = await replace(second, 'Banff');
    expect(body.address).toMatchObject({
      id: second,
      city: 'Banff',
      phone: null,
      isDefault: false,
    });
    await replace(first, 'Jasper');
    expect(await cities()).toEqual([
      ['Jasper', true],
      ['Banff', false],
    ]);
    await http
      .put(`/account/addresses/${first}`)
      .set('Authorization', shopper.auth)
      .send({ ...home, firstName: '' })
      .expect(400, { success: false, error: 'Enter the first name.' });
  });

  it('switches the default, which checkout then fills in', async () => {
    await add('Edmonton', 2);
    const second = await add('Calgary', 1);
    const makeDefault = () =>
      http
        .put(`/account/addresses/${second}/default`)
        .set('Authorization', shopper.auth)
        .expect(200);
    expect((await makeDefault()).body.address).toMatchObject({ id: second, isDefault: true });
    await makeDefault(); // again: still the only default
    expect(await cities()).toEqual([
      ['Calgary', true],
      ['Edmonton', false],
    ]);
    const checkout = await http
      .get('/account/address')
      .set('Authorization', shopper.auth)
      .expect(200);
    expect(checkout.body.address).toEqual({
      firstName: 'Aki',
      lastName: 'Tanaka',
      phone: '780-555-0100',
      ...home.address,
      city: 'Calgary',
    });
  });

  it("keeps checkout's save on the default address, and the others as they are", async () => {
    await add('Edmonton', 2);
    await add('Calgary', 1);
    await http
      .put('/account/address')
      .set('Authorization', shopper.auth)
      .send(inCity('Red Deer'))
      .expect(200);
    expect(await cities()).toEqual([
      ['Red Deer', true],
      ['Calgary', false],
    ]);
  });

  it('deletes an address; after the default, the newest one left is the default', async () => {
    const first = await add('Edmonton', 4);
    await add('Calgary', 3);
    const third = await add('Regina', 1);
    const extra = await add('Banff', 2);
    const remove = (id: string) =>
      http.delete(`/account/addresses/${id}`).set('Authorization', shopper.auth);

    await remove(extra).expect(200, { success: true });
    expect((await cities())[0]).toEqual(['Edmonton', true]); // not the default: nothing else changes
    await remove(first).expect(200);
    expect(await cities()).toEqual([
      ['Regina', true],
      ['Calgary', false],
    ]);
    await remove(third).expect(200);
    expect(await cities()).toEqual([['Calgary', true]]);
    await remove((await list())[0].id).expect(200);
    expect(await list()).toEqual([]);
    await remove(third).expect(404, { success: false, error: 'Address not found.' });
  });

  it("answers 404 for someone else's address, an unknown one and an id that is no id", async () => {
    await add('Regina', 1, staff);
    const theirs = await add('Edmonton', 2, staff);
    await add('Calgary');
    expect(await cities()).toEqual([['Calgary', true]]);
    const missing = { success: false, error: 'Address not found.' };
    for (const id of [theirs, randomUUID(), 'not-an-id']) {
      const path = `/account/addresses/${id}`;
      await http.put(path).set('Authorization', shopper.auth).send(home).expect(404, missing);
      await http.delete(path).set('Authorization', shopper.auth).expect(404, missing);
      await http.put(`${path}/default`).set('Authorization', shopper.auth).expect(404, missing);
    }
    // nobody's addresses changed: a refused "make default" leaves the shopper's own default in place
    expect(await cities()).toEqual([['Calgary', true]]);
    expect(await cities(staff)).toEqual([
      ['Regina', true],
      ['Edmonton', false],
    ]);
  });

  it('is only for signed-in customers', async () => {
    const path = `/account/addresses/${randomUUID()}`;
    await http.get('/account/addresses').expect(401);
    await http.post('/account/addresses').send(home).expect(401);
    await http.put(path).send(home).expect(401);
    await http.delete(path).expect(401);
    await http.put(`${path}/default`).expect(401);
  });
});
