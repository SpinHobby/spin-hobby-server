import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, shopper, staff } = shop;

const before = process.env.WISHLIST_NOTES;
const on = () => {
  process.env.WISHLIST_NOTES = 'on';
};
beforeAll(on);
afterEach(on);
afterAll(() => {
  if (before === undefined) delete process.env.WISHLIST_NOTES;
  else process.env.WISHLIST_NOTES = before;
});

const read = (who: { auth: string }, productId: string) =>
  http.get(`/notes?productId=${productId}`).set('Authorization', who.auth);
const save = (who: { auth: string }, body: object) =>
  http.post('/notes').set('Authorization', who.auth).send(body);

describe('notes on wishlist products', () => {
  it('needs a signed-in shopper for every route', async () => {
    await http.get('/notes?productId=PRZ1').expect(401);
    await http.post('/notes').send({ productId: 'PRZ1', note: 'Hi' }).expect(401);
    await http.delete('/notes/PRZ1').expect(401);
  });

  it('saves one note per product and replaces it', async () => {
    expect((await read(shopper, 'PRZ1').expect(200)).body).toEqual({ success: true, note: null });
    await save(shopper, { productId: 'PRZ1', note: '  A gift for Aki  ' }).expect(200);
    const second = await save(shopper, { productId: 'PRZ1', note: 'A gift for Ren' }).expect(200);
    expect(second.body.note).toMatchObject({ productId: 'PRZ1', body: 'A gift for Ren' });
    // the answer never says whose it is
    expect(second.body.note).not.toHaveProperty('userId');
    expect((await read(shopper, 'PRZ1')).body.note.body).toBe('A gift for Ren');
    const rows = await pglite.query('select count(*)::int as n from public.notes');
    expect(rows.rows).toEqual([{ n: 1 }]);
  });

  it('keeps each note to the person who wrote it, staff and the owner included', async () => {
    await save(shopper, { productId: 'CHB1', note: 'Only mine' }).expect(200);
    for (const other of [staff, owner]) {
      expect((await read(other, 'CHB1').expect(200)).body.note).toBeNull();
      await http.delete('/notes/CHB1').set('Authorization', other.auth).expect(200);
    }
    await save(staff, { productId: 'CHB1', note: 'Mine too' }).expect(200);
    expect((await read(shopper, 'CHB1')).body.note.body).toBe('Only mine');
  });

  it('is closed to anything but the API', async () => {
    const { rows } = await pglite.query<{ rls: boolean; policies: number; reads: boolean }>(
      `select c.relrowsecurity as rls,
              (select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'notes') as policies,
              has_table_privilege('anon', 'public.notes', 'select')
                or has_table_privilege('authenticated', 'public.notes', 'select') as reads
         from pg_class c where c.oid = 'public.notes'::regclass`,
    );
    expect(rows).toEqual([{ rls: true, policies: 0, reads: false }]);
  });

  it('refuses an empty, too long or misplaced note', async () => {
    await save(shopper, { productId: 'PRZ1', note: '   ' }).expect(400);
    await save(shopper, { productId: 'PRZ1', note: 'x'.repeat(301) }).expect(400);
    await save(shopper, { note: 'No product' }).expect(400);
    await save(shopper, { productId: 'NOPE', note: 'Hi' }).expect(400);
    await save(shopper, { productId: 'HID1', note: 'Hi' }).expect(400);
    await http.get('/notes').set('Authorization', shopper.auth).expect(400);
  });

  it('deletes the note, and deleting again is harmless', async () => {
    await save(shopper, { productId: 'PRZ1', note: 'Soon gone' }).expect(200);
    await http.delete('/notes/PRZ1').set('Authorization', shopper.auth).expect(200);
    await http.delete('/notes/PRZ1').set('Authorization', shopper.auth).expect(200);
    expect((await read(shopper, 'PRZ1')).body.note).toBeNull();
  });

  it('takes no new notes while WISHLIST_NOTES is off, but keeps the saved ones theirs to read and delete', async () => {
    await save(shopper, { productId: 'PRZ1', note: 'Kept' }).expect(200);
    delete process.env.WISHLIST_NOTES;
    await save(shopper, { productId: 'PRZ1', note: 'Refused' }).expect(503);
    expect((await read(shopper, 'PRZ1').expect(200)).body.note.body).toBe('Kept');
    await http.delete('/notes/PRZ1').set('Authorization', shopper.auth).expect(200);
  });
});
