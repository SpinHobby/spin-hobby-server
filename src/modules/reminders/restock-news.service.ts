import { Injectable, Logger } from '@nestjs/common';
import { AppError, errorText } from '../../common/errors.js';
import { restockEmailsOn } from '../../config/email.config.js';
import { Db } from '../../database/db.service.js';
import type { StorefrontProductRow } from '../../database/rows.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { BUYABLE_SQL } from '../catalog/catalog.service.js';
import { QuoteService } from '../orders/quote.service.js';

/** An alert older than this is never emailed by itself, so switching this on does not write to people who asked long ago. */
const ALERT_LASTS_DAYS = 180;
/** At most one round of emails per product in this many minutes, for a stock count that goes up and down. */
const PRODUCT_PAUSE_MINUTES = 60;
/** At most this many emails tried in one round, so turning it on cannot use up the day's emails, nor an outage call Resend for every alert. */
const PER_ROUND = 20;

/** Variations with a counted unit, of products a shopper can buy now (never hidden, closed, sold out or still a pre-order). */
const IN_STOCK = `public.catalog_variations v
     join public.inventory_snapshots i on i.square_variation_id = v.square_variation_id and i.quantity > 0
     join (select * from public.storefront_products where ${BUYABLE_SQL}) p on p.id = v.square_item_id and v.is_sellable`;

/** An alert (a) that can still be emailed by itself: asked in the last ALERT_LASTS_DAYS before $1, with no stop from its address since. */
const STILL_WAITING = `a.notified_at is null
          and a.created_at > $1::timestamptz - make_interval(days => ${ALERT_LASTS_DAYS})
          and not exists (select 1 from public.marketing_stops s where s.email = a.email and s.stopped_at >= a.created_at)`;

/** One waiting "Notify me". `asked_at` tells two askings of the same alert apart. */
interface WaitingAlert {
  id: string;
  email: string;
  asked_at: string;
}
/** An alert whose item is in stock, with the product as the storefront has it. */
type DueAlert = StorefrontProductRow & {
  alert_id: string;
  email: string;
  asked_at: string;
  alert_variation_id: string;
  quantity: number;
};

/**
 * "It's back in stock" emails to everyone who pressed "Notify me": sent for one product when staff press the button, and, with
 * RESTOCK_EMAILS on, by themselves once the item can be bought again. Works from the stock as it is now, so it does not matter
 * whether Square, the admin or a refund put the unit back.
 */
@Injectable()
export class RestockNewsService {
  private readonly logger = new Logger(RestockNewsService.name);
  /** Alerts whose last email did not go, and when it was tried. Kept in memory: after a restart they get their old turn once more. */
  private readonly refused = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
    private readonly quotes: QuoteService,
  ) {}

  /** Why no restock email is sent by itself right now, or null when they are. */
  off(): string | null {
    if (!restockEmailsOn()) return 'RESTOCK_EMAILS is not on';
    if (!this.email.configured) return 'no email set up';
    return null;
  }

  /** Whether a shopper could buy this variation now: in stock, on the shop, and not all held by open checkouts. */
  async inStock(variationId: string) {
    const row = await this.db.one<{ quantity: number }>(
      `select i.quantity from ${IN_STOCK} where v.square_variation_id = $1`,
      [variationId],
    );
    if (!row) return false;
    const held = await this.quotes.held([variationId]);
    return row.quantity > (held.get(variationId) ?? 0);
  }

  /** Emails everyone waiting for this product, whatever its stock (staff decide). Returns how many emails went out or were queued. */
  async notifyAll(squareItemId: string, productName: string) {
    const waiting = await this.db.many<WaitingAlert>(
      `select a.id, a.email, a.created_at as asked_at from public.stock_alerts a
         join public.catalog_variations v on v.square_variation_id = a.square_variation_id
        where v.square_item_id = $1 and a.notified_at is null`,
      [squareItemId],
    );
    if (waiting.length && !this.email.configured)
      throw new AppError('Restock email is not configured.', 503);
    const listing = await this.db.one<StorefrontProductRow>(
      'select * from public.storefront_products where id = $1',
      [squareItemId],
    );
    let sent = 0;
    for (const alert of waiting) {
      const result = await this.sendOne(alert, productName, listing, { queue: true });
      if (result === 'sent' || result === 'queued') sent++;
    }
    return sent;
  }

  /**
   * The alerts to email now, oldest first: still waiting, the item in stock, and nobody emailed about that product in the last
   * PRODUCT_PAUSE_MINUTES (by staff or by itself).
   */
  private due(now: Date) {
    return this.db.many<DueAlert>(
      `select p.*, i.quantity, a.id as alert_id, a.email, a.created_at as asked_at, a.square_variation_id as alert_variation_id
         from ${IN_STOCK}
         join public.stock_alerts a on a.square_variation_id = v.square_variation_id
        where ${STILL_WAITING}
          and not exists (select 1 from public.stock_alerts told
                            join public.catalog_variations tv on tv.square_variation_id = told.square_variation_id
                           where tv.square_item_id = v.square_item_id
                             and told.notified_at > $1::timestamptz - make_interval(mins => $2))
        order by a.created_at, a.id`,
      [now.toISOString(), PRODUCT_PAUSE_MINUTES],
    );
  }

  /**
   * The products this address needs no other email about: a restock email has told it, or will by itself in this or a later round
   * because the item is in stock.
   */
  async toldAbout(email: string, now: Date) {
    const rows = await this.db.many<{ id: string }>(
      `select distinct av.square_item_id as id from public.stock_alerts a
         join public.catalog_variations av on av.square_variation_id = a.square_variation_id
        where a.email = $2
          and (a.notified_at is not null
               or ($3 and ${STILL_WAITING}
                   and a.square_variation_id in (select v.square_variation_id from ${IN_STOCK})))`,
      [now.toISOString(), email, this.off() === null],
    );
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Sends the restock emails that are due. Returns how many went out. Never queues: a queued email would go out later, when the item
   * may have sold again. When Resend's limit for news is near, or the mail provider cannot be reached, the round stops and the
   * alerts wait for a later one. An address the provider refuses is passed over and from then on tried after all the others, so it
   * cannot keep them waiting.
   */
  async sendDue(now = new Date()) {
    if (this.off()) return 0;
    const lastRefused = (alert: DueAlert) => this.refused.get(alert.alert_id) ?? 0;
    const due = (await this.due(now)).sort((a, b) => lastRefused(a) - lastRefused(b));
    const held = await this.quotes.held([...new Set(due.map((a) => a.alert_variation_id))]);
    let tried = 0;
    let sent = 0;
    for (const alert of due) {
      if (tried >= PER_ROUND || (await this.email.willQueue('news'))) break;
      if (alert.quantity <= (held.get(alert.alert_variation_id) ?? 0)) continue;
      tried++;
      const result = await this.sendOne(
        { id: alert.alert_id, email: alert.email, asked_at: alert.asked_at },
        alert.name,
        alert,
        { queue: false, now },
      ).catch((e: unknown) => {
        this.logger.warn(`Restock emails stopped for this round: ${errorText(e)}`);
        return 'no-room' as const;
      });
      if (result === 'no-room') break;
      if (result === 'failed') this.refused.set(alert.alert_id, now.getTime());
      if (result === 'sent') {
        this.refused.delete(alert.alert_id);
        sent++;
      }
    }
    if (sent) this.logger.log(`Sent ${sent} restock email${sent === 1 ? '' : 's'}.`);
    return sent;
  }

  /**
   * Sends one alert's email, or nothing ('taken') when another press, round or server has it. The alert is marked as notified before
   * the email goes, so it can never be sent twice, and marked as waiting again when the email did not go. A crash between the two
   * leaves it marked: that shopper is not emailed unless they ask again.
   */
  private async sendOne(
    alert: WaitingAlert,
    productName: string,
    listing: StorefrontProductRow | null,
    { queue, now = new Date() }: { queue: boolean; now?: Date },
  ) {
    const mine = await this.db.one(
      'update public.stock_alerts set notified_at = $2 where id = $1 and notified_at is null returning id',
      [alert.id, now.toISOString()],
    );
    if (!mine) return 'taken' as const;
    let gone = false;
    try {
      const result = await this.email.deliver(
        alert.email,
        `${productName} is back at Spin Hobby`,
        this.email.restockHtml(productName, listing),
        'news',
        // the provider may have taken an email whose answer was lost: the same key on the next try does not send it again
        { queue, idempotencyKey: `restock-${alert.id}-${Date.parse(alert.asked_at)}` },
      );
      gone = result === 'sent' || result === 'queued';
      return result;
    } finally {
      if (!gone)
        await this.db.exec('update public.stock_alerts set notified_at = null where id = $1', [
          alert.id,
        ]);
    }
  }
}
