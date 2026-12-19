import { describe, expect, it } from 'vitest';
import { ANNOUNCEMENT_MAX_TEXT, announcement } from './announcement.js';
import { shopperLayout, storefrontLayout } from './layout.js';

describe('announcement', () => {
  it('is none when nothing, null or blank text is sent', () => {
    expect(announcement(undefined)).toBeNull();
    expect(announcement(null)).toBeNull();
    expect(announcement({ text: '   ', link: '/sale' })).toBeNull();
    expect(storefrontLayout({}).announcement).toBeNull();
  });

  it('drops direction overrides, and takes invisible-only text as blank', () => {
    expect(announcement({ text: 'Sale \u202egnirts' })?.text).toBe('Sale gnirts');
    expect(announcement({ text: '\u200b\u200b' })).toBeNull();
    expect(announcement({ text: '\u00a0\u00a0' })).toBeNull();
  });

  it('keeps a full announcement, with times stored as ISO', () => {
    expect(
      announcement({
        text: '  Order by Dec 22 with Express\nfor Christmas  ',
        link: '/sale',
        startsAt: '2026-12-18T07:00:00-06:00',
        endsAt: '2026-12-22T23:59:00-06:00',
        countdown: true,
      }),
    ).toEqual({
      text: 'Order by Dec 22 with Express for Christmas',
      link: '/sale',
      startsAt: '2026-12-18T13:00:00.000Z',
      endsAt: '2026-12-23T05:59:00.000Z',
      countdown: true,
    });
    expect(announcement({ text: 'Closed Dec 24-28' })).toEqual({
      text: 'Closed Dec 24-28',
      link: null,
      startsAt: null,
      endsAt: null,
      countdown: false,
    });
  });

  it('refuses markup and text that is too long', () => {
    expect(() => announcement({ text: '<b>Sale</b>' })).toThrow(/< or >/);
    expect(() => announcement({ text: 'a'.repeat(ANNOUNCEMENT_MAX_TEXT + 1) })).toThrow(/at most/);
    expect(announcement({ text: 'a'.repeat(ANNOUNCEMENT_MAX_TEXT) })?.text).toHaveLength(
      ANNOUNCEMENT_MAX_TEXT,
    );
    expect(() => announcement({ text: 42 })).toThrow();
    expect(() => announcement('Sale')).toThrow();
  });

  it('takes a site path or an https address as the link, and nothing else', () => {
    expect(announcement({ text: 'x', link: '/products?group=sale' })?.link).toBe(
      '/products?group=sale',
    );
    expect(announcement({ text: 'x', link: 'https://example.com/a' })?.link).toBe(
      'https://example.com/a',
    );
    expect(announcement({ text: 'x', link: '' })?.link).toBeNull();
    for (const link of [
      'javascript:alert(1)',
      ' JavaScript:alert(1)',
      'data:text/html,hi',
      'http://example.com',
      '//evil.example',
      '/\\evil.example',
      'https://user:pw@example.com',
      '/sale page',
      'sale',
      42,
    ])
      expect(() => announcement({ text: 'x', link }), String(link)).toThrow();
  });

  it('an end sent as a date alone runs to the end of that day in Calgary, so one day alone is a whole day', () => {
    expect(announcement({ text: 'x', startsAt: '2026-12-24', endsAt: '2026-12-24' })).toMatchObject(
      {
        startsAt: '2026-12-24T06:00:00.000Z',
        endsAt: '2026-12-25T06:00:00.000Z',
      },
    );
  });

  it('refuses an end at or before the start, bad times, and a countdown with no end', () => {
    expect(() =>
      announcement({
        text: 'x',
        startsAt: '2026-12-22T00:00:00Z',
        endsAt: '2026-12-21T00:00:00Z',
      }),
    ).toThrow(/after the start/);
    expect(() =>
      announcement({
        text: 'x',
        startsAt: '2026-12-22T00:00:00Z',
        endsAt: '2026-12-22T00:00:00Z',
      }),
    ).toThrow(/after the start/);
    expect(() => announcement({ text: 'x', endsAt: 'soon' })).toThrow();
    expect(() => announcement({ text: 'x', countdown: true })).toThrow(/needs an end/);
    expect(() =>
      announcement({ text: 'x', endsAt: '2026-12-22T00:00:00Z', countdown: 'yes' }),
    ).toThrow();
  });

  it('comes out the same when checked again (what is stored is read back through it)', () => {
    const once = storefrontLayout({
      announcement: {
        text: 'Boxing Week: up to 30% off until Jan 3',
        link: '/sale',
        endsAt: '2027-01-04T06:59:00.000Z',
        countdown: true,
      },
    });
    expect(storefrontLayout(once)).toEqual(once);
  });
});

describe('shopperLayout with a stored announcement', () => {
  it('drops an announcement the rules no longer take, instead of failing the storefront', () => {
    // as if saved before a rule was tightened: too long for today's limit
    const stored = { columns: 3, announcement: { text: 'x'.repeat(ANNOUNCEMENT_MAX_TEXT + 1) } };
    expect(() => storefrontLayout(stored)).toThrow();
    const layout = shopperLayout(stored);
    expect(layout.announcement).toBeNull();
    expect(layout.columns).toBe(3);
  });

  it('keeps a good announcement, and still refuses a layout that is wrong elsewhere', () => {
    const good = { announcement: { text: 'Order by Dec 22 with Express', link: '/shipping' } };
    expect(shopperLayout(good).announcement?.text).toBe('Order by Dec 22 with Express');
    expect(() => shopperLayout({ columns: 9, announcement: { text: '<b>' } })).toThrow();
    expect(() => shopperLayout('grid')).toThrow();
  });
});
