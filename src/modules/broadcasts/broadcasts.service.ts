import { Injectable, Logger } from '@nestjs/common';
import { AppError, errorText, notFound } from '../../common/errors.js';
import { broadcastsOn, shopMailingAddress } from '../../config/email.config.js';
import { Db, type Queryable } from '../../database/db.service.js';
import type { StorefrontProductRow } from '../../database/rows.js';
import { EmailQuotaService } from '../../integrations/email/email-quota.service.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { csvCell } from '../admin/orders/orders-export.service.js';
import { MailingListService, ON_THE_LIST } from '../mailing-list/mailing-list.service.js';
import { broadcastHtml } from './broadcast.email.js';
import type { SaveBroadcastDto } from './dto/broadcast.dto.js';

/** At most this many emails in one round (a round starts every minute: broadcasts.scheduler.ts). */
const PER_ROUND = 50;
/**
 * The wait between two emails. Resend takes only a few a second from the whole account, and a sign-in code it turns away waits ten
 * minutes in the queue, so a broadcast leaves room between its own.
 */
const PACE_MS = 500;
/** This many emails in a row that did not go out stop the broadcast: the mail provider has a problem, and the rest should wait. */
const STOP_AFTER_FAILURES = 3;
/** An email still unsettled after this many minutes was being sent when the server stopped. */
const LOST_AFTER_MINUTES = 10;
/** The unsubscribe link in a preview or a test belongs to nobody, so trying it unsubscribes no one. */
const SAMPLE_STOP_TOKEN = '00000000-0000-0000-0000-000000000000';

interface BroadcastRow {
  id: string;
  subject: string;
  body: string;
  product_ids: string[];
  status: 'draft' | 'sending' | 'stopped' | 'sent';
  stop_reason: string | null;
  tested_at: string | null;
  started_at: string | null;
  finished_at: string | null;
}

/** How many of a broadcast's people are where. `remaining` are the waiting ones it would still go to. */
interface Tally {
  sent: number;
  skipped: number;
  failed: number;
  waiting: number;
  remaining: number;
}

type Content = Pick<BroadcastRow, 'subject' | 'body' | 'product_ids'>;
type Claim = Content & { id: string; email: string };

const TALLY = `
  count(*) filter (where r.status = 'sent')::int as sent,
  count(*) filter (where r.status = 'skipped')::int as skipped,
  count(*) filter (where r.status = 'failed')::int as failed,
  count(*) filter (where r.status in ('waiting', 'claimed'))::int as waiting,
  count(*) filter (where r.status = 'waiting' and exists (
    select 1 from public.mailing_list m where m.email = r.email and ${ON_THE_LIST}))::int as remaining`;

const view = (b: BroadcastRow & Tally) => ({
  id: b.id,
  subject: b.subject,
  body: b.body,
  productIds: b.product_ids,
  status: b.status,
  stopReason: b.stop_reason,
  testedAt: b.tested_at,
  startedAt: b.started_at,
  finishedAt: b.finished_at,
  sent: b.sent,
  skipped: b.skipped,
  failed: b.failed,
  waiting: b.waiting,
  remaining: b.remaining,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * "Send news": an email the owner writes to the shop's confirmed email list. Off unless EMAIL_BROADCASTS is on and the shop's mailing
 * address is set. The owner first sends it to themselves, then confirms the number of people; from then on the people waiting are rows
 * in broadcast_recipients, sent a few at a time as their share of Resend's limits allows. Never through the shared email queue: each
 * address is checked against the list again at the moment its email goes. Each email is claimed before it is sent and never sent again
 * whatever happens next, so a crash or two servers during a deploy can cost someone an email but never send it twice.
 */
@Injectable()
export class BroadcastsService {
  private readonly logger = new Logger(BroadcastsService.name);
  private sending = false;

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
    private readonly quota: EmailQuotaService,
    private readonly list: MailingListService,
  ) {}

  /** Why nothing can be sent right now, or null when it can. */
  off(): string | null {
    if (!broadcastsOn()) return 'EMAIL_BROADCASTS is not on';
    if (!shopMailingAddress()) return 'SHOP_MAILING_ADDRESS is not set';
    if (!this.email.configured) return 'no email set up';
    return null;
  }

  /** Every broadcast (newest first), how many people one would go to now, and how many emails to the list still fit today. */
  async overview() {
    const rows = await this.db.many<BroadcastRow & Tally>(
      `select b.*, ${TALLY} from public.broadcasts b
         left join public.broadcast_recipients r on r.broadcast_id = b.id
        group by b.id order by b.created_at desc limit 200`,
    );
    const room = await this.room();
    return {
      off: this.off(),
      ...(await this.list.reach()),
      /** null: no limit. */
      roomNow: Number.isFinite(room) ? room : null,
      broadcasts: rows.map(view),
    };
  }

  /** How many more emails to the list may go out right now (Infinity when there are no limits). */
  private async room() {
    return this.email.limited ? this.quota.broadcastRoom() : Infinity;
  }

  async create(adminId: string, input: SaveBroadcastDto) {
    const row = await this.db.one<{ id: string }>(
      `insert into public.broadcasts (subject, body, product_ids, created_by) values ($1, $2, $3, $4) returning id`,
      [input.subject, input.body, input.productIds, adminId],
    );
    return this.one(row!.id);
  }

  /** Replaces a draft's words and products. Any change asks for a new test. */
  async update(id: string, input: SaveBroadcastDto) {
    const row = await this.db.one(
      `update public.broadcasts set subject = $2, body = $3, product_ids = $4, updated_at = now(),
              tested_at = case when (subject, body, product_ids) = ($2, $3, $4::text[]) then tested_at end
        where id = $1 and status = 'draft' returning id`,
      [id, input.subject, input.body, input.productIds],
    );
    if (!row) await this.refuseUnlessDraft(id);
    return this.one(id);
  }

  /** Deletes a draft. One that has started stays, as the record of who was sent what. */
  async remove(id: string) {
    const row = await this.db.one<{ subject: string }>(
      `delete from public.broadcasts where id = $1 and status = 'draft' returning subject`,
      [id],
    );
    return row ?? this.refuseUnlessDraft(id);
  }

  /** The email exactly as it would go out now, and the picked products it leaves out because they can't be bought any more. */
  async preview(id: string) {
    const b = await this.one(id);
    const products = await this.products(b.productIds);
    const shown = new Set(products.map((p) => p.id));
    return {
      subject: b.subject,
      html: this.email.page(broadcastHtml(b.body, products, SAMPLE_STOP_TOKEN), 'news'),
      leftOut: b.productIds.filter((p) => !shown.has(p)),
    };
  }

  /** Sends a draft to the owner asking, and only them. Until these exact words have been, the list cannot get them. */
  async test(id: string, to: string) {
    this.assertOn();
    const b = await this.one(id);
    if (b.status !== 'draft') throw this.started();
    if (this.email.heldBack(to))
      throw new AppError(
        `This server never sends real email to ${to}: it is a sample address, or not on EMAIL_ALLOWLIST.`,
        409,
        'TEST_HELD_BACK',
      );
    const content = { subject: b.subject, body: b.body, product_ids: b.productIds };
    const result = await this.deliver(
      to,
      { ...content, subject: `[Test] ${b.subject}` },
      SAMPLE_STOP_TOKEN,
    );
    if (result === 'no-room')
      throw new AppError(
        "Today's or this month's email limit for news is reached, so the test was not sent. Try again after it resets.",
        409,
        'EMAIL_LIMIT',
      );
    if (result !== 'sent')
      throw new AppError(
        'The test email could not be sent. Try again in a minute.',
        503,
        'EMAIL_FAILED',
      );
    // only if nobody changed it while the test was on its way
    await this.db.exec(
      `update public.broadcasts set tested_at = now()
        where id = $1 and status = 'draft' and (subject, body, product_ids) = ($2, $3, $4::text[])`,
      [id, content.subject, content.body, content.product_ids],
    );
    return this.one(id);
  }

  /**
   * The owner's yes, with the number of people the confirmation showed: starts a tested draft, or carries on a stopped one with the
   * people still waiting. Refused when that number has changed, so what was confirmed is what happens.
   */
  async send(id: string, recipients: number) {
    this.assertOn();
    await this.db.transaction(async (tx) => {
      const b = await this.db.one<BroadcastRow>(
        'select * from public.broadcasts where id = $1 for update',
        [id],
        tx,
      );
      if (!b) throw notFound('Broadcast');
      if (b.status !== 'draft' && b.status !== 'stopped') throw this.started();
      if (!b.tested_at)
        throw new AppError(
          'Send yourself a test of this version first, and read it.',
          409,
          'TEST_FIRST',
        );
      if (b.status === 'draft')
        await this.db.exec(
          `insert into public.broadcast_recipients (broadcast_id, email)
           select $1, m.email from public.mailing_list m where ${ON_THE_LIST}`,
          [id],
          tx,
        );
      const { remaining } = await this.tally(id, tx);
      if (remaining !== recipients)
        throw new AppError(
          `The list has changed: this would now go to ${remaining}, not ${recipients}. Check the number and confirm again.`,
          409,
          'RECIPIENTS_CHANGED',
          { recipients: remaining },
        );
      if (b.status === 'draft' && !remaining)
        throw new AppError('Nobody is on the confirmed email list yet.', 409, 'NO_RECIPIENTS');
      await this.db.exec(
        `update public.broadcasts set status = 'sending', stop_reason = null, started_at = coalesce(started_at, now()), updated_at = now()
          where id = $1`,
        [id],
        tx,
      );
    });
    return this.one(id);
  }

  /** Stops a broadcast: at most the email going out this moment still goes. Works with sending switched off too. */
  async stop(id: string) {
    await this.db.exec(
      `update public.broadcasts set status = 'stopped', updated_at = now() where id = $1 and status = 'sending'`,
      [id],
    );
    return this.one(id);
  }

  /** Who a broadcast went to, and who it did not reach and why, as CSV. */
  async recipientsCsv(id: string) {
    await this.one(id);
    const rows = await this.db.many<{
      email: string;
      status: string;
      sent_at: string | null;
      detail: string | null;
    }>(
      `select email, status, sent_at, detail from public.broadcast_recipients
        where broadcast_id = $1 order by sent_at nulls last, email`,
      [id],
    );
    const lines = rows.map((r) =>
      [r.email, r.status, r.sent_at && new Date(r.sent_at).toISOString(), r.detail]
        .map((v) => csvCell(v))
        .join(','),
    );
    return ['email,status,sent_at,detail', ...lines].join('\r\n') + '\r\n';
  }

  /** Sends what is waiting, oldest broadcast first, while there is room for it. Returns how many went out. */
  async sendDue({ paceMs = PACE_MS } = {}) {
    if (this.sending || this.off()) return 0;
    this.sending = true;
    try {
      await this.settleLost();
      const sent = await this.round(paceMs);
      await this.finish();
      if (sent) this.logger.log(`Sent ${sent} news email${sent === 1 ? '' : 's'} to the list.`);
      return sent;
    } finally {
      this.sending = false;
    }
  }

  private async round(paceMs: number) {
    let sent = 0;
    let failures = 0;
    for (let i = 0; i < PER_ROUND; i++) {
      if ((await this.room()) <= 0) break;
      const claim = await this.claim();
      if (!claim) break;
      const stopToken = await this.list.stopTokenOf(claim.email);
      if (!stopToken) {
        await this.settle(claim, 'skipped', 'No longer on the list');
        continue;
      }
      if (this.email.heldBack(claim.email)) {
        await this.settle(claim, 'skipped', 'Sample address, or not on EMAIL_ALLOWLIST');
        continue;
      }
      const result = await this.deliver(claim.email, claim, stopToken);
      if (result === 'no-room') {
        // not sent and not kept by Resend: this person waits for a later round
        await this.settle(claim, 'waiting', null);
        break;
      }
      if (result === 'sent') {
        await this.settle(claim, 'sent', null);
        sent++;
        failures = 0;
      } else {
        await this.settle(claim, 'failed', result);
        if (++failures === STOP_AFTER_FAILURES) {
          await this.stopItself(claim.id);
          break;
        }
      }
      await sleep(paceMs);
    }
    return sent;
  }

  /** One email of a broadcast: 'sent', 'no-room' (Resend's limit: not sent), or why it did not go. */
  private async deliver(to: string, content: Content, stopToken: string) {
    const html = broadcastHtml(content.body, await this.products(content.product_ids), stopToken);
    const result = await this.email
      .deliver(to, content.subject, html, 'news', { queue: false })
      .catch((e: unknown) => `No answer from the mail provider: ${errorText(e)}`);
    return result === 'failed' ? 'The mail provider refused it' : result;
  }

  /** The picked products that can be bought now, in the owner's order, at today's prices. */
  private products(ids: string[]) {
    return this.db.many<StorefrontProductRow>(
      `select p.* from public.storefront_products p
        where p.id = any($1::text[]) and p.status in ('in', 'low', 'pre') and p.price_cents > 0
        order by array_position($1::text[], p.id)`,
      [ids],
    );
  }

  /** Takes the next waiting person off the queue for this server alone, with what they are to be sent. */
  private claim() {
    return this.db.one<Claim>(
      `update public.broadcast_recipients r set status = 'claimed', claimed_at = now()
         from (select w.broadcast_id, w.email, b.subject, b.body, b.product_ids
                 from public.broadcast_recipients w
                 join public.broadcasts b on b.id = w.broadcast_id
                where w.status = 'waiting' and b.status = 'sending'
                order by b.started_at, w.broadcast_id, w.email
                limit 1 for update of w skip locked) next
        where r.broadcast_id = next.broadcast_id and r.email = next.email
        returning next.broadcast_id as id, next.email, next.subject, next.body, next.product_ids`,
    );
  }

  private settle(
    claim: Claim,
    status: 'waiting' | 'sent' | 'skipped' | 'failed',
    detail: string | null,
  ) {
    return this.db.exec(
      `update public.broadcast_recipients set status = $3, detail = $4, sent_at = case when $3 = 'sent' then now() end
        where broadcast_id = $1 and email = $2`,
      [claim.id, claim.email, status, detail],
    );
  }

  /** Emails a server was sending when it stopped: nobody knows whether they went, so they are not sent again. */
  private settleLost() {
    return this.db.exec(
      `update public.broadcast_recipients set status = 'failed',
              detail = 'The server stopped while sending it, so it may or may not have arrived'
        where status = 'claimed' and claimed_at < now() - make_interval(mins => $1)`,
      [LOST_AFTER_MINUTES],
    );
  }

  private async stopItself(id: string) {
    const reason = `${STOP_AFTER_FAILURES} emails in a row could not be sent, so the rest were kept back.`;
    await this.db.exec(
      `update public.broadcasts set status = 'stopped', stop_reason = $2, updated_at = now() where id = $1 and status = 'sending'`,
      [id, reason],
    );
    this.logger.warn(`A broadcast stopped itself: ${reason}`);
  }

  /** A started broadcast with nobody left to send to is done. */
  private finish() {
    return this.db.exec(
      `update public.broadcasts b set status = 'sent', stop_reason = null, finished_at = now(), updated_at = now()
        where b.status in ('sending', 'stopped') and not exists (
          select 1 from public.broadcast_recipients r where r.broadcast_id = b.id and r.status in ('waiting', 'claimed'))`,
    );
  }

  private async tally(id: string, tx?: Queryable) {
    const row = await this.db.one<Tally>(
      `select ${TALLY} from public.broadcast_recipients r where r.broadcast_id = $1`,
      [id],
      tx,
    );
    return row!;
  }

  private async one(id: string) {
    const row = await this.db.one<BroadcastRow>('select * from public.broadcasts where id = $1', [
      id,
    ]);
    if (!row) throw notFound('Broadcast');
    return view({ ...row, ...(await this.tally(id)) });
  }

  private assertOn() {
    const off = this.off();
    if (off)
      throw new AppError(
        `Sending news is switched off on this server: ${off}.`,
        403,
        'BROADCASTS_OFF',
      );
  }

  private started() {
    return new AppError(
      'This email has already been sent or is being sent.',
      409,
      'BROADCAST_STARTED',
    );
  }

  /** After a change that only a draft allows found none: not there, or no longer a draft. */
  private async refuseUnlessDraft(id: string): Promise<never> {
    await this.one(id);
    throw this.started();
  }
}
