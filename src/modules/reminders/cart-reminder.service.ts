import { Injectable, Logger } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import type { StorefrontProductRow } from '../../database/rows.js';
import { EmailService } from '../../integrations/email/email.service.js';
import type { AppUser } from '../auth/auth.service.js';
import { withoutKept } from '../orders/item-holds.js';
import { PAYMENT_RECORDED_AT } from '../orders/payment-recorded.js';

export type SavedLine = { variationId: string; quantity: number };

/** A cart is reminded about once it has sat this long without being paid for... */
export const REMIND_AFTER_HOURS = 3;
/** ...and never once it is older than this (a stale cart isn't worth an email). */
export const FORGET_AFTER_DAYS = 7;
/** One address gets at most one reminder in this many days, however often its cart is saved again. */
export const ONE_REMINDER_EVERY_DAYS = 7;
/** At most this many reminders from the whole shop in any 24 hours, so they leave room for the other news emails of the day. */
export const REMINDERS_A_DAY = 30;
/**
 * How long a reminder's stop link works after it was sent, though the cart itself is forgotten sooner. Canada's anti-spam law expects
 * at least 60 days.
 */
export const STOP_LINK_DAYS = 90;
/** At most this many in one round. */
const PER_ROUND = 50;

/**
 * "Email me my cart if I don't finish": a box the shopper ticks at checkout (never ticked for them). One reminder REMIND_AFTER_HOURS
 * later, with what's still for sale, a link that opens the same cart again and a link to stop these emails. No reminder when the
 * same email has paid for an order since, or said stop, or had one in the last ONE_REMINDER_EVERY_DAYS.
 */
@Injectable()
export class CartReminderService {
  private readonly logger = new Logger(CartReminderService.name);

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
  ) {}

  /**
   * Saves (or replaces) this email's cart; an empty cart or an unticked box removes it. For an address that said stop, ticking the box
   * again is a new yes only from the address's own account (`user`, signed in, its email confirmed). From anyone else the stop stands:
   * nothing is saved, and the answer is the usual one.
   */
  async save(email: string, lines: SavedLine[], user: AppUser | null) {
    if (!lines.length) {
      await this.db.exec('delete from public.cart_reminders where email = $1', [email]);
      return { saved: false };
    }
    if (await this.db.one('select 1 from public.email_opt_outs where email = $1', [email])) {
      if (!user?.emailVerified || user.email.toLowerCase() !== email) return { saved: true };
      await this.db.exec('delete from public.email_opt_outs where email = $1', [email]);
    }
    await this.db.exec(
      `insert into public.cart_reminders (email, lines, updated_at, reminded_at) values ($1, $2::jsonb, now(), null)
       on conflict (email) do update set lines = excluded.lines, updated_at = now(), reminded_at = null`,
      [email, JSON.stringify(lines)],
    );
    return { saved: true };
  }

  /** The products and quantities of a saved cart, for the link in the email; only what's still for sale. */
  async open(token: string) {
    const row = await this.db.one<{ lines: SavedLine[] }>(
      'select lines from public.cart_reminders where token = $1',
      [token],
    );
    if (!row) throw new AppError('This cart link has expired.', 404);
    return this.products(row.lines);
  }

  /**
   * Stops cart reminders for the email behind `token`, now and later. The link of a reminder that was sent goes on working for
   * STOP_LINK_DAYS, also once the cart is gone, and again after a first stop. False when we do not know the token: nothing is recorded.
   */
  async stop(token: string) {
    return this.db.transaction(async (tx) => {
      const row = await this.db.one<{ email: string }>(
        `select email from public.cart_reminders where token = $1
         union all select email from public.cart_reminder_links where token = $1
         limit 1`,
        [token],
        tx,
      );
      if (!row) return false;
      await this.db.exec('delete from public.cart_reminders where email = $1', [row.email], tx);
      await this.db.exec(
        'insert into public.email_opt_outs (email) values ($1) on conflict do nothing',
        [row.email],
        tx,
      );
      // kept apart from email_opt_outs, which ticking the cart box can clear: a yes to cart reminders is not a yes to marketing email
      await this.db.exec(
        'insert into public.marketing_stops (email) values ($1) on conflict (email) do update set stopped_at = now()',
        [row.email],
        tx,
      );
      return true;
    });
  }

  /** Sends the reminders that are due. Returns how many went out. */
  async sendDue(now = new Date()) {
    // saved carts are kept FORGET_AFTER_DAYS at most (the privacy policy says so), reminded or not
    await this.db.exec(
      `delete from public.cart_reminders where updated_at < $1::timestamptz - make_interval(days => $2)`,
      [now.toISOString(), FORGET_AFTER_DAYS],
    );
    await this.db.exec(
      `delete from public.cart_reminder_links where sent_at < $1::timestamptz - make_interval(days => $2)`,
      [now.toISOString(), STOP_LINK_DAYS],
    );
    if (!this.email.configured) return 0;
    const lately = await this.db.one<{ n: number }>(
      `select count(*)::int as n from public.cart_reminder_links
        where sent_at > $1::timestamptz - interval '24 hours'`,
      [now.toISOString()],
    );
    const room = Math.min(PER_ROUND, REMINDERS_A_DAY - (lately?.n ?? 0));
    if (room <= 0) return 0;
    const due = await this.db.many<{
      email: string;
      lines: SavedLine[];
      token: string;
      /** When this same cart link was last emailed, if it was. */
      linked_at: string | null;
    }>(
      `select r.email, r.lines, r.token,
              (select l.sent_at from public.cart_reminder_links l where l.token = r.token) as linked_at
         from public.cart_reminders r
        where r.reminded_at is null
          and r.updated_at < $1::timestamptz - make_interval(hours => $2)
          and r.updated_at > $1::timestamptz - make_interval(days => $3)
          and not exists (select 1 from public.email_opt_outs x where x.email = r.email)
          and not exists (select 1 from public.cart_reminder_links l
                           where l.email = r.email and l.sent_at > $1::timestamptz - make_interval(days => $4))
          and not exists (select 1 from public.orders o where o.billing_email = r.email and ${PAYMENT_RECORDED_AT} >= r.updated_at)
        order by r.updated_at
        limit $5`,
      [now.toISOString(), REMIND_AFTER_HOURS, FORGET_AFTER_DAYS, ONE_REMINDER_EVERY_DAYS, room],
    );
    let sent = 0;
    for (const r of due) {
      if (await this.email.willQueue('news')) break; // near Resend's limit: the rest wait for a later round
      const items = await this.products(r.lines);
      // mark first, so a crash or a slow mail provider can never send the same reminder twice
      const marked = await this.db.one(
        `update public.cart_reminders set reminded_at = $2
          where email = $1 and reminded_at is null returning email`,
        [r.email, now.toISOString()],
      );
      if (!marked) continue; // stopped or unticked since the round began, or another server took it
      if (!items.length) continue; // everything sold out since: nothing to remind about
      await this.db.exec(
        `insert into public.cart_reminder_links (token, email, sent_at) values ($1, $2, $3)
         on conflict (token) do update set sent_at = excluded.sent_at`,
        [r.token, r.email, now.toISOString()],
      );
      // never queued: a queued reminder would go out later without the checks above
      const result = await this.email
        .deliver(
          r.email,
          'You left something in your Spin Hobby cart',
          this.email.cartReminderHtml(items, r.token),
          'news',
          { queue: false },
        )
        .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      if (result === 'sent') {
        sent++;
        continue;
      }
      if (result === 'no-room') {
        await this.giveBack(r, now);
        break;
      }
      // it may still have left, so it is not tried again
      this.logger.warn(
        `A cart reminder was not sent (${result === 'failed' ? 'the mail provider refused it' : result}); it will not be tried again.`,
      );
    }
    if (sent) this.logger.log(`Sent ${sent} cart reminder${sent === 1 ? '' : 's'}.`);
    return sent;
  }

  /** Takes back the mark and the record of a reminder that did not go out, so a later round checks the cart again and sends it. */
  private async giveBack(r: { email: string; token: string; linked_at: string | null }, now: Date) {
    await this.db.exec(
      'update public.cart_reminders set reminded_at = null where email = $1 and reminded_at = $2',
      [r.email, now.toISOString()],
    );
    await (r.linked_at
      ? this.db.exec('update public.cart_reminder_links set sent_at = $2 where token = $1', [
          r.token,
          r.linked_at,
        ])
      : this.db.exec('delete from public.cart_reminder_links where token = $1', [r.token]));
  }

  /** What's still for sale of a saved cart. A unit kept for someone who asked for it (orders/item-holds.ts) is not. */
  private async products(lines: SavedLine[]) {
    const quantities = new Map(lines.map((l) => [l.variationId, l.quantity]));
    const rows = await this.db.many<StorefrontProductRow>(
      `select * from public.storefront_products p
        where p.variation_id = any($1::text[]) and p.status in ('in', 'low', 'pre') and p.price_cents > 0`,
      [[...quantities.keys()]],
    );
    const shown = await withoutKept(
      this.db,
      rows.map((row) => ({
        row,
        variationId: row.variation_id,
        status: row.status,
        stockCount: row.stock_count,
      })),
    );
    return shown
      .filter((s) => !s.kept)
      .map(({ row, stockCount }) => ({
        product: { ...row, stock_count: stockCount },
        quantity: quantities.get(row.variation_id!) ?? 1,
      }));
  }
}
