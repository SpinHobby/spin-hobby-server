import { afterAll, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, staff, shopper } = shop;

const photo = (n: number) => `http://localhost:8099/uploads/slides/2026-12/booth-${n}.webp`;

describe('booth photos', () => {
  it('shows only the visible photos, once the owner adds them', async () => {
    expect((await http.get('/booth-photos').expect(200)).body).toEqual({
      success: true,
      photos: [],
    });

    const added = await http
      .post('/admin/booth-photos')
      .set('Authorization', staff.auth)
      .send({ imageUrl: photo(1), caption: 'Our table', eventName: 'Otafest' })
      .expect(200);
    expect(added.body.photo).toEqual({
      id: expect.any(String),
      imageUrl: photo(1),
      caption: 'Our table',
      eventName: 'Otafest',
      isVisible: true,
      sortOrder: 0,
    });
    const id = added.body.photo.id;

    expect((await http.get('/booth-photos').expect(200)).body).toEqual({
      success: true,
      photos: [{ id, imageUrl: photo(1), caption: 'Our table', eventName: 'Otafest' }],
    });
    expect(
      (await http.get('/admin/booth-photos').set('Authorization', staff.auth).expect(200)).body
        .photos,
    ).toHaveLength(1);

    const hidden = await http
      .put(`/admin/booth-photos/${id}`)
      .set('Authorization', staff.auth)
      .send({ isVisible: false })
      .expect(200);
    expect(hidden.body.photo).toMatchObject({ id, isVisible: false, caption: 'Our table' });
    expect((await http.get('/booth-photos').expect(200)).body.photos).toEqual([]);

    await http
      .put(`/admin/booth-photos/${id}`)
      .set('Authorization', staff.auth)
      .send({ isVisible: true, caption: '', sortOrder: 5 })
      .expect(200);
    expect((await http.get('/booth-photos').expect(200)).body.photos[0]).toMatchObject({
      caption: null,
    });
    await http
      .put(`/admin/booth-photos/${id}`)
      .set('Authorization', staff.auth)
      .send({ caption: 'x'.repeat(121) })
      .expect(400);
    for (const body of [{ sortOrder: 3000000000 }, { isVisible: 'false' }, { sortOrder: null }])
      await http
        .put(`/admin/booth-photos/${id}`)
        .set('Authorization', staff.auth)
        .send(body)
        .expect(400);
    await http
      .put('/admin/booth-photos/00000000-0000-4000-8000-000000000000')
      .set('Authorization', staff.auth)
      .send({ caption: 'Gone' })
      .expect(404);
  });

  it('is closed to customers and anonymous callers', async () => {
    await http.get('/admin/booth-photos').expect(401);
    await http
      .post('/admin/booth-photos')
      .set('Authorization', shopper.auth)
      .send({ imageUrl: photo(2) })
      .expect(403);
    await http
      .delete('/admin/booth-photos/00000000-0000-4000-8000-000000000000')
      .set('Authorization', shopper.auth)
      .expect(403);
  });

  it('refuses an address the upload could not have made, and a long name', async () => {
    for (const imageUrl of [
      'https://example.com/a.jpg',
      'https://evil.example/uploads/a.webp',
      'javascript:alert(1)//uploads/a',
      'not a url',
      '',
      undefined,
    ])
      await http
        .post('/admin/booth-photos')
        .set('Authorization', staff.auth)
        .send({ imageUrl })
        .expect(400);
    await http
      .post('/admin/booth-photos')
      .set('Authorization', staff.auth)
      .send({ imageUrl: photo(3), eventName: 'x'.repeat(81) })
      .expect(400);
  });

  it('holds at most 24 photos, and removes one on request', async () => {
    const list = async () =>
      (await http.get('/admin/booth-photos').set('Authorization', staff.auth)).body.photos;
    for (let i = (await list()).length; i < 24; i += 1)
      await http
        .post('/admin/booth-photos')
        .set('Authorization', staff.auth)
        .send({ imageUrl: photo(10 + i) })
        .expect(200);
    await http
      .post('/admin/booth-photos')
      .set('Authorization', staff.auth)
      .send({ imageUrl: photo(99) })
      .expect(400);
    const first = (await list())[0];
    await http
      .delete(`/admin/booth-photos/${first.id}`)
      .set('Authorization', staff.auth)
      .expect(200);
    expect(await list()).toHaveLength(23);
    await http
      .delete(`/admin/booth-photos/${first.id}`)
      .set('Authorization', staff.auth)
      .expect(404);
  });
});
