import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { StorefrontProductRow } from '../../database/rows.js';
import { EmailService, unsubscribeHeaders } from './email.service.js';
import { emailLayout } from './layout.js';
import { layoutMedium, tagEmailLinks } from './utm.js';

const SITE = 'https://spinhobby.com';
const hrefs = (html: string) =>
  [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));

describe('tagEmailLinks', () => {
  it('tags links to the website with the email kind, keeping their path, query and fragment', () => {
    const html = tagEmailLinks(
      `<a href="${SITE}/order-status?order=42">a</a> <a href="${SITE}/product/fig1/miku#reviews">b</a> <a href="${SITE}">c</a>`,
      SITE,
      'order',
    );
    expect(hrefs(html)).toEqual([
      `${SITE}/order-status?order=42&utm_source=email&utm_medium=order`,
      `${SITE}/product/fig1/miku?utm_source=email&utm_medium=order#reviews`,
      `${SITE}/?utm_source=email&utm_medium=order`,
    ]);
    expect(html).toContain('order=42&amp;utm_source=email'); // still escaped for the HTML attribute
  });

  it('leaves links elsewhere, stop links, pictures and already-tagged links alone', () => {
    const html =
      `<a href="https://api.spinhobby.com/reminders/stop?token=x">stop</a>` +
      `<a href="${SITE}/follows/stop?token=y">stop</a>` +
      `<a href="https://discord.gg/abc">discord</a>` +
      `<a href="${SITE}/sale?utm_source=newsletter">sale</a>` +
      `<img src="${SITE}/assets/mascot/clover.png">` +
      `<a href="mailto:shop@spinhobby.com">mail</a>`;
    expect(tagEmailLinks(html, SITE, 'reminder')).toBe(html);
  });

  it("gives the layout's logo and footer links the body's own medium, or else the kind of email", () => {
    const body = tagEmailLinks(`<a href="${SITE}/cart">cart</a>`, SITE, 'reminder');
    expect(layoutMedium(body, 'news')).toBe('reminder');
    expect(layoutMedium('<p>Your code is 123456</p>', 'code')).toBe('account');
    expect(layoutMedium(`<a href="${SITE}/order-status?order=1">status</a>`, 'order')).toBe(
      'order',
    );
    // the pass deliver() makes on the finished page: every link to the website is tagged once, the mailto left alone
    const page = emailLayout({
      body,
      preheader: '',
      site: SITE,
      supportEmail: 'shop@spinhobby.com',
    });
    const links = hrefs(tagEmailLinks(page, SITE, layoutMedium(body, 'news')));
    const toSite = links.filter((h) => h.startsWith(SITE));
    expect(toSite.length).toBeGreaterThanOrEqual(3); // logo, the body's link, footer
    for (const h of toSite) {
      expect(new URL(h).searchParams.getAll('utm_source')).toEqual(['email']);
      expect(new URL(h).searchParams.getAll('utm_medium')).toEqual(['reminder']);
    }
    expect(links).toContain('mailto:shop@spinhobby.com');
  });
});

describe('pre-order news: the order-by day', () => {
  it('prints the calendar day the admin typed, stored as 00:00 UTC, not the evening before in Calgary', () => {
    const html = new EmailService().preorderNewsHtml(
      [
        {
          id: 'FIG1',
          name: 'Miku Figure',
          images: [],
          price_cents: 5000,
          currency: 'CAD',
          order_by_date: '2026-12-22T00:00:00.000Z',
        } as unknown as StorefrontProductRow,
      ],
      [{ kind: 'all', name: 'all', token: randomUUID() }],
    );
    expect(html).toContain('order by Dec 22');
    expect(html).not.toContain('Dec 21');
  });
});

describe('links in the shop emails', () => {
  const email = new EmailService();
  const product = {
    id: 'FIG1',
    name: 'Miku Figure',
    images: [],
    price_cents: 5000,
    currency: 'CAD',
  } as unknown as StorefrontProductRow;

  it('cart reminder: the restore link opens the same cart, tagged; the stop link and its headers are unchanged', () => {
    const token = randomUUID();
    const html = email.cartReminderHtml([{ product, quantity: 1 }], token);
    const links = hrefs(html);
    const restore = new URL(links.find((l) => l.includes('/checkout'))!);
    expect(restore.searchParams.get('restore')).toBe(token);
    expect(restore.searchParams.get('utm_source')).toBe('email');
    expect(restore.searchParams.get('utm_medium')).toBe('reminder');
    const stop = links.find((l) => l.includes('/reminders/stop'))!;
    expect(stop).toMatch(new RegExp(`/reminders/stop\\?token=${token}$`));
    expect(unsubscribeHeaders(html)?.['List-Unsubscribe']).toBe(`<${stop}>`);
    expect(links.find((l) => l.includes('/product/'))).toContain('utm_medium=reminder');
  });

  it('shipped without a tracking page: the order-status link still names the order', () => {
    const status = new URL(
      hrefs(email.shippedHtml(42, null, 'ABC123')).find((l) => l.includes('/order-status'))!,
    );
    expect(status.pathname).toBe('/order-status');
    expect(status.searchParams.get('order')).toBe('42');
    expect(status.searchParams.get('utm_medium')).toBe('shipped');
  });

  it('shipped with a carrier: the tracking link goes to the carrier untouched', () => {
    const links = hrefs(email.shippedHtml(42, 'Canada Post', '1234567890123456'));
    expect(links.some((l) => l.includes('utm_'))).toBe(false);
  });

  it.each([
    ['welcome', () => email.welcomeEmail('Hana').html],
    ['win_back', () => email.winBackHtml([product], randomUUID())],
    [
      'preorder_news',
      () => email.preorderNewsHtml([product], [{ kind: 'all', name: 'all', token: randomUUID() }]),
    ],
    [
      'arrival_news',
      () =>
        email.arrivalNewsHtml([product], 0, [{ name: 'Taito', token: randomUUID() }], randomUUID()),
    ],
    ['restock', () => email.restockHtml('Miku Figure', product)],
    ['request', () => email.requestAnswerHtml('Miku Figure', true, null, product)],
    [
      'review',
      () =>
        email.reviewRequestHtml(42, [{ id: 'FIG1', name: 'Miku', imageUrl: null }], randomUUID()),
    ],
  ])('%s: every website link carries utm_medium=%s, stop links none', (medium, build) => {
    const links = hrefs(build());
    const shop = links.filter((l) => l.startsWith(SITE));
    expect(shop.length).toBeGreaterThan(0);
    for (const l of shop) {
      expect(new URL(l).searchParams.get('utm_source')).toBe('email');
      expect(new URL(l).searchParams.get('utm_medium')).toBe(medium);
    }
    for (const l of links.filter((l) => l.includes('/stop?'))) expect(l).not.toContain('utm_');
  });
});
