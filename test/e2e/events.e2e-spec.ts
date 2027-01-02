import { afterAll, describe, expect, it } from 'vitest';
import {
  saleStartedOrEnded,
  SiteRebuildService,
} from '../../src/modules/catalog/site-rebuild.service.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(() => shop.close());
const { http, staff } = shop;
const asStaff = { Authorization: staff.auth };

const publicEvents = async () => (await http.get('/events').expect(200)).body;
const names = async () => (await publicEvents()).events.map((e: { name: string }) => e.name);
const add = async (sent: object) =>
  (await http.post('/admin/events').set(asStaff).send(sent).expect(200)).body.event;
const save = async (id: string, sent: object) =>
  (await http.put(`/admin/events/${id}`).set(asStaff).send(sent).expect(200)).body.event;

const CON = { name: 'Example Con', startDate: '2999-05-01' };

describe('the events shoppers read about', () => {
  it('are only the visible, confirmed ones with a start date, in date order, without the staff fields', async () => {
    expect(await publicEvents()).toEqual({ success: true, events: [] });
    const con = await add({
      ...CON,
      endDate: '2999-05-03',
      city: 'Calgary, AB',
      venue: 'Example Hall',
      link: 'https://example.com/con',
      boothInfo: 'Table 12',
    });
    expect(await names()).toEqual([]); // not confirmed yet
    await add({ name: 'Hidden Con', startDate: '2999-04-01', isConfirmed: true, isVisible: false });
    await add({ name: 'Undated Con', isConfirmed: true });
    await add({ name: 'Early Con', startDate: '2020-01-02', isConfirmed: true });
    expect(await names()).toEqual(['Early Con']);

    await save(con.id, {
      ...CON,
      endDate: '2999-05-03',
      city: 'Calgary, AB',
      boothInfo: 'Table 12',
      isConfirmed: true,
    });
    expect((await publicEvents()).events).toEqual([
      {
        name: 'Early Con',
        venue: null,
        city: null,
        start: '2020-01-02',
        end: null,
        link: null,
      },
      {
        name: 'Example Con',
        venue: 'Example Hall',
        city: 'Calgary, AB',
        start: '2999-05-01',
        end: '2999-05-03',
        link: 'https://example.com/con',
      },
    ]);

    await save(con.id, { ...CON, isConfirmed: false }); // cancelled
    expect(await names()).toEqual(['Early Con']);
  });

  it('keep their venue and link when an older admin page saves the event without them', async () => {
    const con = await add({ ...CON, venue: 'Example Hall', link: 'https://example.com/con' });
    expect(await save(con.id, { ...CON, city: 'Calgary' })).toMatchObject({
      city: 'Calgary',
      venue: 'Example Hall',
      link: 'https://example.com/con',
    });
    expect(await save(con.id, { ...CON, venue: null })).toMatchObject({
      venue: null,
      link: 'https://example.com/con',
    });
    await http
      .put(`/admin/events/${con.id}`)
      .set(asStaff)
      .send({ ...CON, link: 'http://example.com' })
      .expect(400);
  });

  it('do not add their venue and link to the home page answer', async () => {
    const con = await add({ ...CON, name: 'Quiet Con', venue: 'Secret Hall' });
    const event = (await http.get('/homepage').expect(200)).body.events.find(
      (e: { id: string }) => e.id === con.id,
    );
    expect(event).toMatchObject({ name: 'Quiet Con', is_confirmed: false });
    expect(event).not.toHaveProperty('venue');
    expect(event).not.toHaveProperty('link');
  });

  it('ask for a website rebuild when they change, and only then', async () => {
    const rebuild = shop.app.get(SiteRebuildService);
    const before = await rebuild.fingerprint();
    const con = await add({ ...CON, name: 'Rebuild Con' });
    expect(await rebuild.fingerprint()).toBe(before); // shoppers cannot see it yet
    await save(con.id, { ...CON, name: 'Rebuild Con', isConfirmed: true });
    const after = await rebuild.fingerprint();
    expect(after).not.toBe(before);
    expect(saleStartedOrEnded(before, after)).toBe(false); // it waits its turn, unlike a sale
  });
});
