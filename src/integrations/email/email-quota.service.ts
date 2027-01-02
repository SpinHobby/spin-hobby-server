import { Injectable } from '@nestjs/common';
import { Db } from '../../database/db.service.js';
import { resendDailyLimit, resendMonthlyLimit } from '../../config/email.config.js';

/** What an email is for. Codes and order emails come first when the limit is near; news waits first. */
export type EmailKind = 'code' | 'order' | 'welcome' | 'news';
const PRIORITY: Record<EmailKind, number> = { code: 0, order: 1, welcome: 2, news: 3 };
/** News (restock alerts, reminders, pre-order news) stops at this share of the limits, keeping the rest for codes and orders. */
export const NEWS_SHARE = 0.8;
/**
 * The owner's emails to the list (Admin > Send news) stop at this smaller share: a long one goes on for days, and would otherwise take
 * every place news has each day before the emails shoppers asked for about one item (restock alerts, new arrivals) get a turn.
 */
export const BROADCAST_SHARE = 0.6;
/** An email taken from the queue longer ago than this was never settled (its server stopped): it may be taken again. */
const CLAIM_MINUTES = 10;

export interface QueuedEmail {
  id: number;
  to_email: string;
  subject: string;
  html: string;
  kind: EmailKind;
  /** Where a reply goes, for an email that names someone else than the shop (the contact form); else null. */
  reply_to?: string | null;
  /** The key its first try was sent with, if it was tried. */
  idempotency_key: string | null;
}

/** Counts real emails sent (per UTC day) and keeps the ones that would go over Resend's limits until they reset. */
@Injectable()
export class EmailQuotaService {
  constructor(private readonly db: Db) {}

  /** Sent today and this month (UTC), and the limits (0 = none). */
  async usage() {
    const row = await this.db.one<{ today: number; month: number }>(
      `select coalesce(sum(sent) filter (where day = (now() at time zone 'utc')::date), 0)::int as today,
              coalesce(sum(sent), 0)::int as month
         from public.email_usage
        where day >= date_trunc('month', now() at time zone 'utc')::date`,
    );
    return {
      today: row?.today ?? 0,
      month: row?.month ?? 0,
      dailyLimit: resendDailyLimit(),
      monthlyLimit: resendMonthlyLimit(),
    };
  }

  /** How many more emails of this kind may go out right now (Infinity when there are no limits). */
  room(kind: EmailKind) {
    return this.roomWithin(kind === 'news' ? NEWS_SHARE : 1);
  }

  /** How many more of the owner's emails to the list may go out right now (Infinity when there are no limits). */
  broadcastRoom() {
    return this.roomWithin(BROADCAST_SHARE);
  }

  private async roomWithin(share: number) {
    const u = await this.usage();
    const daily = u.dailyLimit ? Math.floor(u.dailyLimit * share) - u.today : Infinity;
    const monthly = u.monthlyLimit ? Math.floor(u.monthlyLimit * share) - u.month : Infinity;
    return Math.max(0, Math.min(daily, monthly));
  }

  async count() {
    await this.db.exec(
      `insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, 1)
       on conflict (day) do update set sent = public.email_usage.sent + 1`,
    );
  }

  /**
   * Takes one of today's places (UTC day) for a message from the website's contact form; false when `limit` of them are taken. Counted in
   * the database, so a restart or a second server does not start again from none.
   */
  async takeContactPlace(limit: number) {
    if (limit <= 0) return false;
    const row = await this.db.one(
      `insert into public.email_usage as u (day, contact) values ((now() at time zone 'utc')::date, 1)
       on conflict (day) do update set contact = u.contact + 1 where u.contact < $1
       returning contact`,
      [limit],
    );
    return Boolean(row);
  }

  /** Gives the place back when the message could not be sent after all. */
  async giveContactPlaceBack() {
    await this.db.exec(
      `update public.email_usage set contact = greatest(0, contact - 1)
        where day = (now() at time zone 'utc')::date`,
    );
  }

  async enqueue(
    to: string,
    subject: string,
    html: string,
    kind: EmailKind,
    error?: string,
    idempotencyKey?: string,
    replyTo?: string,
  ) {
    // reply_to is named only when there is one: receipts must still be kept if that column's migration has not run
    await this.db.exec(
      `insert into public.email_queue (to_email, subject, html, kind, priority, last_error, idempotency_key${replyTo ? ', reply_to' : ''})
       values ($1, $2, $3, $4, $5, $6, $7${replyTo ? ', $8' : ''})`,
      [
        to,
        subject,
        html,
        kind,
        PRIORITY[kind],
        error?.slice(0, 300) ?? null,
        idempotencyKey ?? null,
        ...(replyTo ? [replyTo] : []),
      ],
    );
  }

  /**
   * Takes up to `limit` waiting emails to send now, most important and oldest first. Taken in one step, so two servers (during a
   * deploy) never take the same one; an email whose server stopped before settling it is free again after CLAIM_MINUTES.
   */
  claim(limit: number) {
    // every column, not reply_to by name, for the same reason as in enqueue
    return this.db.many<QueuedEmail>(
      `with next as materialized (
         select id from public.email_queue
          where sent_at is null and failed_at is null
            and (next_try_at is null or next_try_at <= now())
            and (sending_at is null or sending_at < now() - make_interval(mins => $2))
          order by priority, created_at, id limit $1
          for update skip locked
       ), taken as (
         update public.email_queue q set sending_at = now() from next where q.id = next.id
         returning q.*
       )
       select * from taken
        order by priority, created_at, id`,
      [limit, CLAIM_MINUTES],
    );
  }

  /** Gives back emails that were taken but not tried, or told to wait: a later round takes them, and it does not count as a try. */
  async release(ids: number[], error?: string) {
    if (!ids.length) return;
    await this.db.exec(
      `update public.email_queue set sending_at = null, last_error = coalesce($2, last_error)
        where id = any($1::bigint[])`,
      [ids, error?.slice(0, 300) ?? null],
    );
  }

  async markSent(id: number) {
    await this.db.exec('update public.email_queue set sent_at = now() where id = $1', [id]);
  }

  /** This try did not work: the next one is 10 minutes later, then 20, 40 and so on, at most 6 hours. */
  async markFailed(id: number, error: string) {
    await this.db.exec(
      `update public.email_queue
          set attempts = attempts + 1, last_error = $2, sending_at = null,
              next_try_at = now() + make_interval(mins => least(10 * power(2, least(attempts, 10)), 360)::int)
        where id = $1`,
      [id, error.slice(0, 300)],
    );
  }

  /** Resend refuses this email itself: it is not tried again. */
  async markRefused(id: number, error: string) {
    await this.db.exec(
      `update public.email_queue
          set attempts = attempts + 1, last_error = $2, sending_at = null, failed_at = now()
        where id = $1`,
      [id, error.slice(0, 300)],
    );
  }

  /** How many emails were given up in the last 30 days, for Admin > Dashboard. */
  async refusedLately() {
    const row = await this.db.one<{ n: number }>(
      `select count(*)::int as n from public.email_queue where failed_at > now() - interval '30 days'`,
    );
    return row?.n ?? 0;
  }

  /** For Admin > Dashboard: how many wait, by kind, and since when. */
  async waitingSummary() {
    const rows = await this.db.many<{ kind: EmailKind; n: number; oldest: string }>(
      `select kind, count(*)::int as n, min(created_at) as oldest from public.email_queue
        where sent_at is null and failed_at is null group by kind`,
    );
    const byKind = { code: 0, order: 0, welcome: 0, news: 0 } as Record<EmailKind, number>;
    for (const r of rows) byKind[r.kind] = r.n;
    const oldest = rows.map((r) => r.oldest).sort()[0] ?? null;
    return { total: rows.reduce((s, r) => s + r.n, 0), byKind, oldestAt: oldest };
  }
}
