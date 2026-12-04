import { Injectable, Logger } from '@nestjs/common';
import { shopMailingAddress, winBackDays, winBackOn } from '../../config/email.config.js';
import { Db } from '../../database/db.service.js';
import type { StorefrontProductRow } from '../../database/rows.js';
import { EmailService } from '../../integrations/email/email.service.js';

/**
 * Canada's anti-spam law lets a shop email someone who bought from it within the last two years (an "existing business
 * relationship"). Past that, nobody gets this email.
 */
export const RELATIONSHIP_DAYS = 730;
/** At most one win-back email per address in this many days. */
export const ONCE_EVERY_DAYS = 365;
/** At most this many emails in one round, so turning it on cannot use up the day's emails. */
const PER_ROUND = 20;
/** How many products one email shows. */
const PRODUCTS = 4;
/** Orders that were paid for (a sale). A refunded order still counts as the shopper's last order, but not as a purchase. */
const SALE = `o.paid_at is not null and o.status in ('paid', 'preorder_reserved', 'fulfilled', 'shipped')`;
/** Orders not finished yet: checking out, paid and waiting, reserved pre-orders, packed. */
const OPEN = `o.status in ('pending', 'paid', 'preorder_reserved', 'fulfilled')`;
/** In stock now (most products are one of a kind, so never anything sold out, closed or still a pre-order). */
const IN_STOCK = `p.status in ('in', 'low') and p.price_cents > 0`;

/**
 * "New since your last order": one email to a shopper whose last order was WIN_BACK_DAYS ago (default 90), showing a few things
 * that came in since then and are in stock now, series they bought from first. A marketing email: off unless WIN_BACK is on and the
 * shop's mailing address is set; only to someone who bought within two years; at most once a year per address; never while they
 * have an order open; never to an address that said stop.
 */
@Injectable()
export class WinBackService {
  private readonly logger = new Logger(WinBackService.name);

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
  ) {}

  /** Why no win-back email is sent right now, or null when they are. */
  off(): string | null {
    if (!winBackOn()) return 'WIN_BACK is not on';
    if (!shopMailingAddress()) return 'SHOP_MAILING_ADDRESS is not set';
    if (!this.email.configured) return 'no email set up';
    return null;
  }

  /** The shoppers due a win-back email now, most recently lapsed first. */
  private due(now: Date) {
    return this.db.many<{ email: string; last_order_id: number; last_order_at: string }>(
      `with last as (
         select lower(o.billing_email) as email,
                max(o.paid_at) as last_order_at,
                (array_agg(o.id order by o.paid_at desc))[1] as last_order_id,
                max(o.paid_at) filter (where ${SALE}) as last_sale_at
           from public.orders o
          where o.paid_at is not null
          group by lower(o.billing_email)
       )
       select l.email, l.last_order_id, l.last_order_at from last l
        where l.last_order_at < $1::timestamptz - make_interval(days => $2)
          and l.last_sale_at > $1::timestamptz - make_interval(days => $3)
          and not exists (select 1 from public.orders o where lower(o.billing_email) = l.email and ${OPEN})
          and not exists (select 1 from public.email_opt_outs x where x.email = l.email)
          and not exists (select 1 from public.win_back_emails w
                           where w.email = l.email and w.sent_at > $1::timestamptz - make_interval(days => $4))
          and exists (select 1 from public.storefront_products p where ${IN_STOCK} and p.created_at > l.last_order_at)
        order by l.last_order_at desc
        limit $5`,
      [now.toISOString(), winBackDays(), RELATIONSHIP_DAYS, ONCE_EVERY_DAYS, PER_ROUND],
    );
  }

  /** What came in since `since` and is in stock: series this shopper bought from first, then the newest. */
  picks(email: string, since: string) {
    return this.db.many<StorefrontProductRow>(
      `with bought as (
         select distinct lower(btrim(m.series)) as series
           from public.orders o
           join public.order_items i on i.order_id = o.id
           join public.product_metadata m on m.square_item_id = i.square_item_id
          where lower(o.billing_email) = $1 and ${SALE} and btrim(coalesce(m.series, '')) <> ''
       )
       select p.* from public.storefront_products p
        where ${IN_STOCK} and p.created_at > $2::timestamptz
        order by (lower(btrim(p.series)) in (select series from bought)) desc nulls last, p.created_at desc, p.id
        limit $3`,
      [email, since, PRODUCTS],
    );
  }

  /** Sends the win-back emails that are due. Returns how many went out. */
  async sendDue(now = new Date()) {
    if (this.off()) return 0;
    let sent = 0;
    for (const shopper of await this.due(now)) {
      const products = await this.picks(shopper.email, shopper.last_order_at);
      if (!products.length) continue;
      // recorded first, so a crash or a slow mail provider can never send twice
      const row = await this.db.one<{ token: string }>(
        `insert into public.win_back_emails (email, last_order_id, sent_at) values ($1, $2, $3) returning token`,
        [shopper.email, shopper.last_order_id, now.toISOString()],
      );
      const ok = await this.email
        .send(
          shopper.email,
          'New at Spin Hobby since your last order',
          this.email.winBackHtml(products, row!.token),
          'news',
        )
        .catch(() => false);
      if (ok) sent++;
    }
    if (sent) this.logger.log(`Sent ${sent} win-back email${sent === 1 ? '' : 's'}.`);
    return sent;
  }

  /** Stops these emails (and cart reminders and review requests) for the shopper behind a token, now and later. */
  async stop(token: string) {
    const row = await this.db.one<{ email: string }>(
      'select email from public.win_back_emails where token = $1',
      [token],
    );
    if (!row) return false;
    await this.db.exec(
      'insert into public.email_opt_outs (email) values ($1) on conflict do nothing',
      [row.email],
    );
    return true;
  }
}
