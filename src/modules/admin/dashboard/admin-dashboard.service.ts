import { Injectable } from '@nestjs/common';
import { shopDayStart } from '../../../common/shop-day.js';
import { Db } from '../../../database/db.service.js';
import type { OrderRow, StorefrontProductRow } from '../../../database/rows.js';
import { isPickup, type OrderDeliveryColumns } from '../../orders/delivery.js';

const DAY_MS = 86_400_000;
/** Order statuses that count as a sale. */
const SALE_STATUSES = ['paid', 'preorder_reserved', 'fulfilled', 'shipped'];

/** The numbers and short lists on the admin dashboard. */
@Injectable()
export class AdminDashboardService {
  constructor(private readonly db: Db) {}

  /** `now` is for tests: "today" is the shop's day (Calgary) that contains it. */
  async summary(now = new Date()) {
    const dayStart = shopDayStart(now);
    const [orders, alerts, products, reserved] = await Promise.all([
      this.db.many<
        Pick<OrderRow, 'id' | 'billing_email' | 'total_cents' | 'status' | 'created_at'> &
          Pick<OrderDeliveryColumns, 'delivery_method'>
      >(
        // every order still to ship or waiting for its pre-order (however old: a busy week must not push one off the list), and
        // every order placed since midnight in Calgary (the "Today" numbers)
        `select id, billing_email, total_cents, status, created_at, delivery_method from public.orders
          where status in ('paid', 'fulfilled', 'preorder_reserved') or created_at >= $1
          order by created_at desc limit 2000`,
        [dayStart.toISOString()],
      ),
      this.db.one<{ count: number }>(
        'select count(*)::int as count from public.stock_alerts where notified_at is null',
      ),
      this.db.many<
        Pick<
          StorefrontProductRow,
          'id' | 'name' | 'variation_id' | 'stock_count' | 'status' | 'order_by_date'
        >
      >(
        'select id, name, variation_id, stock_count, status, order_by_date from public.storefront_products',
      ),
      this.db.one<{ units: number }>(
        `select coalesce(sum(i.quantity), 0)::int as units from public.order_items i
           join public.orders o on o.id = i.order_id where o.status = 'preorder_reserved' and i.is_preorder`,
      ),
    ]);
    const today = dayStart.getTime();
    const placedToday = (o: Pick<OrderRow, 'created_at'>) =>
      new Date(o.created_at).getTime() >= today;
    // paid or packed and not shipped yet, as the Orders screen's "To ship" tab counts it; a pickup order is handed over in Calgary,
    // not shipped, so it is never on the to-ship list
    const toShip = orders.filter(
      (o) => (o.status === 'paid' || o.status === 'fulfilled') && !isPickup(o),
    );
    const preorders = orders.filter((o) => o.status === 'preorder_reserved');
    // The "Low stock" card leads with items that are running low, then the ones already sold out.
    const low = products
      .filter((p) => p.status === 'low' || p.status === 'out')
      .sort((a, b) => Number(a.status === 'out') - Number(b.status === 'out'));
    const lowStockList = low.slice(0, 8);
    const waiting = await this.alertsWaitingByVariation(lowStockList.map((p) => p.variation_id));
    return {
      salesTodayCents: orders
        .filter((o) => placedToday(o) && SALE_STATUSES.includes(o.status))
        .reduce((total, o) => total + Number(o.total_cents), 0),
      toShip: toShip.length,
      oldestToShipDays: toShip.length
        ? Math.floor(
            (Date.now() - Math.min(...toShip.map((o) => new Date(o.created_at).getTime()))) /
              DAY_MS,
          )
        : 0,
      openPreorders: preorders.length,
      preorderProducts: products.filter((p) => p.status === 'pre').length,
      ordersToday: orders.filter(placedToday).length,
      reservedUnits: reserved?.units ?? 0, // units, not orders
      lowStock: low.length,
      alertsWaiting: alerts?.count ?? 0,
      toShipList: toShip.slice(0, 8),
      lowStockList: lowStockList.map((p) => ({
        ...p,
        alerts_waiting: (p.variation_id && waiting.get(p.variation_id)) || 0,
      })),
      closingPreorders: products
        .filter((p) => p.status === 'pre' && p.order_by_date)
        .sort((a, b) => String(a.order_by_date).localeCompare(String(b.order_by_date)))
        .slice(0, 8),
    };
  }

  /** How many shoppers are waiting for a restock email, per variation. */
  private async alertsWaitingByVariation(variationIds: (string | null)[]) {
    const ids = variationIds.filter((id): id is string => Boolean(id));
    if (!ids.length) return new Map<string, number>();
    const rows = await this.db.many<{ square_variation_id: string; n: number }>(
      `select square_variation_id, count(*)::int as n from public.stock_alerts
        where notified_at is null and square_variation_id = any($1::text[]) group by 1`,
      [ids],
    );
    return new Map(rows.map((r) => [r.square_variation_id, r.n]));
  }
}
