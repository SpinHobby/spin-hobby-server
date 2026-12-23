import { Injectable } from '@nestjs/common';
import { AppError, notFound } from '../../common/errors.js';
import { restockEmailsOn } from '../../config/email.config.js';
import { Db } from '../../database/db.service.js';
import type { StorefrontProductRow } from '../../database/rows.js';
import { publicProduct } from '../catalog/product.mapper.js';
import { RestockNewsService } from '../reminders/restock-news.service.js';

/** A waiting alert's row: the storefront product plus the alert's own id. */
type AlertRow = StorefrontProductRow & { alert_id: string };

/** "Email me when this is back in stock": works for guests (email only) and signed-in customers. */
@Injectable()
export class RestockAlertService {
  constructor(
    private readonly db: Db,
    private readonly restockNews: RestockNewsService,
  ) {}

  /**
   * Signing up again re-arms an alert that was already sent, and counts as asking today. An alert that belongs to an account stays
   * with it: anyone can type someone else's email here, and taking the alert over would let them cancel it. While restock emails go
   * out by themselves, an item that is in stock is refused: the email would follow at once, so anyone could have the shop write to a
   * stranger.
   */
  async subscribe(email: string, variationId: string, userId: string | null) {
    const variation = await this.db.one(
      'select 1 from public.catalog_variations where square_variation_id = $1',
      [variationId],
    );
    if (!variation) throw new AppError('This product variation is not available.');
    if (restockEmailsOn() && (await this.restockNews.inStock(variationId)))
      throw new AppError('This item is back in stock. Reload the page to buy it.', 409);
    await this.db.exec(
      `insert into public.stock_alerts (email, square_variation_id, user_id, notified_at)
       values ($1, $2, $3, null)
       on conflict (email, square_variation_id) do update set user_id = coalesce(stock_alerts.user_id, excluded.user_id), notified_at = null, created_at = now()`,
      [email, variationId, userId],
    );
  }

  /**
   * The alerts a signed-in customer is still waiting for, newest first, each with its product as the storefront catalog has it.
   * An alert set while signed out has only an email and is left out: nothing proves that an account's email is its owner's
   * (accounts from before email codes were all marked confirmed), so a stranger's alerts could show. An alert on a product the
   * shop hides is left out while it is hidden, like a wishlist item.
   */
  async waiting(userId: string) {
    const rows = await this.db.many<AlertRow>(
      // by product, not by the variation the storefront shows: the alert may be on another one
      `select p.*, a.id as alert_id from public.stock_alerts a
         join public.catalog_variations v on v.square_variation_id = a.square_variation_id
         join public.storefront_products p on p.id = v.square_item_id
        where a.user_id = $1 and a.notified_at is null
        order by a.created_at desc, a.id`,
      [userId],
    );
    return rows.map((r) => ({ id: r.alert_id, product: publicProduct(r) }));
  }

  /** Cancels one of the customer's waiting alerts. */
  async cancel(userId: string, id: string) {
    const cancelled = await this.db.one(
      'delete from public.stock_alerts where id = $1 and user_id = $2 and notified_at is null returning id',
      [id, userId],
    );
    if (!cancelled) throw notFound('Alert');
  }
}
