import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import { escapeHtml as escape } from '../../common/html.js';
import { moneyText } from '../../common/money.js';
import type { OrderItemRow, OrderRow, StorefrontProductRow } from '../../database/rows.js';
import { slugify } from '../../modules/catalog/slug.js';
import { formatShopTime, SHOP_TIME_LABEL } from '../../common/shop-time.js';
import { shownPrice } from '../../modules/sales/live-sales.js';
import { isPickup, type OrderDeliveryColumns } from '../../modules/orders/delivery.js';
import {
  discordUrl,
  instagramUrl,
  port,
  publicApiUrl,
  renderExternalUrl,
  rewardsAllowed,
  storefrontUrl,
} from '../../config/app.config.js';
import { ownerEmails, staffEmails } from '../../config/auth.config.js';
import {
  emailAllowlist,
  emailAllowlistOn,
  emailQueueIntervalMinutes,
  fromEmail,
  mailpitUrl,
  mailTransport,
  resendApiKey,
  shopMailingAddress,
  supportEmail,
} from '../../config/email.config.js';
import { EmailQuotaService, type EmailKind } from './email-quota.service.js';
import { describeAnswer, refusalOf, type ResendAnswer } from './resend-answer.js';
import { EMAIL_COLORS, emailButton, emailLayout, trackingUrl } from './layout.js';
import { layoutMedium, tagEmailLinks, type EmailMedium } from './utm.js';

/** A link to the website's order-status page with the order number filled in (the shopper adds their email there). */
const statusLink = (orderId: number) =>
  emailButton(
    `${storefrontUrl().replace(/\/$/, '')}/order-status?order=${orderId}`,
    'Check your order status',
  );
/** The inbox preview line: the email's first words, without the markup. */
const preheaderOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
const site = () => storefrontUrl().replace(/\/$/, '');
/** Plain text from the owner or a buyer (pickup instructions, a gift note, news), escaped, its line breaks kept. */
export const multiline = (text: string) => escape(text).replace(/\n/g, '<br>');
/** The owner's pickup instructions as a boxed paragraph (nothing when there are none). */
const pickupBox = (instructions: string | null | undefined) =>
  instructions
    ? `<div style="margin:0 0 18px;padding:14px 16px;border-radius:12px;background:${EMAIL_COLORS.bg}"><p style="margin:0 0 6px"><strong>How pickup works</strong></p><p style="margin:0">${multiline(instructions)}</p></div>`
    : '';
/** An order's items in an email to the shop: each name with its quantity. */
const itemRows = (items: Pick<OrderItemRow, 'name' | 'quantity'>[]) =>
  items
    .map(
      (i) =>
        `<tr><td style="padding:4px 12px 4px 0">${escape(i.name)}</td>` +
        `<td style="padding:4px 0;white-space:nowrap">× ${escape(i.quantity)}</td></tr>`,
    )
    .join('');
/** The email's links to the website, tagged with utm_source=email and the kind of email (see utm.ts). */
const tagged = (medium: EmailMedium, html: string) => tagEmailLinks(html, site(), medium);
/**
 * Official mascot art for emails, centred: the web copies in the website's public/assets/mascot (originals in
 * SpinHobby/official-assets). Official art only, never generated pictures.
 */
const mascotImage = (file: string, alt: string, width: number) =>
  `<img src="${site()}/assets/mascot/${file}" alt="${alt}" width="${width}" style="display:block;margin:0 auto 12px;width:${width}px;height:auto;border:0">`;
/**
 * A small hand-drawn sparkle or heart cut from Aidi's clover drawing (website public/assets/mascot), used inline as a
 * bullet or divider instead of emoji: `height` in px, the width follows.
 */
const doodle = (file: 'sparkle' | 'sparkle-small' | 'heart-pink' | 'heart-red', height: number) =>
  `<img src="${site()}/assets/mascot/${file}.png" alt="" height="${height}" style="height:${height}px;width:auto;border:0;vertical-align:middle;display:inline-block">`;
/** Aidi's sparkle · heart · sparkle, centred: a soft divider under a heading or greeting. */
const doodleDivider = () =>
  `<p style="margin:0 0 6px;text-align:center">${doodle('sparkle', 18)}&nbsp;&nbsp;${doodle('heart-pink', 16)}&nbsp;&nbsp;${doodle('sparkle-small', 18)}</p>`;
/** One round Discord or Instagram icon with its name under it, linked (icons in the website's public/assets/email). */
const socialIcon = (href: string, icon: string, label: string) =>
  `<td style="padding:0 14px;text-align:center;vertical-align:top">` +
  `<a href="${escape(href)}" style="text-decoration:none;color:${EMAIL_COLORS.primary};font-weight:700;font-size:13px">` +
  `<img src="${site()}/assets/email/${icon}.png" alt="${label}" width="48" height="48" style="display:block;margin:0 auto 6px;width:48px;height:48px;border:0">${label}</a></td>`;
/** "Join our community": the Discord and Instagram invites with their icons, in a soft box (welcome and order emails). */
const communityBox = () =>
  `<div style="margin:22px 0;padding:18px;border-radius:12px;background:${EMAIL_COLORS.bg};border:1px solid ${EMAIL_COLORS.border};text-align:center">` +
  `<p style="margin:0 0 4px;font-weight:700;font-size:18px">${doodle('heart-red', 18)}&nbsp; Join our community &nbsp;${doodle('heart-pink', 18)}</p>` +
  `<p style="margin:0 0 14px;font-size:14px;color:${EMAIL_COLORS.text}">Shelf photos, restock news and con meetups on Discord. New arrivals and moments from the shop on Instagram.</p>` +
  `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="border-collapse:collapse;margin:0 auto"><tr>` +
  socialIcon(discordUrl(), 'discord', 'Discord') +
  socialIcon(instagramUrl(), 'instagram', 'Instagram') +
  `</tr></table>` +
  `</div>`;
const COUNTRY_NAMES: Record<string, string> = { CA: 'Canada', US: 'United States' };
/** Which refund email: Cancel order's, a refund that completes the order's, or a part. */
export type RefundEmailKind = 'cancelled' | 'full' | 'part';
/** Where a stop link lands: a small page on the API itself (works even if the website is down). */
export const api = () =>
  (publicApiUrl() ?? renderExternalUrl() ?? `http://localhost:${port()}`).replace(/\/$/, '');
const productUrl = (p: Pick<StorefrontProductRow, 'id' | 'name'>) => {
  const slug = slugify(p.name);
  return `${site()}/product/${encodeURIComponent(p.id.toLowerCase())}${slug ? `/${slug}` : ''}`;
};
/**
 * One product as an email row: picture, name (linked) and price. The price is the one the shop shows right now (shownPrice, the call
 * that prices the catalog and the product page), so a restock alert or a cart reminder sent during a sale quotes the sale price.
 */
export const productRow = (p: StorefrontProductRow, quantity?: number, href = productUrl(p)) =>
  `<tr><td style="padding:6px 12px 6px 0">${p.images?.[0] ? `<img src="${escape(p.images[0])}" alt="" width="64" height="64" style="object-fit:contain">` : ''}</td>` +
  `<td style="padding:6px 0"><a href="${escape(href)}">${escape(p.name)}</a>${quantity && quantity > 1 ? ` × ${quantity}` : ''}<br>${moneyText(shownPrice(p).priceCents)} ${escape(p.currency || 'CAD')}</td></tr>`;
/** Every email a shopper opted in to says who sent it and why (Canada's anti-spam law). */
const optInFooter = (why: string, stopUrl: string, stopText: string) =>
  `<p style="font-size:12px">${why} <a href="${escape(stopUrl)}">${stopText}</a>. ${senderLine()}</p>`;
/** Who sent it and where they are: the shop's name, its mailing address when one is set, and its site. */
export const senderLine = () =>
  `Spin Hobby, ${escape(shopMailingAddress() || 'Canada')} · ${escape(site())}`;

/**
 * The headers that let a mail app show its own "Unsubscribe" button for an email with a stop link (Gmail and Yahoo expect them on
 * anything a shopper opted in to): the email's first stop link, which also answers a POST with nothing to confirm (one click). None
 * for an email with no stop link (orders, codes).
 */
export function unsubscribeHeaders(html: string): Record<string, string> | undefined {
  const m =
    /https?:\/\/[^"'\s<>]+\/(?:reminders|follows|arrival-follows|reviews|win-back|mailing-list)\/stop\?token=[0-9a-f-]{36}/i.exec(
      html.replace(/&amp;/g, '&'),
    );
  return m
    ? { 'List-Unsubscribe': `<${m[0]}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
    : undefined;
}

/** "Spin Hobby <shop@x.com>" or "shop@x.com" as Mailpit's { Name, Email }. */
export function addressParts(value: string) {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(value);
  return m
    ? { Name: m[1].replace(/^"|"$/g, ''), Email: m[2].trim() }
    : { Name: '', Email: value.trim() };
}

/**
 * Addresses that can never receive mail (RFC 2606 reserved names): the sample shoppers (@spinhobby.test). Sending
 * to them through Resend only bounces and hurts the shop's sender reputation, so they never leave (Mailpit still shows them locally).
 */
const UNDELIVERABLE = /\.(test|example|invalid|localhost)$/;

/** May real email reach this address? Yes, unless it is a made-up sample address, or EMAIL_ALLOWLIST is set and doesn't name it. */
export function mayEmail(to: string) {
  const address = to.trim().toLowerCase();
  if (UNDELIVERABLE.test(address)) return false;
  if (!emailAllowlistOn()) return true;
  const domain = address.slice(address.lastIndexOf('@'));
  const allowed = [...emailAllowlist(), ...ownerEmails(), ...staffEmails()].map((e) =>
    e.toLowerCase(),
  );
  return allowed.includes(address) || allowed.includes(domain);
}

/** Hides most of an address for logs: "ha***@example.com". */
const masked = (to: string) => to.replace(/^(.{0,2})[^@]*/, '$1***');

/**
 * Transactional email: order confirmations, shipping and refund notices, sign-up codes and restock alerts. Sent through Resend, or
 * to a Mailpit inbox on this computer when MAIL_TRANSPORT=mailpit (see config/email.config.ts and docs/EMAIL.md).
 */
@Injectable()
export class EmailService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmailService.name);
  private timer?: NodeJS.Timeout;
  private draining: Promise<number> | null = null;

  /** `quota` counts sends and queues what would go over Resend's limits; without it (unit tests) every email goes at once. */
  constructor(@Optional() private readonly quota?: EmailQuotaService) {}

  get configured() {
    return mailTransport() !== 'off';
  }

  onModuleInit() {
    const minutes = emailQueueIntervalMinutes();
    if (!this.quota || !minutes) return;
    this.timer = setInterval(() => void this.drain().catch(() => undefined), minutes * 60_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** `kind` is always said, never assumed: it decides who waits near the limit. Sends now, or queues it (near Resend's limit, or an order email while Resend is down or refuses the shop): true either way; false when it could not be sent or queued. */
  async send(to: string, subject: string, html: string, kind: EmailKind): Promise<boolean> {
    return (await this.deliver(to, subject, html, kind)) !== 'failed';
  }

  /**
   * Sends an email, or holds it in the queue when Resend's daily or monthly limit is near (news waits first, at 80% of the
   * limit; codes and order emails go until the limit itself). Queued emails go out later, most important first (`drain`).
   * With `queue: false` nothing is ever queued: where it would be, the answer is 'no-room' and the email is not kept (for an email
   * that must be checked again before it goes, such as the win-back email).
   * An order email that may be queued also waits there when Resend is down (5xx), gives no answer or does not take email from the
   * shop (the key or the sending domain), so a receipt is not lost to an outage or a wrong setting. A sign-up code does
   * not: the customer asks for a new one, and an old one arriving late would only confuse.
   * With `waitOnOutage` (and `queue: false`) a 5xx answers 'down' instead of 'failed', for a caller that tries again in a later round.
   * `idempotencyKey` names this one email to Resend, which for a day does not send a second email with the same key.
   * `replyTo`: who gets the answer when someone presses Reply, if not the shop (a contact form message); it is kept in the queue too.
   */
  async deliver(
    to: string,
    subject: string,
    html: string,
    kind: EmailKind,
    options: {
      queue?: boolean;
      waitOnOutage?: boolean;
      idempotencyKey?: string;
      replyTo?: string;
    } = {},
  ): Promise<'sent' | 'queued' | 'failed' | 'no-room' | 'down'> {
    const queue = options.queue ?? true;
    const { replyTo } = options;
    const transport = mailTransport();
    if (transport === 'off')
      throw new AppError('Email is not configured (RESEND_API_KEY, FROM_EMAIL).', 503);
    const page = this.page(html, kind);
    if (transport === 'mailpit')
      return (await this.toMailpit(to, subject, page, replyTo)) ? 'sent' : 'failed';
    if (!mayEmail(to)) {
      // a made-up sample address, or not on EMAIL_ALLOWLIST when that is set
      this.logger.log(
        `Held back "${subject}" to ${masked(to)}: sample address or not on EMAIL_ALLOWLIST.`,
      );
      return 'sent';
    }
    if (this.quota && (await this.quota.room(kind)) <= 0) {
      if (!queue) return 'no-room';
      await this.quota.enqueue(to, subject, page, kind, undefined, options.idempotencyKey, replyTo);
      this.logger.warn(`Resend limit reached: "${subject}" to ${masked(to)} waits in the queue.`);
      return 'queued';
    }
    const keepOnOutage = queue && kind === 'order' && Boolean(this.quota);
    // the first try and the ones from the queue share one key: an email whose answer was lost is not sent twice
    const key = options.idempotencyKey ?? (keepOnOutage ? randomUUID() : undefined);
    let answer: ResendAnswer;
    let problem = '';
    try {
      answer = await this.toResend(to, subject, page, { idempotencyKey: key, replyTo });
    } catch (e) {
      if (!keepOnOutage) throw e;
      answer = { status: 0 }; // no answer (a timeout or the network)
      problem = `No answer from Resend: ${e instanceof Error ? e.message : String(e)}`;
    }
    const { status } = answer;
    if (status === 200) {
      await this.quota?.count();
      return 'sent';
    }
    // 429: Resend's own limit (rate or quota): keep it for later instead of losing it
    if (status === 429 && this.quota) {
      if (!queue) return 'no-room';
      await this.quota.enqueue(to, subject, page, kind, 'Resend 429', key, replyTo);
      return 'queued';
    }
    const shopRefused = refusalOf(answer) === 'account';
    if (keepOnOutage && (status === 0 || status >= 500 || shopRefused)) {
      const error = problem || describeAnswer(answer);
      await this.quota!.enqueue(to, subject, page, kind, error, key, replyTo);
      this.logger.warn(
        `${shopRefused ? `Resend does not take email from this shop (${error})` : 'Resend is not answering'}: "${subject}" to ${masked(to)} waits in the queue.`,
      );
      return 'queued';
    }
    if (!queue && options.waitOnOutage && status >= 500) return 'down';
    return 'failed';
  }

  /** The whole email around a body, as it is sent: the shop's frame, with every link to the website tagged. */
  page(html: string, kind: EmailKind) {
    // the last pass of tagging: links the template tagged keep their medium; the logo, the footer and any untagged link get one too
    return tagEmailLinks(
      emailLayout({
        body: html,
        preheader: preheaderOf(html),
        site: site(),
        supportEmail: supportEmail(),
      }),
      site(),
      layoutMedium(html, kind),
    );
  }

  /** Would real email to this address be held back (`mayEmail`)? The local inbox takes every address. */
  heldBack(to: string) {
    return this.limited && !mayEmail(to);
  }

  /** Whether Resend's limits apply here (not to the local inbox). */
  get limited() {
    return mailTransport() === 'resend';
  }

  /** Would an email of this kind wait in the queue right now (Resend's limit reached)? */
  async willQueue(kind: EmailKind) {
    return (
      Boolean(this.quota) && mailTransport() === 'resend' && (await this.quota!.room(kind)) <= 0
    );
  }

  /** Sends waiting emails while there is room, most important and oldest first. Returns how many went. */
  drain(): Promise<number> {
    if (!this.quota || mailTransport() !== 'resend') return Promise.resolve(0);
    this.draining ??= this.drainOnce().finally(() => (this.draining = null));
    return this.draining;
  }

  private async drainOnce() {
    const quota = this.quota!;
    const room = Math.min(50, await quota.room('code'));
    const batch = room > 0 ? await quota.claim(room) : [];
    let sent = 0;
    for (const [i, e] of batch.entries()) {
      if ((await quota.room(e.kind)) <= 0) {
        await quota.release([e.id]);
        continue;
      }
      const key = e.idempotency_key ?? `email-queue-${e.id}`;
      const answer = await this.toResend(e.to_email, e.subject, e.html, {
        idempotencyKey: key,
        replyTo: e.reply_to ?? undefined,
      }).catch((error: unknown): ResendAnswer => ({
        status: 0,
        message: error instanceof Error ? error.message : String(error),
      }));
      if (answer.status === 200) {
        await quota.count();
        await quota.markSent(e.id);
        sent++;
        continue;
      }
      const error = describeAnswer(answer);
      const refusal = refusalOf(answer);
      if (refusal === 'wait' || refusal === 'account') {
        // nothing is wrong with this email: keep it and the rest as they are, and try again next round
        await quota.release([e.id], error);
        await quota.release(batch.slice(i + 1).map((rest) => rest.id));
        if (refusal === 'account')
          this.logger.warn(
            `Resend does not take email from this shop (${error}): the queue waits.`,
          );
        break;
      }
      if (refusal === 'email') await quota.markRefused(e.id, error);
      else await quota.markFailed(e.id, error);
    }
    if (sent) this.logger.log(`Sent ${sent} waiting email(s).`);
    return sent;
  }

  /** One email through Resend's API: the HTTP status (200 = accepted), and what it says when it refuses. */
  private async toResend(
    to: string,
    subject: string,
    page: string,
    { idempotencyKey, replyTo }: { idempotencyKey?: string; replyTo?: string } = {},
  ): Promise<ResendAnswer> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey()}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
      },
      body: JSON.stringify({
        from: fromEmail(),
        to: [to],
        reply_to: replyTo ?? supportEmail(), // "reply to this email" reaches the shop even when From is a no-reply address
        subject,
        html: page,
        // (an email with a stop link carries the headers for the mail app's own Unsubscribe button)
        // never for a message from the contact form: a stop link in its text is only text
        headers: replyTo ? undefined : unsubscribeHeaders(page),
      }),
      signal: AbortSignal.timeout(8_000), // a slow mail provider must never hold up the caller for long
    });
    if (res.ok) return { status: 200 };
    this.logger.warn(`Resend rejected an email to ${masked(to)}: ${res.status}`);
    const body = (await res.json().catch(() => null)) as {
      name?: unknown;
      message?: unknown;
    } | null;
    return {
      status: res.status,
      name: typeof body?.name === 'string' ? body.name : undefined,
      message: typeof body?.message === 'string' ? body.message : undefined,
    };
  }

  /** Local: drops the email into Mailpit's inbox (open MAILPIT_URL in a browser to read it). */
  private async toMailpit(to: string, subject: string, html: string, replyTo?: string) {
    try {
      const res = await fetch(`${mailpitUrl()}/api/v1/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          From: addressParts(fromEmail() ?? 'Spin Hobby <shop@spinhobby.test>'),
          To: [{ Email: to }],
          ReplyTo: [{ Email: replyTo ?? supportEmail() }],
          Subject: subject,
          HTML: html,
        }),
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) this.logger.warn(`Mailpit refused an email to ${to}: ${res.status}`);
      return res.ok;
    } catch {
      this.logger.warn(
        `Mailpit isn't running at ${mailpitUrl()}, so "${subject}" to ${to} was not delivered. Start it with: mailpit`,
      );
      return false;
    }
  }

  /**
   * A message from the website's contact form, to the shop itself. Everything the visitor typed is escaped, and a link in it stays text.
   * `order`: what they typed as their order number, and whether an order has it together with their email address.
   */
  contactHtml(message: {
    topic: string;
    name: string | null;
    email: string;
    text: string;
    order: { id: number; matches: boolean } | null;
    product: { id: string; name: string | null } | null;
  }) {
    const C = EMAIL_COLORS;
    const wrap = 'overflow-wrap:anywhere;word-break:break-word';
    const row = (label: string, value: string) =>
      `<tr><td style="padding:3px 12px 3px 0;vertical-align:top;white-space:nowrap;color:${C.muted}">${label}</td>` +
      `<td style="padding:3px 0;${wrap}">${value}</td></tr>`;
    const { order, product } = message;
    return (
      `<p><strong>${escape(message.topic)}</strong>, from the website's contact form.</p>` +
      `<table style="border-collapse:collapse">` +
      (message.name ? row('Name', escape(message.name)) : '') +
      row('Email', escape(message.email)) +
      (order
        ? row(
            'Order',
            order.matches
              ? `#${order.id}. The number and the email match.`
              : `#${order.id} was typed, but <strong>no order has this number with this email</strong>. Check who is asking before you share anything about an order.`,
          )
        : '') +
      (product
        ? row(
            'Product',
            product.name
              ? `<a href="${escape(productUrl({ id: product.id, name: product.name }))}">${escape(product.name)}</a>`
              : `${escape(product.id)} (not in the catalog)`,
          )
        : '') +
      `</table>` +
      `<div style="margin:16px 0;padding:14px 16px;border-radius:12px;background:${C.bg};${wrap}">${multiline(message.text)}</div>` +
      (order?.matches
        ? emailButton(`${site()}/admin#Orders/${order.id}`, `Open order #${order.id} in Admin`)
        : '') +
      `<p style="font-size:12px;color:${C.muted}">Press Reply to answer ${escape(message.email)}. They typed this address themselves, and nobody has checked that it is theirs.</p>`
    );
  }

  /** "It's back": the product's photo, name and price when it's on the shop, and a button straight to it. */
  restockHtml(productName: string, product?: StorefrontProductRow | null) {
    return tagged(
      'restock',
      `<p><strong>${escape(productName)}</strong> is back in stock at Spin Hobby. Restocks can sell out again quickly.</p>` +
        (product ? `<table style="border-collapse:collapse">${productRow(product)}</table>` : '') +
        emailButton(
          product ? productUrl(product) : site(),
          product ? 'View the product' : 'Shop now',
        ) +
        `<p style="font-size:12px">You asked us to tell you when this came back. This was a one-time alert.</p>`,
    );
  }

  /** The shop's answer to "Ask us to find one": found (the listing to buy and the shop's note), or not found. */
  requestAnswerHtml(
    productName: string,
    found: boolean,
    message: string | null,
    listing?: StorefrontProductRow | null,
    /** One is kept for this shopper (orders/item-holds.ts): the links' token and until when. */
    kept?: { token: string; until: string } | null,
  ) {
    const note = message ? `<p>${escape(message)}</p>` : '';
    if (!found)
      return tagged(
        'request',
        `<p>You asked us to find <strong>${escape(productName)}</strong>. We looked, and we could not find one this time.</p>` +
          note +
          emailButton(site(), "See what's new") +
          `<p style="font-size:12px">You asked us about this item on Spin Hobby. This is the only email about it.</p>`,
      );
    if (kept && listing) {
      // after the #, which browsers never send on: the token stays out of server logs
      const link = `${productUrl(listing)}#kept=${kept.token}`;
      const until = `${formatShopTime(kept.until, { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })}, ${SHOP_TIME_LABEL}`;
      return tagged(
        'request',
        `<p>You asked us to find <strong>${escape(productName)}</strong>. We have one, and we are keeping it for you until <strong>${escape(until)}</strong>.</p>` +
          note +
          `<table style="border-collapse:collapse">${productRow(listing, undefined, link)}</table>` +
          emailButton(link, 'Buy it now') +
          `<p>Use this button to buy it: to other shoppers it shows as not available. The link is only for you, so please do not share it.</p>` +
          `<p style="font-size:12px">After that time the first to check out gets it. You asked us about this item on Spin Hobby; this is the only email about it.</p>`,
      );
    }
    return tagged(
      'request',
      `<p>You asked us to find <strong>${escape(productName)}</strong>. We have one.</p>` +
        note +
        (listing ? `<table style="border-collapse:collapse">${productRow(listing)}</table>` : '') +
        emailButton(listing ? productUrl(listing) : site(), listing ? 'View it' : 'Shop now') +
        `<p style="font-size:12px">It is not held for you: the first to check out gets it. You asked us about this item on Spin Hobby; this is the only email about it.</p>`,
    );
  }

  /** "You left something in your cart": the items still for sale, a link that opens the same cart again, and a stop link. */
  cartReminderHtml(items: { product: StorefrontProductRow; quantity: number }[], token: string) {
    return tagged(
      'reminder',
      `<p>You left these in your Spin Hobby cart. They're still here, but popular items and pre-orders can go fast.</p>` +
        `<table style="border-collapse:collapse">${items.map((i) => productRow(i.product, i.quantity)).join('')}</table>` +
        emailButton(`${site()}/checkout?restore=${token}`, 'Finish checking out') +
        optInFooter(
          "You're getting this one reminder because you asked for it at checkout.",
          `${api()}/reminders/stop?token=${token}`,
          'Stop cart reminders',
        ),
    );
  }

  /**
   * "How is your order?": what was in an order that shipped a while ago, each item linked to its page's reviews, the order number
   * (a guest needs it to write one) and a stop link.
   */
  reviewRequestHtml(
    orderId: number,
    items: { id: string; name: string; imageUrl: string | null }[],
    token: string,
  ) {
    const row = (i: { id: string; name: string; imageUrl: string | null }) => {
      const slug = slugify(i.name);
      const url = `${site()}/product/${encodeURIComponent(i.id.toLowerCase())}${slug ? `/${slug}` : ''}#reviews`;
      return tagged(
        'review',
        `<tr><td style="padding:6px 12px 6px 0">${i.imageUrl ? `<img src="${escape(i.imageUrl)}" alt="" width="64" height="64" style="object-fit:contain">` : ''}</td>` +
          `<td style="padding:6px 0">${escape(i.name)}<br><a href="${escape(url)}">Write a review</a></td></tr>`,
      );
    };
    return (
      `<p>Your Spin Hobby order #${orderId} should be with you by now. We hope it arrived safely.</p>` +
      `<p>If you have a minute, tell other collectors what you think. A few honest lines help the next person decide, and help us choose what to bring in.</p>` +
      `<table style="border-collapse:collapse">${items.map(row).join('')}</table>` +
      `<p style="font-size:14px">Not signed in? Have your order number (#${orderId}) and this email address ready: the review form asks for both.</p>` +
      `<p style="font-size:14px">Something wrong with the order? Just reply to this email and we'll put it right.</p>` +
      optInFooter(
        "You're getting this once because you ordered from us.",
        `${api()}/reviews/stop?token=${token}`,
        'Stop emails like this',
      )
    );
  }

  /**
   * "New since your last order": a few things that came in since a shopper's last order and are in stock now, a link to everything
   * new and a stop link. No discount, no points: only what is on the shelf.
   */
  winBackHtml(products: StorefrontProductRow[], token: string) {
    return tagged(
      'win_back',
      `<p>It's been a while since your last Spin Hobby order, so here are a few things that came in since then and are in stock now.</p>` +
        `<table style="border-collapse:collapse">${products.map((p) => productRow(p)).join('')}</table>` +
        `<p>Most of what we sell is one of a kind, so what's here today may be gone next week.</p>` +
        emailButton(`${site()}/new-arrivals`, 'See everything new') +
        optInFooter(
          "You're getting this because you bought from Spin Hobby in the past two years. We send it at most once a year.",
          `${api()}/win-back/stop?token=${token}`,
          'Stop emails like this',
        ),
    );
  }

  /** New pre-orders from the series and makers someone follows; a stop link for each follow. */
  preorderNewsHtml(
    products: StorefrontProductRow[],
    follows: { kind: string; name: string; token: string }[],
  ) {
    const rows = products
      .map((p) => {
        // An order-by date is a calendar day, typed in the admin as YYYY-MM-DD and stored as 00:00 UTC on that day, so its
        // date part is the day (as the website's dayLabel shows it), not a shop-time conversion of the instant.
        const until = p.order_by_date
          ? ` · order by ${new Date(p.order_by_date).toLocaleDateString('en-CA', { timeZone: 'UTC', month: 'short', day: 'numeric' })}`
          : '';
        return productRow(p).replace('</td></tr>', `${until}</td></tr>`);
      })
      .join('');
    const stops = follows
      .map(
        (f) =>
          `<a href="${escape(`${api()}/follows/stop?token=${f.token}`)}">Stop news about ${escape(f.name)}</a>`,
      )
      .join(' · ');
    return tagged(
      'preorder_news',
      (follows.some((f) => f.kind === 'all')
        ? `<p>New pre-order${products.length === 1 ? '' : 's'} at Spin Hobby:</p>`
        : `<p>New pre-order${products.length === 1 ? '' : 's'} at Spin Hobby from what you follow:</p>`) +
        `<table style="border-collapse:collapse">${rows}</table>` +
        `<p>Pre-orders are reserved now and ship on release.</p>` +
        emailButton(`${site()}/pre-orders`, 'See all pre-orders') +
        `<p style="font-size:12px">You're getting this because you asked for news about ${follows.map((f) => escape(f.name)).join(', ')}. ${stops}. ${senderLine()}</p>`,
    );
  }

  /**
   * New arrivals of the series, makers and characters someone follows: the products, how many more there are, a link that stops all of
   * these emails (first, so the mail app's own Unsubscribe button uses it) and one for each follow.
   */
  arrivalNewsHtml(
    products: StorefrontProductRow[],
    more: number,
    follows: { name: string; token: string }[],
    token: string,
  ) {
    const stop = (t: string, text: string) =>
      `<a href="${escape(`${api()}/arrival-follows/stop?token=${t}`)}">${text}</a>`;
    const stops = [
      stop(token, 'Stop all new-arrivals emails'),
      ...follows.map((f) => stop(f.token, `Stop news about ${escape(f.name)}`)),
    ].join(' · ');
    return tagged(
      'arrival_news',
      `<p>New in stock at Spin Hobby from what you follow:</p>` +
        `<table style="border-collapse:collapse">${products.map((p) => productRow(p)).join('')}</table>` +
        (more ? `<p>And ${more} more.</p>` : '') +
        `<p>Most of what we sell is one of a kind, so what's here today may be gone next week.</p>` +
        emailButton(`${site()}/new-arrivals`, 'See everything new') +
        `<p style="font-size:12px">You're getting this because you asked for news about ${follows.map((f) => escape(f.name)).join(', ')}. We send it at most once a day. ${stops}. ${senderLine()}</p>`,
    );
  }

  /**
   * The welcome email, sent once when a new customer finishes (or skips) the welcome step after signing up: the mascot, a warm
   * hello, the Discord and Instagram icons near the top (so a quick glance finds them), and where to start. Few emoji on purpose:
   * a wall of them reads as machine-written. Colours only from EMAIL_COLORS; the icon PNGs (website public/assets/email) are drawn
   * in EMAIL_COLORS.primary.
   */
  welcomeEmail(firstName: string | null) {
    const C = EMAIL_COLORS;
    const name = firstName?.trim() ? escape(firstName.trim()) : '';
    const mascot = `${site()}/assets/mascot/mascot-wave.png`; // by frui2par10r, from SpinHobby/official-assets
    const step = (
      bullet: Parameters<typeof doodle>[0],
      title: string,
      text: string,
      href: string,
    ) =>
      `<tr><td style="padding:10px 12px 8px 0;vertical-align:top;width:24px;text-align:center">${doodle(bullet, 22)}</td>` +
      `<td style="padding:8px 0;vertical-align:top"><a href="${escape(href)}" style="color:${C.primary};font-weight:700;text-decoration:none">${title} →</a>` +
      `<br><span style="color:${C.muted};font-size:14px">${text}</span></td></tr>`;
    const html =
      `<div style="text-align:center">` +
      `<p style="margin:0 0 4px;font-size:13px;letter-spacing:3px;color:${C.muted};font-weight:700">ようこそ · WELCOME</p>` +
      `<img src="${escape(mascot)}" alt="" width="180" height="180" style="width:180px;height:auto;display:block;margin:8px auto 4px;border:0">` +
      `<h1 style="margin:8px 0 6px;font-size:26px;line-height:1.25;color:${C.text}">${name ? `Welcome to the Spin Hobby family, ${name}!` : 'Welcome to the Spin Hobby family!'}</h1>` +
      doodleDivider() +
      `</div>` +
      `<p>We're so happy you're here. Spin Hobby is a small Canadian shop run by anime fans, for anime fans. Every figure, plush and card is the real, officially licensed thing, packed with care as if it were going on our own shelf.</p>` +
      communityBox() +
      `<p style="margin:20px 0 4px;font-weight:700;font-size:17px">Where to start</p>` +
      `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
      step(
        'sparkle',
        'Pre-orders',
        'Reserve upcoming figures before they sell out. They ship on release.',
        `${site()}/pre-orders`,
      ) +
      step(
        'heart-pink',
        'New arrivals',
        'Fresh figures, plushies and goods, ready to ship.',
        `${site()}/new-arrivals`,
      ) +
      step(
        'heart-red',
        'Meet us at conventions',
        'Come say hi at our booth at anime cons across Canada.',
        `${site()}/events`,
      ) +
      `</table>` +
      emailButton(site(), 'Start exploring') +
      mascotImage('clover-good-luck.png', 'Good luck!', 120) +
      `<p style="margin:0;text-align:center">Happy hunting, and welcome home!<br><strong>The Spin Hobby team</strong></p>` +
      `<p style="font-size:12px;color:${C.muted};margin-top:20px">You're getting this one-time email because you just made an account at Spin Hobby. Questions? Just reply, a real person will answer.</p>`;
    return {
      subject: name ? `Welcome to Spin Hobby, ${firstName!.trim()}!` : 'Welcome to Spin Hobby!',
      html: tagged('welcome', html),
    };
  }

  /** The 6-digit code that confirms a new account's email. */
  emailCodeHtml(code: string, firstName: string | null, minutes: number) {
    return (
      `<p>${firstName ? `Hi ${escape(firstName)},` : 'Hi,'}</p>` +
      `<p>Here is your code to confirm your email at Spin Hobby:</p>` +
      `<p style="font-size:28px;letter-spacing:6px;margin:16px 0"><strong>${escape(code)}</strong></p>` +
      `<p>It works for ${minutes >= 1440 ? `${Math.round(minutes / 1440)} days` : `${minutes} minutes`}. Once your email is confirmed you can buy limited releases${rewardsAllowed() ? ' and use your rewards points' : ''}.</p>` +
      `<p style="font-size:12px">If you didn't make an account at Spin Hobby, you can ignore this email.</p>`
    );
  }

  shippedHtml(orderId: number, carrier: string | null, tracking: string) {
    const track = trackingUrl(carrier, tracking);
    return tagged(
      'shipped',
      mascotImage('clover.png', '', 110) +
        doodleDivider() +
        `<p>Good news! Your Spin Hobby order <strong>#${orderId}</strong> is on its way.</p>` +
        `<p>${doodle('sparkle', 18)}&nbsp; ${carrier ? `${escape(carrier)} tracking` : 'Tracking'}: <strong>${escape(tracking)}</strong></p>` +
        (track ? emailButton(track, 'Track your package') : statusLink(orderId)) +
        `<p>Questions? Reply to this email with your order number.</p>`,
    );
  }

  /** Sent once when staff mark a pickup order ready to collect: the order number and the owner's instructions again. */
  pickupReadyHtml(orderId: number, instructions: string | null) {
    return (
      mascotImage('clover.png', '', 110) +
      doodleDivider() +
      `<p>Good news! Your Spin Hobby order <strong>#${orderId}</strong> is ready to pick up in Calgary.</p>` +
      pickupBox(instructions) +
      `<p>Bring your order number <strong>#${orderId}</strong> and the name on the order.</p>` +
      statusLink(orderId) +
      `<p>Questions, or need another time? Reply to this email with your order number.</p>`
    );
  }

  /**
   * Sent when an order is refunded: cancelled by the shop and refunded (Cancel order), refunded in full without a cancel (a shipped
   * order, say), or in part. `amountCents` is everything refunded for the first two, this refund for a part.
   */
  refundedHtml(orderId: number, amountCents: number, kind: RefundEmailKind) {
    const order = `Your Spin Hobby order <strong>#${orderId}</strong>`;
    return (
      {
        cancelled: `<p>${order} has been cancelled and refunded in full: <strong>${moneyText(amountCents)}</strong>.</p>`,
        full: `<p>${order} has been refunded in full: <strong>${moneyText(amountCents)}</strong>.</p>`,
        part: `<p>We've refunded <strong>${moneyText(amountCents)}</strong> of your Spin Hobby order <strong>#${orderId}</strong>.</p>`,
      }[kind] +
      `<p>The money goes back to the card or PayPal account you paid with. Depending on your bank it can take 5 to 10 business days to show.</p>` +
      `<p>Questions? Reply to this email with your order number.</p>`
    );
  }

  /**
   * The shop's own "New order #N" email, sent to the owner and staff when a web order is paid: a stock warning first when a unit it
   * bought may already be gone (sold in person too), then the total, each item, the shipping method, the city it ships to (never the
   * street: staff open the admin for that) and a button that opens the order in the admin (after sign-in). `test` marks an order that needs no packing (a test
   * payment, or the staging server); `oversoldLater` is the later "Check stock" email, sent when Square's count went below zero after
   * the order was paid (stockIssues then carry Square's `squareCount`).
   */
  orderAlertHtml(
    order: Pick<
      OrderRow,
      | 'id'
      | 'total_cents'
      | 'shipping_method'
      | 'shipping_carrier'
      | 'shipping_service'
      | 'shipping_address'
    > &
      OrderDeliveryColumns,
    items: Pick<OrderItemRow, 'name' | 'quantity' | 'is_preorder'>[],
    stockIssues: {
      name: string;
      quantity: number;
      inStock: number;
      squareCount?: number;
      soldOutsideSquare?: number;
    }[],
    options: { test?: 'payment' | 'staging'; oversoldLater?: boolean } = {},
  ) {
    const C = EMAIL_COLORS;
    const a = order.shipping_address ?? {};
    const country = typeof a.country === 'string' ? (COUNTRY_NAMES[a.country] ?? a.country) : '';
    const place = [a.city, a.province, country]
      .filter((part): part is string => typeof part === 'string' && Boolean(part.trim()))
      .join(', ');
    const shipping = order.shipping_carrier
      ? `${order.shipping_carrier} ${order.shipping_service ?? ''}`.trim()
      : order.shipping_method === 'express'
        ? 'Express'
        : 'Standard';
    const warning = stockIssues.length
      ? `<div style="margin:0 0 18px;padding:14px 16px;border-radius:12px;border:2px solid ${C.gold};background:${C.bg}">` +
        `<p style="margin:0 0 6px"><strong>Check stock before packing.</strong> This order may have bought something that is already gone (sold in person too?):</p>` +
        stockIssues
          .map(
            (s) =>
              `<p style="margin:0 0 4px">${escape(s.name)}: bought ${s.quantity}, ` +
              (s.squareCount !== undefined && s.soldOutsideSquare
                ? `and Square now counts ${s.squareCount}, not counting ${s.soldOutsideSquare} sold on the website through PayPal: more may have been sold than there were. If someone already took that PayPal sale off Square's count by hand, the count is right and this is a false alarm.</p>`
                : s.squareCount !== undefined
                  ? `and Square now counts ${s.squareCount}: more were sold than it had.</p>`
                  : `the stock count shows ${s.inStock} left.</p>`),
          )
          .join('') +
        `<p style="margin:6px 0 0">Count the shelf, and if it is gone, contact the buyer today to refund or offer something else.</p>` +
        `</div>`
      : '';
    const rows = items
      .map(
        (i) =>
          `<tr><td style="padding:4px 12px 4px 0">${escape(i.name)}${i.is_preorder ? ' <em>(pre-order)</em>' : ''}</td>` +
          `<td style="padding:4px 0;white-space:nowrap">× ${escape(i.quantity)}</td></tr>`,
      )
      .join('');
    const testNote = options.test
      ? `<p style="margin:0 0 18px;padding:10px 14px;border-radius:12px;background:${C.bg}"><strong>Not a real order.</strong> ` +
        (options.test === 'payment'
          ? 'It was paid with a test payment: no money moved and there is nothing to pack.'
          : 'It comes from the staging (test) server: there is nothing to pack.') +
        `</p>`
      : '';
    const lead = options.oversoldLater
      ? `Web order <strong>#${escape(order.id)}</strong>, paid earlier: <strong>${moneyText(order.total_cents)} CAD</strong>.`
      : `New web order <strong>#${escape(order.id)}</strong> is paid: <strong>${moneyText(order.total_cents)} CAD</strong>.`;
    return (
      testNote +
      warning +
      `<p>${lead}</p>` +
      `<table style="border-collapse:collapse">${rows}</table>` +
      (isPickup(order)
        ? `<p><strong>Pickup in Calgary:</strong> the buyer collects it. Get it ready, then press Ready for pickup in the admin to email them.</p>`
        : `<p><strong>Shipping:</strong> ${escape(shipping)}${place ? `<br><strong>Ships to:</strong> ${escape(place)}` : ''}</p>`) +
      (order.gift_hide_prices || order.gift_message
        ? `<p><strong>Gift:</strong> ${order.gift_hide_prices ? 'leave prices and the receipt out of the box.' : 'see the note.'}` +
          `${order.gift_message ? `<br><strong>Note:</strong> ${multiline(order.gift_message)}` : ''}</p>`
        : '') +
      emailButton(`${site()}/admin#Orders/${order.id}`, `Open order #${order.id} in Admin`) +
      `<p style="font-size:12px;color:${C.muted}">You get this for every paid web order. The owner can change who gets it in the server settings.</p>`
    );
  }

  /**
   * "Paid after it was cancelled" to the owner and staff (OrderAlertsService): a payment arrived for an order that was already
   * cancelled, so its units may have been sold again (`short`: the lines the stock check flagged) or its buyer may have paid again
   * (`alsoPaid`). It needs a decision: ship it if the units are there, else refund it.
   */
  paidAfterCancelHtml(
    order: Pick<OrderRow, 'id' | 'total_cents' | 'provider'>,
    items: Pick<OrderItemRow, 'name' | 'quantity'>[],
    options: {
      short: string[];
      alsoPaid: number[];
      cancelledBy: 'staff' | 'hold' | 'other';
      chargeUnanswered: boolean;
      /** Items whose product moved to Square before the payment came: Square still counts their units as free to sell. */
      inSquare: { name: string; quantity: number }[];
    },
  ) {
    const C = EMAIL_COLORS;
    const provider = order.provider === 'paypal' ? 'PayPal' : 'Square';
    const how =
      options.cancelledBy === 'staff'
        ? options.chargeUnanswered
          ? 'by staff while its payment had no answer'
          : 'by staff'
        : options.cancelledBy === 'hold'
          ? 'when its checkout ran out of time'
          : 'before this payment reached us';
    const short = options.short.length
      ? `<div style="margin:0 0 18px;padding:14px 16px;border-radius:12px;border:2px solid ${C.gold};background:${C.bg}">` +
        `<p style="margin:0"><strong>Check stock first.</strong> The shop's count says these may already be gone: ` +
        `${options.short.map((n) => escape(n)).join(', ')}.</p></div>`
      : '';
    const inSquare = options.inSquare.length
      ? `<div style="margin:0 0 18px;padding:14px 16px;border-radius:12px;border:2px solid ${C.gold};background:${C.bg}">` +
        `<p style="margin:0"><strong>Square's count does not know about this order.</strong> These items were moved to Square before ` +
        `the payment came: ${options.inSquare.map((i) => `${escape(i.quantity)} × ${escape(i.name)}`).join(', ')}. ` +
        `If you keep them for this buyer, take them off the count in Square yourself, or they can be sold again.</p></div>`
      : '';
    const also = options.alsoPaid.length
      ? `<p><strong>The same buyer also paid</strong> ${options.alsoPaid.map((id) => `order #${escape(id)}`).join(', ')} for these items: they may have paid twice.</p>`
      : '';
    return (
      short +
      inSquare +
      `<p>${provider} took <strong>${moneyText(order.total_cents)} CAD</strong> for web order <strong>#${escape(order.id)}</strong>, ` +
      `which had already been cancelled ${how}. Its items were back on sale in between, so they may have been sold again.</p>` +
      `<table style="border-collapse:collapse">${itemRows(items)}</table>` +
      also +
      `<p><strong>It needs a decision today:</strong> if the units are still here, ship it as usual. If they are not, or the buyer ` +
      `paid twice, refund it in the admin. The buyer's receipt says we are checking the items and will email either tracking or a refund.</p>` +
      emailButton(`${site()}/admin#Orders/${order.id}`, `Open order #${order.id} in Admin`) +
      `<p style="font-size:12px;color:${C.muted}">You get this once for each payment that arrives after its order was cancelled.</p>`
    );
  }

  /**
   * "Payment unanswered" to the owner and staff (OrderAlertsService.deliverAlerts): the order's charge has had no definite answer
   * from the provider, so the shop keeps its items held until the provider or a person settles it (orders/unsure-charge.ts). The admin
   * may draw no Cancel order button for an unpaid order (a website flag this API cannot see), so the email never counts on it.
   */
  unansweredChargeHtml(
    order: Pick<OrderRow, 'id' | 'total_cents' | 'provider'>,
    items: Pick<OrderItemRow, 'name' | 'quantity'>[],
    /**
     * `needsPerson`: the provider holds a payment the shop never records by itself (`reason` says why, PaymentRecoveryService).
     * `paymentCheckOn`: the payment check is running; without it nobody asks the provider, so the items never free themselves.
     */
    options: {
      reminder?: boolean;
      reason?: string | null;
      needsPerson?: boolean;
      paymentCheckOn?: boolean;
    } = {},
  ) {
    const C = EMAIL_COLORS;
    const provider = order.provider === 'paypal' ? 'PayPal' : 'Square';
    const what = options.needsPerson
      ? `${provider} has a payment for it, but the shop does not record it by itself. Look the order up in ${provider} and settle it there: refund what is left of it, or agree with the buyer. ` +
        `Then, if the order in the admin shows a Cancel order button, press it to put the items back on sale: cancelling refunds nothing. Without that button the items stay held.`
      : options.paymentCheckOn
        ? `look the order up in ${provider}. If the payment went through, the shop records it on its own within minutes once ${provider} answers. ` +
          `If ${provider} holds no payment for it, the shop puts the items back on sale by itself once ${provider} says so. ` +
          `If the order in the admin shows a Cancel order button, pressing it does that sooner, but only press it once you have seen that ${provider} holds no payment. ` +
          `A payment still in progress has to finish, or be voided in ${provider}, first.`
        : `look the order up in ${provider}. The shop's payment check is switched off in the server settings, so the shop is not asking ${provider} and the items stay held. ` +
          `Switch the check back on: it records the payment if it went through, or puts the items back on sale if ${provider} holds none. ` +
          `If ${provider} holds no payment and the order in the admin shows a Cancel order button, pressing it also puts them back on sale ` +
          `(void a payment still in progress in ${provider} first).`;
    return (
      `<p>The charge for web order <strong>#${escape(order.id)}</strong> (<strong>${moneyText(order.total_cents)} CAD</strong>) has ` +
      (options.needsPerson ? 'needed a person ' : `had no answer from ${provider} `) +
      `${options.reminder ? 'for a day now' : 'for more than 15 minutes'}. ${options.needsPerson ? 'These' : 'The buyer may or may not have paid, so these'} items stay held and off sale:</p>` +
      `<table style="border-collapse:collapse">${itemRows(items)}</table>` +
      (options.reason
        ? `<p><strong>Last payment check:</strong> ${escape(options.reason)}.</p>`
        : '') +
      `<p><strong>What to do:</strong> ${what}</p>` +
      emailButton(`${site()}/admin#Orders/${order.id}`, `Open order #${order.id} in Admin`) +
      `<p style="font-size:12px;color:${C.muted}">You get this once when a payment goes unanswered, and once more if it is still unanswered a day later.</p>`
    );
  }

  /**
   * "Payment to settle" to the owner and staff (OrderAlertsService.deliverAlerts): the provider holds money for a cancelled order that the
   * shop never records by itself (orders/held-payment.ts); `reason` is what the provider said.
   */
  heldPaymentHtml(
    order: Pick<OrderRow, 'id' | 'total_cents' | 'provider'>,
    items: Pick<OrderItemRow, 'name' | 'quantity'>[],
    reason: string | null,
  ) {
    const C = EMAIL_COLORS;
    const provider = order.provider === 'paypal' ? 'PayPal' : 'Square';
    return (
      `<p>Web order <strong>#${escape(order.id)}</strong> (<strong>${moneyText(order.total_cents)} CAD</strong>) was cancelled, but ${provider} still holds money for it. The shop does not record this payment by itself, and the items are not held:</p>` +
      `<table style="border-collapse:collapse">${itemRows(items)}</table>` +
      (reason ? `<p><strong>Last payment check:</strong> ${escape(reason)}.</p>` : '') +
      `<p><strong>What to do:</strong> look the order up in ${provider} and refund what is left of the payment there, or agree with the buyer.</p>` +
      emailButton(`${site()}/admin#Orders/${order.id}`, `Open order #${order.id} in Admin`) +
      `<p style="font-size:12px;color:${C.muted}">You get this once for each cancelled order.</p>`
    );
  }

  /**
   * "Refund did not go through" to the owner and staff (OrderAlertsService.deliverAlerts): the provider had accepted this refund and then
   * ended it without paying it back (OrderRefundsService.followUp).
   */
  refundFailedHtml(
    order: Pick<OrderRow, 'id' | 'provider'>,
    items: Pick<OrderItemRow, 'name' | 'quantity'>[],
    amountCents: number,
  ) {
    const C = EMAIL_COLORS;
    const provider = order.provider === 'paypal' ? 'PayPal' : 'Square';
    return (
      `<p>${provider} accepted a refund of <strong>${moneyText(amountCents)} CAD</strong> on web order <strong>#${escape(order.id)}</strong>, but did not complete it. The buyer did not get this money back and has not been emailed about it, and no items went back on sale:</p>` +
      `<table style="border-collapse:collapse">${itemRows(items)}</table>` +
      `<p><strong>What to do:</strong> look the order up in ${provider} to see why, then refund it again in the admin.</p>` +
      emailButton(`${site()}/admin#Orders/${order.id}`, `Open order #${order.id} in Admin`) +
      `<p style="font-size:12px;color:${C.muted}">You get this once for each refund that does not go through.</p>`
    );
  }

  /** Receipt sent once an order is paid. `order`/`items` are rows from orders / order_items. */
  confirmationHtml(
    order: OrderRow & OrderDeliveryColumns,
    items: Pick<OrderItemRow, 'name' | 'quantity' | 'unit_price_cents' | 'is_preorder'>[],
    handling: { days_min: number; days_max: number },
    /** The owner's pickup instructions, repeated on a pickup order's receipt. */
    pickupInstructions: string | null = null,
    /**
     * `late`: the payment arrived after the order had been cancelled, so its units may be gone: the receipt promises no packing date,
     * only an email either way (tracking, or a refund), which is what staff then do (OrderAlertsService's "Paid after it was cancelled").
     */
    options: { late?: boolean } = {},
  ) {
    const site = storefrontUrl();
    const pickup = isPickup(order);
    const a = order.shipping_address ?? {};
    const address = [
      [a.firstName, a.lastName].filter(Boolean).join(' '),
      a.address1,
      a.address2,
      [a.city, a.province].filter(Boolean).join(', ') + (a.postalCode ? ` ${a.postalCode}` : ''),
      COUNTRY_NAMES[a.country as string] ?? a.country,
    ]
      .filter((line) => typeof line === 'string' && line.trim())
      .map((line) => escape(line))
      .join('<br>');
    const rows = items
      .map(
        (i) =>
          `<tr><td style="padding:4px 8px 4px 0;vertical-align:middle;width:20px">${doodle(i.is_preorder ? 'sparkle' : 'heart-pink', 16)}</td>` +
          `<td style="padding:4px 12px 4px 0">${escape(i.name)}${i.is_preorder ? ' <em>(pre-order)</em>' : ''}</td>` +
          `<td style="padding:4px 12px;white-space:nowrap">× ${escape(i.quantity)}</td><td style="padding:4px 0;text-align:right;white-space:nowrap">${moneyText(Number(i.unit_price_cents) * Number(i.quantity))}</td></tr>`,
      )
      .join('');
    const total = (label: string, cents: unknown, bold = false) =>
      `<tr><td colspan="3" style="padding:2px 12px 2px 0;text-align:right">${bold ? `<strong>${label}</strong>` : label}</td><td style="padding:2px 0;text-align:right">${bold ? `<strong>${moneyText(cents)}</strong>` : moneyText(cents)}</td></tr>`;
    // a free-shipping code takes nothing off the goods, so it is named in words, never as an amount of 0
    const freeShippingCode =
      order.free_shipping_code && order.discount_code
        ? `<tr><td colspan="3" style="padding:2px 12px 2px 0;text-align:right">Code (${escape(order.discount_code)})</td><td style="padding:2px 0;text-align:right">Free shipping</td></tr>`
        : '';
    const hasPreorder = items.some((i) => i.is_preorder);
    const handling_ =
      handling.days_min === handling.days_max
        ? `${handling.days_min}`
        : `${handling.days_min}–${handling.days_max}`;
    // the packing days hold for goods in stock only: an order with a pre-order in it names no day, and its own line below says when those ship
    const packing = !hasPreorder
      ? `<p>We'll pack your order within ${handling_} business days and email you tracking once it ships.</p>`
      : items.every((i) => i.is_preorder)
        ? ''
        : `<p>We'll email you tracking when your order ships.</p>`;
    return tagged(
      'order',
      mascotImage('clover-thank-you.png', 'Thank you!', 140) +
        doodleDivider() +
        `<p>Thanks for your order! We've received your payment for order <strong>#${escape(order.id)}</strong>.</p>` +
        `<table style="border-collapse:collapse">${rows}${total('Subtotal', order.subtotal_cents)}${Number(order.discount_cents) ? total(`Discount${order.discount_code ? ` (${escape(order.discount_code)})` : ''}`, -Number(order.discount_cents)) : ''}${freeShippingCode}${pickup ? total('Pickup in Calgary', 0) : total(`Shipping (${order.shipping_carrier ? escape(`${order.shipping_carrier} ${order.shipping_service ?? ''}`.trim()) : order.shipping_method === 'express' ? 'express' : 'standard'})`, order.shipping_cents)}` +
        `${total('Tax', order.tax_cents)}${total('Total (CAD)', order.total_cents, true)}</table>` +
        (options.late
          ? `<p><strong>Your payment reached us after this order had been cancelled</strong>, so we're checking that we still have ` +
            `everything for you. We'll email you either way: ${pickup ? 'when it is ready to collect' : 'your tracking once it ships'}, ` +
            `or a full refund if something is no longer available.</p>`
          : '') +
        (pickup
          ? `<p>${doodle('heart-red', 16)}&nbsp; <strong>You're picking this up in Calgary.</strong>${options.late ? '' : " We'll email you as soon as it's ready to collect."}</p>` +
            pickupBox(pickupInstructions)
          : (address
              ? `<p>${doodle('heart-red', 16)}&nbsp; <strong>Shipping to</strong><br>${address}</p>`
              : '') + (options.late ? '' : packing)) +
        (order.gift_message
          ? `<p><strong>Your gift note</strong><br>${multiline(order.gift_message)}</p>`
          : '') +
        (hasPreorder
          ? `<p>Your pre-order items ship when they arrive from the manufacturer; we'll let you know as soon as we have a date.</p>`
          : '') +
        statusLink(Number(order.id)) +
        communityBox() +
        `<p>Questions? Reply to this email with your order number.</p><p><a href="${escape(site)}">Back to Spin Hobby</a></p>`,
    );
  }
}
