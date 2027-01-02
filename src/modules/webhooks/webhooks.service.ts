import { inventoryEvents } from '../../common/inventory-events.js';
import { Injectable, Logger } from '@nestjs/common';
import { AppError, errorText } from '../../common/errors.js';
import { stringValue } from '../../common/validation/rules.js';
import { Db } from '../../database/db.service.js';
import { PayPalClient } from '../../integrations/paypal/paypal.client.js';
import { SquareSyncService } from '../square-sync/square-sync.service.js';
import { OrderAlertsService } from '../orders/order-alerts.service.js';
import { PaymentRecoveryService } from '../payments/payment-recovery.service.js';
import { squareSignatureValid } from './square-signature.js';
import {
  squareLocationId,
  squareWebhookSignatureKey,
  squareWebhookUrl,
} from '../../config/square.config.js';
import type { ExternalJson } from '../../common/external-json.js';

/** When Square worked this count out: the count's own time, else its event's (`at`), else now. */
function countedAt(count: ExternalJson, at: string): string {
  const time = [count.calculated_at, at].map((t) => Date.parse(String(t))).find(Number.isFinite);
  return new Date(time ?? Date.now()).toISOString();
}

/**
 * Receives notifications from Square and PayPal. Every delivery is checked against the provider's signature,
 * and stored by its event id so a repeated delivery is recognised and ignored. Both methods answer
 * `{ duplicate: true }` for an event they have already handled. A payment that could not be recorded is answered with an error, so the
 * provider sends it again: for an order the payment check has let go, nothing else would tell the shop of it.
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly db: Db,
    private readonly paypal: PayPalClient,
    private readonly squareSync: SquareSyncService,
    private readonly alerts: OrderAlertsService,
    private readonly recovery: PaymentRecoveryService,
  ) {}

  /**
   * Stores the event. Returns true when this event id was already stored (the provider sent it again), except, with `untilHandled`, one
   * whose handling never finished (markHandled): it failed, or the server restarted. Only for events that are safe to handle twice, also
   * at the same moment.
   */
  private async alreadySeen(
    id: string,
    provider: string,
    type: string,
    payload: unknown,
    untilHandled: boolean,
  ) {
    const taken = await this.db.one<{ id: string }>(
      `insert into public.webhook_events (id, provider, event_type, payload)
       values ($1, $2, $3, $4)
       on conflict (id) do update set event_type = excluded.event_type
         where $5::boolean and public.webhook_events.processed_at is null
       returning id`,
      [id, provider, type, JSON.stringify(payload), untilHandled],
    );
    return !taken;
  }

  private markHandled(id: string) {
    return this.db.exec('update public.webhook_events set processed_at = now() where id = $1', [
      id,
    ]);
  }

  /** Square: when stock counts change, copy the new absolute counts into our inventory snapshots. */
  async receiveSquare(raw: string, signature: string | undefined) {
    const valid = squareSignatureValid(
      raw,
      signature,
      squareWebhookSignatureKey(),
      squareWebhookUrl(),
    );
    if (!valid) throw new AppError('Invalid Square webhook signature.', 401);
    const event = JSON.parse(raw) as ExternalJson;
    const eventId = stringValue(event.event_id, 'event_id', 200);
    const aboutPayment = event.type === 'payment.created' || event.type === 'payment.updated';
    // never a stock count twice: it is absolute, and a newer one may have been applied since
    if (await this.alreadySeen(eventId, 'square', event.type ?? 'unknown', event, aboutPayment))
      return { duplicate: true };

    const counts = event.data?.object?.inventory_counts;
    if (event.type === 'inventory.count.updated' && Array.isArray(counts)) {
      await this.applyInventoryCounts(counts, event.created_at ?? new Date().toISOString());
    }
    // Something in the catalog changed in Square (an item added, edited, hidden or deleted): refresh soon.
    if (event.type === 'catalog.version.updated') this.squareSync.requestSync();
    // A completed payment whose own answer was lost (payment.updated needs adding to the subscription in Square Developer)
    if (aboutPayment)
      await this.paymentNews(() => this.recovery.fromSquareWebhook(event.data?.object?.payment));
    await this.markHandled(eventId);
    return { duplicate: false };
  }

  /**
   * Square sends absolute counts. Only in-stock counts at the shop's location for variations we know about are applied (floored at 0). A delivery can come late
   * or out of order, so a count older than the one we hold (`square_updated_at`) is left out altogether. Each other count then goes
   * to OrderAlertsService: below zero (or below the unshipped web orders Square's count leaves out, those paid through PayPal), more
   * were sold than there were, so a paid web order may hold a unit sold in person, and it is flagged for staff.
   */
  private async applyInventoryCounts(counts: ExternalJson[], at: string) {
    // Square reports every location of the account; the website sells what is at the shop's own
    const shop = squareLocationId();
    const inStock = counts.filter(
      (c) =>
        c.catalog_object_id &&
        (!c.state || c.state === 'IN_STOCK') &&
        (!c.location_id || !shop || c.location_id === shop),
    );
    const current: ExternalJson[] = [];
    for (const count of inStock) {
      const row = await this.db.one<{ older: boolean }>(
        `with written as (
           insert into public.inventory_snapshots as held (square_variation_id, quantity, square_updated_at, synced_at)
           select $1, $2, $3, now() where exists (select 1 from public.catalog_variations where square_variation_id = $1)
           on conflict (square_variation_id) do update set quantity = excluded.quantity, square_updated_at = excluded.square_updated_at, synced_at = now()
             where held.square_updated_at is null or held.square_updated_at <= excluded.square_updated_at
           returning 1)
         select not exists (select 1 from written)
            and exists (select 1 from public.catalog_variations where square_variation_id = $1) as older`,
        [
          count.catalog_object_id,
          count.quantity === undefined ? null : Math.max(0, Number(count.quantity)),
          countedAt(count, at),
        ],
      );
      if (!row?.older) current.push(count);
    }
    inventoryEvents.changed(current.map((c) => String(c.catalog_object_id)));
    const reported = current
      .filter((c) => c.quantity !== undefined && Number.isFinite(Number(c.quantity)))
      .map((c) => ({ variationId: String(c.catalog_object_id), quantity: Number(c.quantity) }));
    for (const count of await this.alerts.countsToCheck(reported))
      await this.alerts.notifyOversold(count.variationId, count.quantity);
  }

  /** PayPal: verified with PayPal's own API, then just recorded (payments are captured by the checkout flow). */
  async receivePayPal(raw: string, requestHeaders: Record<string, string | string[] | undefined>) {
    const event = JSON.parse(raw) as ExternalJson;
    const headers = Object.fromEntries(
      Object.entries(requestHeaders).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]),
    );
    if (!(await this.paypal.verifyWebhook(headers, event)))
      throw new AppError('Invalid PayPal webhook signature.', 401);
    const id = stringValue(event.id, 'id', 200);
    if (await this.alreadySeen(id, 'paypal', event.event_type ?? 'unknown', event, true))
      return { duplicate: true };
    this.logger.log(`PayPal webhook ${event.event_type} stored`);
    if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED')
      await this.paymentNews(() => this.recovery.fromPayPalWebhook(event.resource));
    await this.markHandled(id);
    return { duplicate: false };
  }

  /** Records the payment a webhook tells of. When that fails the delivery is refused, so the provider sends it again later. */
  private async paymentNews(record: () => Promise<boolean>) {
    try {
      await record();
    } catch (e) {
      this.logger.warn(`Recording a payment from a webhook failed: ${errorText(e)}`);
      throw new AppError('This payment could not be recorded yet. Send it again later.', 503);
    }
  }
}
