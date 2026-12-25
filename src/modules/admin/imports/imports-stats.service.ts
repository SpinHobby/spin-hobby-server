import { Injectable } from '@nestjs/common';
import { Db } from '../../../database/db.service.js';
import { REVIEW_FIELDS, type ReviewField } from './review.js';
import { salesSummary } from './traction.js';

const WEEKS = 8;
/** Order statuses that count as a sale: paid and not refunded in full (a full refund turns the order 'refunded'). */
const SALE = `o.paid_at is not null and o.status in ('paid', 'preorder_reserved', 'fulfilled', 'shipped')`;

/**
 * Admin > Dashboard > "Gleamshelf": how much listing work the app takes off the shop. Drafts received, added, restocked and rejected; how many went
 * in as the app wrote them; what people change most; whether prices land in the app's market range; how long drafts wait; and the photo queue's
 * output and seconds per photo; for owners, what Gleamshelf-made products sold online (traction.ts). Only counts: no product names, no people.
 */
@Injectable()
export class ImportsStatsService {
  constructor(private readonly db: Db) {}

  /** `sales` (the owner's traction numbers: what Gleamshelf-made products sold online) only when asked, for owners. */
  async stats(days: number, { sales = false }: { sales?: boolean } = {}) {
    const since = `now() - make_interval(days => ${Math.trunc(days)})`;
    const [received, decided, adds, waiting, waited, photos, weeks] = await Promise.all([
      this.db.one<{ n: number }>(
        `select count(*)::int as n from public.product_imports where created_at >= ${since}`,
      ),
      this.db.many<{ action: string; n: number }>(
        `select action, count(*)::int as n from public.admin_logs
          where action in ('imports.added', 'imports.restocked', 'imports.rejected') and created_at >= ${since}
          group by action`,
      ),
      // adds made since the review was recorded (older ones have no `review` and are left out of the share, not counted as edited)
      this.db.many<{ changed: ReviewField[]; price_in_market: boolean | null }>(
        `select coalesce(data->'review'->'changed', '[]'::jsonb) as changed, (data->'review'->>'priceInMarket')::boolean as price_in_market
           from public.admin_logs
          where action = 'imports.added' and data ? 'review' and created_at >= ${since}`,
      ),
      this.db.one<{ n: number; oldest_days: number | null }>(
        `select count(*)::int as n, floor(extract(epoch from now() - min(created_at)) / 86400)::int as oldest_days
           from public.product_imports where status = 'draft'`,
      ),
      // from the moment the photo was taken through (the app's receivedAt, else when it arrived) to a person's decision
      this.db.one<{ median_hours: number | null }>(
        `select percentile_cont(0.5) within group (
                  order by extract(epoch from decided_at - coalesce((details->>'receivedAt')::timestamptz, created_at)) / 3600
                )::float as median_hours
           from public.product_imports where decided_at is not null and decided_at >= ${since}`,
      ),
      this.db.one<{
        finished: number;
        used: number;
        failed: number;
        median_seconds: number | null;
      }>(
        `select count(*) filter (where status in ('done', 'applied', 'rejected'))::int as finished,
                count(*) filter (where status = 'applied')::int as used,
                count(*) filter (where status = 'failed')::int as failed,
                percentile_cont(0.5) within group (order by (details->>'seconds')::float)
                  filter (where details ? 'seconds' and jsonb_typeof(details->'seconds') = 'number')::float as median_seconds
           from public.photo_jobs where created_at >= ${since}`,
      ),
      this.db.many<{ week: string; received: number; added: number }>(
        `select to_char(w.week, 'YYYY-MM-DD') as week,
                (select count(*)::int from public.product_imports i
                  where i.created_at >= w.week and i.created_at < w.week + interval '7 days') as received,
                (select count(*)::int from public.admin_logs l
                  where l.action in ('imports.added', 'imports.restocked')
                    and l.created_at >= w.week and l.created_at < w.week + interval '7 days') as added
           from generate_series(date_trunc('week', now()) - interval '${WEEKS - 1} weeks', date_trunc('week', now()), interval '7 days') as w(week)
          order by w.week`,
      ),
    ]);
    const sold = sales ? await this.sales(since) : undefined;
    const count = (action: string) => decided.find((d) => d.action === action)?.n ?? 0;
    // jsonb comes back as text from some drivers
    for (const a of adds)
      if (typeof a.changed === 'string') a.changed = JSON.parse(a.changed) as ReviewField[];
    const priced = adds.filter((a) => a.price_in_market !== null);
    return {
      days,
      received: received?.n ?? 0,
      added: count('imports.added'),
      restocked: count('imports.restocked'),
      rejected: count('imports.rejected'),
      waiting: waiting?.n ?? 0,
      oldestWaitingDays: waiting?.n ? (waiting.oldest_days ?? 0) : null,
      // of the adds that recorded what changed
      reviewed: adds.length,
      unedited: adds.filter((a) => !a.changed.length).length,
      changes: Object.fromEntries(
        REVIEW_FIELDS.map((f) => [f, adds.filter((a) => a.changed.includes(f)).length]),
      ) as Record<ReviewField, number>,
      priced: priced.length,
      priceInMarket: priced.filter((a) => a.price_in_market).length,
      medianHoursToDecide:
        waited?.median_hours == null ? null : Math.round(waited.median_hours * 10) / 10,
      photos: {
        finished: photos?.finished ?? 0,
        used: photos?.used ?? 0,
        failed: photos?.failed ?? 0,
        medianSeconds: photos?.median_seconds == null ? null : Math.round(photos.median_seconds),
      },
      weeks,
      ...(sold && { sales: sold }),
    };
  }

  /**
   * A Gleamshelf-made product is one a draft was added as (its square_item_id), not one a draft only restocked (that product existed
   * already). Its sales are its lines in paid, non-refunded online orders paid after it was added. An order refunded in part keeps its
   * status and its lines count in full: a refund is recorded per order, not per line.
   */
  private async sales(since: string) {
    const [products, online] = await Promise.all([
      this.db.many<{
        in_window: boolean;
        days_to_first_sale: number | null;
        units: number;
        revenue_cents: string | number;
        window_revenue_cents: string | number;
      }>(
        `with made as (
           select i.square_item_id, min(i.decided_at) as added_at
             from public.product_imports i
            where i.status = 'added' and i.square_item_id is not null and i.decided_at is not null
              and not exists (select 1 from public.admin_logs l where l.action = 'imports.restocked' and l.target = i.id::text)
            group by i.square_item_id
         ),
         sold as (
           select oi.square_item_id, o.paid_at, oi.quantity, oi.unit_price_cents::bigint * oi.quantity as cents
             from public.order_items oi join public.orders o on o.id = oi.order_id
            where ${SALE}
         )
         select m.added_at >= ${since} as in_window,
                (extract(epoch from min(s.paid_at) - m.added_at) / 86400)::float as days_to_first_sale,
                coalesce(sum(s.quantity), 0)::int as units,
                coalesce(sum(s.cents), 0)::bigint as revenue_cents,
                coalesce(sum(s.cents) filter (where s.paid_at >= ${since}), 0)::bigint as window_revenue_cents
           from made m left join sold s on s.square_item_id = m.square_item_id and s.paid_at >= m.added_at
          group by m.square_item_id, m.added_at`,
      ),
      this.db.one<{ cents: string | number }>(
        `select coalesce(sum(oi.unit_price_cents::bigint * oi.quantity), 0)::bigint as cents
           from public.order_items oi join public.orders o on o.id = oi.order_id
          where ${SALE} and o.paid_at >= ${since}`,
      ),
    ]);
    return salesSummary(
      products.map((p) => ({
        inWindow: p.in_window,
        daysToFirstSale: p.days_to_first_sale == null ? null : Number(p.days_to_first_sale),
        units: p.units,
        revenueCents: Number(p.revenue_cents),
        windowRevenueCents: Number(p.window_revenue_cents),
      })),
      Number(online?.cents ?? 0),
    );
  }
}
