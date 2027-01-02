import { Injectable, Logger } from '@nestjs/common';
import { AppError, errorText, notFound } from '../../../common/errors.js';
import { Db } from '../../../database/db.service.js';
import type { StorefrontProductRow } from '../../../database/rows.js';
import { EmailService } from '../../../integrations/email/email.service.js';
import { publicProduct } from '../../catalog/product.mapper.js';
import { itemHoldsOn, orderHoldMinutes } from '../../../config/orders.config.js';
import { HOLD_OPEN, checkoutHolds, withoutKept } from '../../orders/item-holds.js';
import { lockStock } from '../../orders/lock-stock.js';
import { newHoldToken } from '../../orders/own-hold.js';
import { QuoteService } from '../../orders/quote.service.js';
import { AdminLog } from '../admin-log.service.js';
import type { AnswerRequestDto } from './dto/answer-request.dto.js';

interface WaitingRow {
  id: string;
  square_item_id: string;
  product_name: string;
  email: string;
  note: string | null;
  created_at: string;
}

interface HoldRow {
  id: string;
  variation_id: string;
  product_id: string | null;
  product_name: string | null;
  asked_name: string;
  email: string;
  expires_at: string;
  order_id: number | null;
  in_order: boolean;
  quantity: number | null;
  listed: boolean;
}

/** An item kept for one shopper, made before their email goes: the link's token, and until when. */
interface Kept {
  requestId: string;
  token: string;
  until: string;
}

/** The "Ask us to find one" requests shoppers left on sold items (item_requests): what is wanted most, and the shop's answer. */
@Injectable()
export class AdminRequestsService {
  private readonly logger = new Logger(AdminRequestsService.name);

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
    private readonly log: AdminLog,
    private readonly quotes: QuoteService,
  ) {}

  /** The waiting requests by item, the most wanted first (then the newest ask). */
  async waiting() {
    const rows = await this.db.many<WaitingRow>(
      `select id, square_item_id, product_name, email, note, created_at
         from public.item_requests where status = 'waiting' order by created_at desc`,
    );
    const ids = [...new Set(rows.map((r) => r.square_item_id))];
    const products = ids.length
      ? await this.db.many<StorefrontProductRow>(
          'select * from public.storefront_products where id = any($1::text[])',
          [ids],
        )
      : [];
    // a product whose last unit is kept for someone can't be bought: shown as sold out, as shoppers see it
    const byId = new Map(
      (await withoutKept(this.db, products.map(publicProduct))).map((p) => [p.id, p]),
    );
    return ids
      .map((id) => {
        const asks = rows.filter((r) => r.square_item_id === id);
        const product = byId.get(id);
        return {
          productId: id,
          // the product's name now, or what it was called when asked (it may be gone)
          name: product?.name ?? asks[0].product_name,
          image: product?.images?.[0] ?? null,
          status: product?.status ?? null,
          count: asks.length,
          latestAt: asks[0].created_at,
          requests: asks.map((r) => ({
            id: r.id,
            email: r.email,
            note: r.note,
            createdAt: r.created_at,
          })),
        };
      })
      .sort((a, b) => b.count - a.count || (a.latestAt < b.latestAt ? 1 : -1));
  }

  /** How many requests wait, for the Admin's menu. */
  async count() {
    const row = await this.db.one<{ count: number }>(
      "select count(*)::int as count from public.item_requests where status = 'waiting'",
    );
    return row?.count ?? 0;
  }

  /**
   * Emails everyone waiting for this item the shop's answer and closes their requests. Each request is closed before its email goes, as
   * the email says it is the only one: pressing again never sends a second. Returns how many went out (`sent`), were refused and
   * still wait (`failed`), or got no answer from the mail provider and may have left (`unsure`: closed, not sent again).
   * With ITEM_HOLDS on, staff may pick one of them to keep one unit for (`holdRequestId`, `holdDays`): `kept` then says until when, or
   * is null when that email was refused and nothing is kept.
   */
  async answer(adminId: string, productId: string, dto: AnswerRequestDto) {
    const recipients = await this.db.many<{ id: string; email: string; product_name: string }>(
      `select id, email, product_name from public.item_requests where square_item_id = $1 and status = 'waiting'`,
      [productId],
    );
    if (!recipients.length) throw notFound('Request');
    if (!this.email.configured) throw new AppError('Email is not configured.', 503);
    const listing = dto.found
      ? await this.db.one<StorefrontProductRow>(
          'select * from public.storefront_products where id = $1',
          [dto.buyProductId ?? productId],
        )
      : null;
    if (dto.found && dto.buyProductId && !listing)
      throw new AppError('That listing is not on the shop.');
    const [shown] = listing ? await withoutKept(this.db, [publicProduct(listing)]) : [];
    if (dto.found && shown && !['in', 'low', 'pre'].includes(shown.status))
      throw new AppError(
        'That listing cannot be bought yet. Put it in stock first, or pick the new listing.',
      );
    let kept = await this.keep(dto, recipients, listing);
    const result = { sent: 0, failed: 0, unsure: 0 };
    for (const r of recipients) {
      const forThem = kept?.requestId === r.id ? kept : null;
      // (the request an item is kept for was claimed together with its hold)
      const claimed =
        forThem ??
        (await this.db.one(
          `update public.item_requests set status = $2, answer = $3, answered_at = now()
          where id = $1 and status = 'waiting' returning id`,
          [r.id, dto.found ? 'found' : 'not_found', dto.message],
        ));
      if (!claimed) continue; // another press answered it
      try {
        const answer = await this.email.deliver(
          r.email,
          dto.found ? `We found one: ${r.product_name}` : `About your request: ${r.product_name}`,
          this.email.requestAnswerHtml(r.product_name, dto.found, dto.message, listing, forThem),
          'news',
          // the email with the link never waits in the queue: its days are running, and the queue would keep the token as text
          { queue: !forThem },
        );
        if (answer === 'sent' || answer === 'queued') {
          result.sent++;
          continue;
        }
      } catch (e) {
        result.unsure++;
        this.logger.warn(
          `No answer about the email for request ${r.id}, so it is not sent again: ${errorText(e)}`,
        );
        continue;
      }
      result.failed++;
      if (forThem) {
        await this.db.exec('delete from public.item_holds where request_id = $1', [r.id]);
        kept = null;
      }
      await this.reopen(r.id);
    }
    await this.log.write(adminId, 'request.answered', productId, {
      found: dto.found,
      ...result,
      ...(dto.holdRequestId
        ? { kept_for: kept?.requestId ?? null, kept_until: kept?.until ?? null }
        : {}),
    });
    return dto.holdRequestId ? { ...result, kept: kept ? { until: kept.until } : null } : result;
  }

  /**
   * Keeps one unit of the listing for the request staff picked, and claims that request, before any email goes. Refused, with nobody
   * emailed, when no unit is free: a hold never promises one that someone else has in their checkout. Null when nobody was picked.
   */
  private async keep(
    dto: AnswerRequestDto,
    recipients: { id: string; email: string }[],
    listing: StorefrontProductRow | null,
  ): Promise<Kept | null> {
    const { holdRequestId, holdDays } = dto;
    if (!holdRequestId && !holdDays) return null;
    if (!itemHoldsOn()) throw new AppError('Keeping an item for a shopper is switched off.');
    if (!holdRequestId) throw new AppError('Choose who to keep the item for.');
    if (!holdDays) throw new AppError('Choose for how many days to keep the item.');
    if (!dto.found) throw new AppError('Only an item you found can be kept.');
    const shopper = recipients.find((r) => r.id === holdRequestId);
    if (!shopper)
      throw new AppError('That shopper is no longer waiting. Reload the page and try again.', 409);
    const variationId = listing?.variation_id;
    if (!variationId || listing.status === 'pre' || listing.stock_count === null)
      throw new AppError('Only an item with a stock count can be kept, not a pre-order.');
    return this.db.transaction(async (tx) => {
      // in turn with the checkouts of this item, so the last unit is never both sold and kept
      await lockStock(this.db, [variationId], tx);
      const stock = await this.db.one<{ quantity: number | null }>(
        'select quantity from public.inventory_snapshots where square_variation_id = $1',
        [variationId],
        tx,
      );
      const held = await this.quotes.held([variationId], tx);
      if (Number(stock?.quantity ?? 0) <= (held.get(variationId) ?? 0))
        throw new AppError(
          "Every one in stock is in someone's checkout or kept for someone already. Nobody was emailed.",
          409,
        );
      const claimed = await this.db.one(
        `update public.item_requests set status = 'found', answer = $2, answered_at = now()
          where id = $1 and status = 'waiting' returning id`,
        [holdRequestId, dto.message],
        tx,
      );
      if (!claimed) throw new AppError('That request was just answered. Reload the page.', 409);
      const { token, hash } = newHoldToken();
      const row = await this.db.one<{ expires_at: string }>(
        `insert into public.item_holds (request_id, square_variation_id, email, token_hash, expires_at)
         values ($1, $2, $3, $4, now() + make_interval(hours => $5::int * 24))
         returning expires_at`,
        [holdRequestId, variationId, shopper.email, hash, holdDays],
        tx,
      );
      return { requestId: holdRequestId, token, until: row!.expires_at };
    });
  }

  /**
   * The items kept right now, the first to end first; null while ITEM_HOLDS is off. `state`: `kept`, `checkout` (its shopper is paying),
   * or `broken` (no unit is left for it, sold at a booth for example: its shopper sees the item as sold out).
   */
  async holds() {
    if (!itemHoldsOn()) return null;
    const rows = await this.db.many<HoldRow>(
      `select h.id, h.square_variation_id as variation_id, p.id as product_id, p.name as product_name, r.product_name as asked_name,
              h.email, h.expires_at, h.order_id, ${checkoutHolds('$1')} as in_order, i.quantity, p.id is not null as listed
         from public.item_holds h
         join public.item_requests r on r.id = h.request_id
         left join public.orders o on o.id = h.order_id
         left join public.catalog_variations v on v.square_variation_id = h.square_variation_id
         left join public.storefront_products p on p.id = v.square_item_id
         left join public.inventory_snapshots i on i.square_variation_id = h.square_variation_id
        where ${HOLD_OPEN}
        order by h.expires_at, h.id`,
      [orderHoldMinutes()],
    );
    const list = [];
    for (const h of rows) {
      const held = await this.quotes.held(
        [h.variation_id],
        undefined,
        h.order_id ?? undefined,
        [],
        { holdIds: [h.id] },
      );
      const left = h.quantity === null || Number(h.quantity) > (held.get(h.variation_id) ?? 0);
      list.push({
        id: h.id,
        productId: h.product_id,
        name: h.product_name ?? h.asked_name,
        email: h.email,
        until: h.expires_at,
        state: !left || !h.listed ? 'broken' : h.in_order ? 'checkout' : 'kept',
      });
    }
    return list;
  }

  /** Ends a hold early: the unit is for everyone again. A checkout its shopper has started keeps the unit by the ordinary rules. */
  async release(adminId: string, holdId: string) {
    const ended = await this.db.one<{ request_id: string; square_variation_id: string }>(
      `update public.item_holds h set ended_at = now(), ended_reason = 'released'
        where h.id = $1 and ${HOLD_OPEN} returning h.request_id, h.square_variation_id`,
      [holdId],
    );
    if (!ended) throw new AppError('That item is no longer kept. Reload the page.', 409);
    await this.log.write(adminId, 'request.hold_released', ended.square_variation_id, {
      hold: holdId,
      request: ended.request_id,
    });
  }

  /** Back to waiting, as its email was refused (unless the shopper asked again meanwhile: that request waits already). */
  private reopen(id: string) {
    return this.db.exec(
      `update public.item_requests r set status = 'waiting', answer = null, answered_at = null
        where r.id = $1 and not exists (
          select 1 from public.item_requests o
           where o.square_item_id = r.square_item_id and lower(o.email) = lower(r.email) and o.status = 'waiting')`,
      [id],
    );
  }
}
