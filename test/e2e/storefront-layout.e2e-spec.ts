import { afterAll, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, owner, staff } = shop;

describe('storefront layout', () => {
  it('starts as the default layout, and the owner can change it for every shopper', async () => {
    const before = (await http.get('/checkout/config').expect(200)).body.layout;
    expect(before.productView).toBe('grid');
    expect(before.sections[0]).toEqual({ id: 'hero', visible: true });

    await http
      .put('/admin/settings')
      .set('Authorization', staff.auth)
      .send({ storefront_layout: { columns: 4 } })
      .expect(403);
    const saved = await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({
        storefront_layout: {
          sections: [{ id: 'shop' }, { id: 'events', visible: false }],
          productView: 'compact',
          columns: 5,
          imageShape: 'portrait',
          sidebar: 'hidden',
          width: 'wide',
          announcementBar: false,
          logo: 'wordmark',
        },
      })
      .expect(200);
    expect(saved.body.settings.storefront_layout.columns).toBe(5);
    expect(saved.body.settings.storefront_layout.logo).toBe('wordmark');

    const after = (await http.get('/checkout/config').expect(200)).body.layout;
    expect(after.sections.slice(0, 3)).toEqual([
      { id: 'shop', visible: true },
      { id: 'events', visible: false },
      { id: 'hero', visible: true },
    ]);
    expect(after).toMatchObject({
      productView: 'compact',
      imageShape: 'portrait',
      sidebar: 'hidden',
      width: 'wide',
      announcementBar: false,
    });
    expect(
      (await http.get('/admin/settings').set('Authorization', staff.auth).expect(200)).body.settings
        .storefront_layout.width,
    ).toBe('wide');

    await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({ storefront_layout: { columns: 12 } })
      .expect(400);

    // null puts the default layout back
    await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({ storefront_layout: null })
      .expect(200);
    expect((await http.get('/checkout/config').expect(200)).body.layout.productView).toBe('grid');
  });
  it('takes an announcement for the top bar, and refuses markup, long text, unsafe links and an end before the start', async () => {
    const put = (layout: unknown) =>
      http
        .put('/admin/settings')
        .set('Authorization', owner.auth)
        .send({ storefront_layout: layout });
    const good = {
      text: 'Order by Dec 22 with Express for Christmas',
      link: '/products?group=preorders',
      startsAt: '2026-12-18T14:00:00.000Z',
      endsAt: '2026-12-23T06:59:00.000Z',
      countdown: true,
    };

    await http
      .put('/admin/settings')
      .set('Authorization', staff.auth)
      .send({ storefront_layout: { announcement: good } })
      .expect(403);
    for (const bad of [
      { ...good, text: '<script>alert(1)</script>' },
      { ...good, text: 'x'.repeat(141) },
      { ...good, link: 'javascript:alert(1)' },
      { ...good, link: '//evil.example' },
      { ...good, link: 'http://example.com' },
      { ...good, endsAt: '2026-12-17T00:00:00.000Z' },
      { ...good, endsAt: null },
    ])
      await put({ announcement: bad }).expect(400);
    expect((await http.get('/checkout/config').expect(200)).body.layout.announcement).toBeNull();

    await put({ announcement: good }).expect(200);
    expect((await http.get('/checkout/config').expect(200)).body.layout.announcement).toEqual(good);

    // the rest of the layout keeps working alongside it, and blank text takes it away
    await put({ announcement: { ...good, text: ' ' }, columns: 4 }).expect(200);
    const after = (await http.get('/checkout/config').expect(200)).body.layout;
    expect(after.announcement).toBeNull();
    expect(after.columns).toBe(4);
    await put(null).expect(200);
  });

  it('takes a sponsor badge the event has allowed, beside the announcement, and refuses the rest', async () => {
    const put = (layout: unknown) =>
      http
        .put('/admin/settings')
        .set('Authorization', owner.auth)
        .send({ storefront_layout: layout });
    const shown = async () => (await http.get('/checkout/config').expect(200)).body.layout;
    const news = { text: 'Closed Dec 24-28', link: null, startsAt: null, endsAt: null };
    const good = {
      text: 'Sponsor of Example Con',
      link: 'https://example.com/con',
      startsAt: '2027-05-01T06:00:00.000Z',
      endsAt: '2027-05-24T06:00:00.000Z',
      allowed: true,
    };

    expect((await shown()).sponsor).toBeNull();
    await http
      .put('/admin/settings')
      .set('Authorization', staff.auth)
      .send({ storefront_layout: { sponsor: good } })
      .expect(403);
    for (const bad of [
      { ...good, text: '<b>Sponsor</b>' },
      { ...good, link: 'http://example.com' },
      { ...good, link: '//evil.example' },
      { ...good, endsAt: '2027-04-30T06:00:00.000Z' },
      { ...good, allowed: false },
      { ...good, allowed: undefined },
    ])
      await put({ sponsor: bad }).expect(400);
    expect((await shown()).sponsor).toBeNull();

    await put({ announcement: news, sponsor: good }).expect(200);
    expect(await shown()).toMatchObject({ announcement: news, sponsor: good });

    // a website from before the badge sends back the layout it was given, with the field it doesn't know: nothing is lost
    const kept = await shown();
    await put({ ...kept, columns: 4 }).expect(200);
    expect(await shown()).toEqual({ ...kept, columns: 4 });

    // blank words take the badge away and leave the announcement
    await put({ ...kept, sponsor: { ...good, text: ' ' } }).expect(200);
    expect(await shown()).toMatchObject({ announcement: news, sponsor: null });
    await put(null).expect(200);
  });
});
