import { Injectable, Logger } from '@nestjs/common';
import { reviewRequestDays, shopMailingAddress } from '../../config/email.config.js';
import { Db } from '../../database/db.service.js';
import { EmailService } from '../../integrations/email/email.service.js';

/** An order that shipped longer ago than this is never asked about: a request months late reads as a mistake. */
export const TOO_OLD_DAYS = 45;
/** At most this many requests in one round, so a first run after a quiet month cannot use up the day's emails. */
const PER_ROUND = 20;

/**
 * "How is your order?": one email, some days after an order shipped (REVIEW_REQUEST_DAYS), asking for a review of what was in it.
 * The shopper did not ask for this email, so it is sent only when the shop's mailing address is set (the law wants it on the
 * email), never to an address that said stop, never twice for an order, and not for items already reviewed.
 */
@Injectable()
export class ReviewRequestService {
  private readonly logger = new Logger(ReviewRequestService.name);

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
  ) {}

  /** Why no request is sent right now, or null when they are. */
  off(): string | null {
    if (!reviewRequestDays()) return 'REVIEW_REQUEST_DAYS is 0';
    if (!shopMailingAddress()) return 'SHOP_MAILING_ADDRESS is not set';
    if (!this.email.configured) return 'no email set up';
    return null;
  }

  /** Sends the requests that are due. Returns how many went out. */
  async sendDue(now = new Date()) {
    if (this.off()) return 0;
    const due = await this.db.many<{ id: number; billing_email: string; review_token: string }>(
      `select o.id, o.billing_email, o.review_token from public.orders o
        where o.status = 'shipped' and o.review_request_at is null
          and o.shipped_at < $1::timestamptz - make_interval(days => $2)
          and o.shipped_at > $1::timestamptz - make_interval(days => $3)
          and not exists (select 1 from public.email_opt_outs x where x.email = o.billing_email)
        order by o.shipped_at
        limit $4`,
      [now.toISOString(), reviewRequestDays(), TOO_OLD_DAYS, PER_ROUND],
    );
    let sent = 0;
    for (const order of due) {
      if (await this.email.willQueue('news')) break; // near Resend's limit: the rest wait for a later round
      // marked first, so a crash, a slow mail provider or a second server can never ask twice
      const marked = await this.db.one(
        `update public.orders set review_request_at = $2
          where id = $1 and review_request_at is null returning id`,
        [order.id, now.toISOString()],
      );
      if (!marked) continue;
      // one row per product, and only what this order has not reviewed yet
      const items = await this.db.many<{ id: string; name: string; imageUrl: string | null }>(
        `select distinct on (i.square_item_id) i.square_item_id as id, i.name, i.image_url as "imageUrl"
           from public.order_items i
          where i.order_id = $1
            and not exists (select 1 from public.product_reviews r
                             where r.order_id = i.order_id and r.square_item_id = i.square_item_id)
          order by i.square_item_id, i.id`,
        [order.id],
      );
      if (!items.length) continue;
      // never queued: a queued request would go out later, perhaps after the shopper said stop or wrote the review
      const result = await this.email
        .deliver(
          order.billing_email,
          'How is your Spin Hobby order?',
          this.email.reviewRequestHtml(order.id, items, order.review_token),
          'news',
          { queue: false },
        )
        .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      if (result === 'sent') {
        sent++;
        continue;
      }
      if (result === 'no-room') {
        // not sent and not kept: take the mark back, so a later round checks the order again and asks
        await this.db.exec(
          'update public.orders set review_request_at = null where id = $1 and review_request_at = $2',
          [order.id, now.toISOString()],
        );
        break;
      }
      // it may still have left, so it is not tried again
      this.logger.warn(
        `A review request was not sent (${result === 'failed' ? 'the mail provider refused it' : result}); it will not be tried again.`,
      );
    }
    if (sent) this.logger.log(`Asked ${sent} shopper${sent === 1 ? '' : 's'} for a review.`);
    return sent;
  }

  /** Stops these emails (and cart reminders) for the shopper behind an order's token, now and later. */
  async stop(token: string) {
    const row = await this.db.one<{ billing_email: string }>(
      'select billing_email from public.orders where review_token = $1',
      [token],
    );
    if (!row) return false;
    await this.db.exec(
      'insert into public.email_opt_outs (email) values ($1) on conflict do nothing',
      [row.billing_email],
    );
    // kept apart from email_opt_outs, which ticking the cart box can clear: a yes to cart reminders is not a yes to marketing email
    await this.db.exec(
      'insert into public.marketing_stops (email) values ($1) on conflict (email) do update set stopped_at = now()',
      [row.billing_email],
    );
    return true;
  }
}
