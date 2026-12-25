import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shopDay } from '../../src/common/shop-day.js';
import { future, past, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(() => shop.close());
const { http, staff } = shop;
const asStaff = { Authorization: staff.auth };

const day = (at: string) => shopDay(new Date(at));
const slides = async (): Promise<{ id: string; is_default?: boolean }[]> =>
  (await http.get('/homepage').expect(200)).body.slides;
const isShown = async (id: string) => (await slides()).some((s) => s.id === id);

const NAME = 'Example Con';
const addEvent = async (sent: object = {}) =>
  (
    await http
      .post('/admin/events')
      .set(asStaff)
      .send({ name: NAME, ...sent })
      .expect(200)
  ).body.event;
/** Sends the whole event, as the admin page does. */
const saveEvent = async (id: string, sent: object) =>
  (
    await http
      .put(`/admin/events/${id}`)
      .set(asStaff)
      .send({ name: NAME, ...sent })
      .expect(200)
  ).body.event;
const saveAd = async (id: string, sent: object) =>
  (await http.put(`/admin/homepage/slides/${id}`).set(asStaff).send(sent).expect(200)).body.slide;

describe('a banner ad tied to an event', () => {
  let ad: string;
  beforeAll(async () => {
    ad = (
      await http
        .post('/admin/homepage/slides')
        .set(asStaff)
        .send({ headline: 'Meet us there', isVisible: true })
        .expect(200)
    ).body.slide.id;
  });

  it('waits until the event is confirmed, with the welcome slides in its place', async () => {
    expect(await isShown(ad)).toBe(true);
    const event = await addEvent({ startDate: day(future(20)), endDate: day(future(22)) });
    expect(event.is_confirmed).toBe(false);
    expect((await saveAd(ad, { eventId: event.id })).event_id).toBe(event.id);
    const held = await slides();
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((s) => s.is_default)).toBe(true);

    await saveEvent(event.id, { isConfirmed: true });
    expect(await isShown(ad)).toBe(true);
    await saveEvent(event.id, { isConfirmed: false });
    expect(await isShown(ad)).toBe(false);
  });

  it('keeps the mark when an older admin page saves the event without it', async () => {
    const event = await addEvent({ isConfirmed: true });
    expect(event.is_confirmed).toBe(true);
    expect((await saveEvent(event.id, { city: 'Calgary' })).is_confirmed).toBe(true);
    await http
      .put(`/admin/events/${event.id}`)
      .set(asStaff)
      .send({ name: NAME, isConfirmed: 'yes' })
      .expect(400, { success: false, error: 'isConfirmed must be true or false.' });
  });

  it('shows to the end of the last day, and never for a hidden event', async () => {
    const event = await addEvent({ isConfirmed: true });
    await saveAd(ad, { eventId: event.id });
    expect(await isShown(ad)).toBe(true); // no dates yet: not over

    const today = day(new Date().toISOString());
    const yesterday = day(past(1));
    await saveEvent(event.id, { startDate: yesterday, endDate: today });
    expect(await isShown(ad)).toBe(true);
    await saveEvent(event.id, { startDate: yesterday, endDate: yesterday });
    expect(await isShown(ad)).toBe(false);
    await saveEvent(event.id, { startDate: yesterday }); // a first day alone is the whole event
    expect(await isShown(ad)).toBe(false);
    await saveEvent(event.id, { startDate: today });
    expect(await isShown(ad)).toBe(true);
    await saveEvent(event.id, { isVisible: false });
    expect(await isShown(ad)).toBe(false);
  });

  it("still follows the ad's own switch and dates", async () => {
    const event = await addEvent({ isConfirmed: true });
    await saveAd(ad, { eventId: event.id, startsAt: future(1) });
    expect(await isShown(ad)).toBe(false);
    await saveAd(ad, { startsAt: null, isVisible: false });
    expect(await isShown(ad)).toBe(false);
    await saveAd(ad, { isVisible: true });
    expect(await isShown(ad)).toBe(true);
  });

  it('stays off when its event is deleted, until it is untied', async () => {
    const event = await addEvent({ isConfirmed: true });
    await saveAd(ad, { eventId: event.id });
    expect(await isShown(ad)).toBe(true);
    await http.delete(`/admin/events/${event.id}`).set(asStaff).expect(200);
    expect(await isShown(ad)).toBe(false);
    expect((await saveAd(ad, { headline: 'See you there' })).event_id).toBe(event.id);

    expect((await saveAd(ad, { eventId: null })).event_id).toBeNull();
    expect(await isShown(ad)).toBe(true);
    // an event that is gone cannot be picked again
    await http
      .put(`/admin/homepage/slides/${ad}`)
      .set(asStaff)
      .send({ eventId: event.id })
      .expect(404, { success: false, error: 'Event not found.' });
    await http
      .post('/admin/homepage/slides')
      .set(asStaff)
      .send({ headline: 'Another', eventId: event.id })
      .expect(404);
  });
});
