import { describe, expect, it } from 'vitest';
import { ANNOUNCEMENT_MAX_TEXT } from './announcement.js';
import { shopperLayout, storefrontLayout } from './layout.js';
import { SPONSOR_MAX_TEXT, sponsor } from './sponsor.js';

const good = { text: 'Sponsor of Example Con', allowed: true };

describe('sponsor', () => {
  it('is none when nothing, null or blank text is sent, ticked or not', () => {
    expect(sponsor(undefined)).toBeNull();
    expect(sponsor(null)).toBeNull();
    expect(sponsor({ text: '  ', allowed: false })).toBeNull();
    expect(storefrontLayout({}).sponsor).toBeNull();
  });

  it('keeps a full badge, with times stored as ISO', () => {
    expect(
      sponsor({
        text: ' Sponsor of\nExample Con ',
        link: 'https://example.com/con',
        startsAt: '2027-05-01T00:00:00-06:00',
        endsAt: '2027-05-23',
        allowed: true,
      }),
    ).toEqual({
      text: 'Sponsor of Example Con',
      link: 'https://example.com/con',
      startsAt: '2027-05-01T06:00:00.000Z',
      endsAt: '2027-05-24T06:00:00.000Z', // a date alone runs to the end of that day in Calgary
      allowed: true,
    });
    expect(sponsor(good)).toEqual({ ...good, link: null, startsAt: null, endsAt: null });
  });

  it('refuses a badge without the "allowed by the event" tick', () => {
    for (const allowed of [undefined, null, false, 'true', 1])
      expect(() => sponsor({ ...good, allowed }), String(allowed)).toThrow(/event has allowed/);
  });

  it('refuses markup, long text and anything that is not a badge', () => {
    expect(() => sponsor({ ...good, text: '<b>Sponsor</b>' })).toThrow(/< or >/);
    expect(() => sponsor({ ...good, text: 'a'.repeat(SPONSOR_MAX_TEXT + 1) })).toThrow(/at most/);
    expect(sponsor({ ...good, text: 'a'.repeat(SPONSOR_MAX_TEXT) })?.text).toHaveLength(
      SPONSOR_MAX_TEXT,
    );
    expect(() => sponsor({ ...good, text: 42 })).toThrow(/Invalid sponsor/);
    expect(() => sponsor('Example Con')).toThrow(/Invalid sponsor/);
    expect(() => sponsor([good])).toThrow(/Invalid sponsor/);
  });

  it('takes a site path or an https address as the link, and nothing else', () => {
    expect(sponsor({ ...good, link: '/events' })?.link).toBe('/events');
    for (const link of ['javascript:alert(1)', 'http://example.com', '//evil.example', 'events'])
      expect(() => sponsor({ ...good, link }), link).toThrow(/link/);
  });

  it('refuses an end at or before the start, and bad times', () => {
    const startsAt = '2027-05-01T06:00:00Z';
    expect(() => sponsor({ ...good, startsAt, endsAt: startsAt })).toThrow(/after the start/);
    expect(() => sponsor({ ...good, startsAt, endsAt: '2027-04-30T06:00:00Z' })).toThrow(
      /after the start/,
    );
    expect(() => sponsor({ ...good, endsAt: 'soon' })).toThrow(/sponsor end/);
  });

  it('comes out the same when checked again (what is stored is read back through it)', () => {
    const once = storefrontLayout({ sponsor: { ...good, link: '/events', endsAt: '2027-05-23' } });
    expect(storefrontLayout(once)).toEqual(once);
  });
});

describe('shopperLayout with a stored sponsor', () => {
  const news = { text: 'Closed Dec 24-28' };
  const badNews = { text: 'x'.repeat(ANNOUNCEMENT_MAX_TEXT + 1) };
  // as if saved before the tick was asked for
  const badSponsor = { text: good.text };

  it('drops a badge the rules no longer take, and keeps the announcement and the rest', () => {
    const stored = { columns: 3, announcement: news, sponsor: badSponsor };
    expect(() => storefrontLayout(stored)).toThrow();
    const layout = shopperLayout(stored);
    expect(layout.sponsor).toBeNull();
    expect(layout.announcement?.text).toBe(news.text);
    expect(layout.columns).toBe(3);
  });

  it('keeps the badge when only the announcement is refused, and drops both when both are', () => {
    const one = shopperLayout({ announcement: badNews, sponsor: good });
    expect(one.announcement).toBeNull();
    expect(one.sponsor?.text).toBe(good.text);
    expect(shopperLayout({ announcement: badNews, sponsor: badSponsor })).toMatchObject({
      announcement: null,
      sponsor: null,
    });
  });

  it('still refuses a layout that is wrong elsewhere', () => {
    expect(() => shopperLayout({ columns: 9, sponsor: badSponsor })).toThrow();
    expect(() => shopperLayout([])).toThrow();
  });
});
