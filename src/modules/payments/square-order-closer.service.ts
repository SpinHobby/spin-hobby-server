import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { errorText } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import type { OrderRow } from '../../database/rows.js';
import { SquareHttpClient } from '../../integrations/square/square-http.client.js';
import { squareCancelDeclined, squareLocationId } from '../../config/square.config.js';

/** Recorded once the Square order is closed, so it is never asked for twice (the shop's own: buyers never see it). */
const CLOSED_EVENT = 'square_order_cancelled';

const ORDER = `select o.square_order_id, o.status,
        exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = '${CLOSED_EVENT}') as closed
   from public.orders o
  where o.id = $1 and o.provider = 'square' and o.provider_payment_id is null`;

/**
 * Closes the Square order behind a checkout whose charge Square definitely refused, once the shop has cancelled that checkout: without
 * it the order stays OPEN in Square's dashboard for ever (it holds no money, but staff see it). Square's UpdateOrder
 * (PUT /v2/orders/{order_id}) moves it to CANCELED; it needs the order's current version, so the order is read (RetrieveOrder) right
 * before, and a key of its own, different from the one that created it.
 *
 * Behind SQUARE_CANCEL_DECLINED (off unless set): it was built against a stand-in for Square and has never run against real Square.
 * Best effort throughout: it never throws, and nothing about the buyer's order or the stock depends on it. A cancel that fails is
 * logged and never tried again (staff cancel that order in Square's dashboard).
 */
@Injectable()
export class SquareOrderCloser implements OnModuleDestroy {
  private readonly logger = new Logger(SquareOrderCloser.name);
  private readonly inFlight = new Set<Promise<boolean>>();

  constructor(
    private readonly db: Db,
    private readonly square: SquareHttpClient,
  ) {}

  /**
   * closeDeclined in the background, for a buyer's request: their "declined" answer never waits on Square's dashboard tidy-up (two
   * more calls, each with the provider time limit).
   */
  closeLater(orderId: number): void {
    if (!squareCancelDeclined()) return;
    const work = this.closeDeclined(orderId);
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  /** Resolves once every close started in the background has finished (tests, and shutdown). */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  /** A deploy waits up to 10 seconds for closes still under way, so one is not cut off between reading the order and cancelling it. */
  async onModuleDestroy() {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.idle(),
      new Promise((resolve) => (timer = setTimeout(resolve, 10_000))),
    ]);
    clearTimeout(timer);
  }

  /** Returns whether a cancel was sent and accepted. Call only after the shop cancelled the order for a definite "no". */
  async closeDeclined(orderId: number): Promise<boolean> {
    if (!squareCancelDeclined()) return false;
    try {
      const row = await this.db.one<
        Pick<OrderRow, 'square_order_id' | 'status'> & { closed: boolean }
      >(ORDER, [orderId]);
      if (!row?.square_order_id || row.status !== 'cancelled' || row.closed) return false;
      const locationId = squareLocationId();
      if (!locationId) return false;
      const path = `/v2/orders/${encodeURIComponent(row.square_order_id)}`;
      const current = (await this.square.get(path)).order;
      // only an open order can be cancelled (Square refuses to update one that is COMPLETED or CANCELED)
      if (current?.state !== 'OPEN') {
        this.logger.log(
          `Order #${orderId}: Square order ${row.square_order_id} is ${current?.state ?? 'not found'}, left as it is.`,
        );
        return false;
      }
      const key = `spin-hobby-cancel-order-${orderId}`;
      await this.square.put(
        path,
        {
          order: { location_id: locationId, version: current.version, state: 'CANCELED' },
          idempotency_key: key,
        },
        key,
      );
      await this.db.exec(
        'insert into public.order_events (order_id, event_type, data) values ($1, $2, $3)',
        [
          orderId,
          CLOSED_EVENT,
          JSON.stringify({ square_order_id: row.square_order_id, version: current.version }),
        ],
      );
      return true;
    } catch (e) {
      this.logger.warn(
        `Order #${orderId}: could not cancel its Square order (left open in Square): ${errorText(e)}`,
      );
      return false;
    }
  }
}
