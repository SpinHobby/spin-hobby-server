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
 * Every address of the same customer: the address itself and, when any of its orders was placed signed in, the addresses of that
 * account's other orders. `email` is an SQL expression.
 */
const SAME_CUSTOMER = (email: string) =>
  `(select ${email} union select b.billing_email from public.orders a join public.orders b on b.user_id = a.user_id
     where a.billing_email = ${email} and a.user_id is not null)`;
/**
 * A reason never to send this customer a win-back email now (SQL expressions): a stop through any stop link under any of their
 * addresses (marketing_stops, which nothing clears), or a win-back email within `days` days of `now`.
 */
const SENT_OR_STOPPED = (email: string, now: string, days: string) =>
  `select 1 from public.marketing_stops s where s.email in ${SAME_CUSTOMER(email)}
   union all
   select 1 from public.win_back_emails w where w.email in ${SAME_CUSTOMER(email)}
     and w.sent_at > ${now}::timestamptz - make_interval(days => ${days})`;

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
      `with recent as (
         -- only orders from the last two years: anyone whose last purchase is older is out anyway
         select o.billing_email as email,
                max(o.paid_at) as last_order_at,
                (array_agg(o.id order by o.paid_at desc))[1] as last_order_id,
                max(o.paid_at) filter (where ${SALE}) as last_sale_at
           from public.orders o
          where o.paid_at > $1::timestamptz - make_interval(days => $3)
          group by o.billing_email
       ),
       newest as (select max(p.created_at) as at from public.storefront_products p where ${IN_STOCK})
       select r.email, r.last_order_id, r.last_order_at from recent r, newest n
        where r.last_sale_at is not null
          and r.last_order_at < $1::timestamptz - make_interval(days => $2)
          and r.last_order_at < n.at
          and not exists (select 1 from public.email_opt_outs x where x.email = r.email)
          -- the same customer under any address: nothing open, nothing ordered lately
          and not exists (select 1 from public.orders o
                           where o.billing_email in ${SAME_CUSTOMER('r.email')}
                             and (${OPEN} or o.paid_at >= $1::timestamptz - make_interval(days => $2)))
          and not exists (${SENT_OR_STOPPED('r.email', '$1', '$4')})
        order by r.last_order_at desc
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
          where o.billing_email = $1 and ${SALE} and btrim(coalesce(m.series, '')) <> ''
       )
       select p.* from public.storefront_products p
        where ${IN_STOCK} and p.created_at > $2::timestamptz
        order by (lower(btrim(p.series)) in (select series from bought)) desc nulls last, p.created_at desc, p.id
        limit $3`,
      [email, since, PRODUCTS],
    );
  }

  /**
   * Records one win-back email for this shopper and returns its stop token, or null when another round (another server during a
   * deploy, or a slow round still running) got there first. One lock key for the whole feature (not one per shopper), held only for
   * this transaction, so two rounds cannot both see "not sent yet"; a customer with two addresses is covered too.
   */
  private record(shopper: { email: string; last_order_id: number }, now: Date) {
    return this.db.transaction(async (tx) => {
      await this.db.exec('select pg_advisory_xact_lock(hashtext($1))', ['win-back-emails'], tx);
      const row = await this.db.one<{ token: string }>(
        `insert into public.win_back_emails (email, last_order_id, sent_at)
         select $1::text, $2::bigint, $3::timestamptz
          where not exists (${SENT_OR_STOPPED('$1::text', '$3', '$4')})
            and not exists (select 1 from public.email_opt_outs x where x.email = $1::text)
         returning token`,
        [shopper.email, shopper.last_order_id, now.toISOString(), ONCE_EVERY_DAYS],
        tx,
      );
      return row?.token ?? null;
    });
  }

  /**
   * Sends the win-back emails that are due. Returns how many went out. Never queues: a queued email would go out later without
   * these checks (the shopper may have stopped or ordered, the products sold). When Resend's limit for news is near, or Resend says
   * wait, the round stops and the shopper is picked up again in a later round.
   */
  async sendDue(now = new Date()) {
    if (this.off()) return 0;
    let sent = 0;
    for (const shopper of await this.due(now)) {
      if (await this.email.willQueue('news')) break;
      const products = await this.picks(shopper.email, shopper.last_order_at);
      if (!products.length) continue;
      // recorded before sending, so a crash or a slow mail provider can never send twice
      const token = await this.record(shopper, now);
      if (!token) continue;
      const result = await this.email
        .deliver(
          shopper.email,
          'New at Spin Hobby since your last order',
          this.email.winBackHtml(products, token),
          'news',
          { queue: false },
        )
        .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      if (result === 'sent') {
        sent++;
        continue;
      }
      if (result === 'no-room') {
        // not sent and not kept: forget the record so this shopper is picked up again once there is room
        await this.db.exec('delete from public.win_back_emails where token = $1', [token]);
        break;
      }
      // failed outright: the record stays, so this shopper misses this email for a year rather than being retried every round
      this.logger.warn(
        `A win-back email was not sent (${result === 'failed' ? 'the mail provider refused it' : result}); it will not be retried for a year.`,
      );
    }
    if (sent) this.logger.log(`Sent ${sent} win-back email${sent === 1 ? '' : 's'}.`);
    return sent;
  }

  /**
   * Stops these emails for good for the shopper behind a token (marketing_stops, which nothing clears), and cart reminders and review
   * requests too (email_opt_outs).
   */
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
    await this.db.exec(
      'insert into public.marketing_stops (email) values ($1) on conflict (email) do update set stopped_at = now()',
      [row.email],
    );
    return true;
  }
}
