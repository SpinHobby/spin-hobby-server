import { shopWallSql } from '../../common/shop-time.js';
import { Injectable, Logger } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import { reportError } from '../../integrations/sentry/sentry.js';
import { Db } from '../../database/db.service.js';
import { REFUNDED_CENTS_SQL } from '../admin/orders/order-refunds.service.js';
import type { CspViolation } from './csp-report.js';
import { TEST_VERSIONS, TRAFFIC_TESTS, type TestGroup } from './experiments.js';
import { UNKNOWN_SOURCE, type VisitSource } from './source.js';

export const EVENTS = ['visit', 'product_view', 'add_to_cart', 'checkout_view'] as const;
/** The shopping steps in the dashboard's funnel. */
export type FunnelEvent = (typeof EVENTS)[number];
const HOME_CLICK = 'home_click_';
/** The home page blocks counted before the others were; their first day says nothing about the rest. */
const EARLIER_HOME_CLICKS = ['home_click_fresh', 'home_click_under35', 'home_click_faces'] as const;
const LATER_HOME_CLICKS = [
  'home_click_banner',
  'home_click_wall',
  'home_click_preorders',
  'home_click_ranking',
  'home_click_arrived',
  'home_click_series',
  'home_click_recent',
  'home_click_grid',
  'home_click_sold',
] as const;
/** A product opened from a block of the home page, one name per block (from the series tiles: a series page opened). */
export const HOME_CLICK_EVENTS = [...EARLIER_HOME_CLICKS, ...LATER_HOME_CLICKS] as const;
/** Counted for the Finds and Faces pages and the home page; stored like the funnel steps but not part of the funnel's totals. */
export const FINDS_EVENTS = [
  'face_pick',
  'corner_view',
  'toast_cart_click',
  'reach_add',
  'follow_submit',
  'sold_open',
  'sold_similar_click',
  ...HOME_CLICK_EVENTS,
] as const;
/** Every name the server counts. Anything else is dropped, so a newer or older website never costs a batch its known steps. */
export const ACCEPTED_EVENTS: readonly string[] = [...EVENTS, ...FINDS_EVENTS];
export type AnalyticsEvent = FunnelEvent | (typeof FINDS_EVENTS)[number];
/**
 * Steps whose count is also kept per product. The top-products list reads only views and carts, so the extra rows do not change it;
 * they let the owner see which add-on and "sold, similar" items get clicked.
 */
const PER_PRODUCT = new Set<AnalyticsEvent>([
  'product_view',
  'add_to_cart',
  'reach_add',
  'sold_similar_click',
]);
const SALE_STATUSES = ['paid', 'preorder_reserved', 'fulfilled', 'shipped', 'refunded'];

interface SourceKey {
  source: string;
  medium: string;
  campaign: string;
  landing: string;
}
/** One line of the source report: the funnel steps, then paid orders and their revenue in whole cents. */
export interface SourceRow extends Partial<SourceKey> {
  visits: number;
  productViews: number;
  addToCarts: number;
  checkouts: number;
  orders: number;
  revenueCents: number;
}
const STEP_FIELDS: Record<FunnelEvent, 'visits' | 'productViews' | 'addToCarts' | 'checkouts'> = {
  visit: 'visits',
  product_view: 'productViews',
  add_to_cart: 'addToCarts',
  checkout_view: 'checkouts',
};
const emptyRow = (label: Partial<SourceKey>): SourceRow => ({
  ...label,
  visits: 0,
  productViews: 0,
  addToCarts: 0,
  checkouts: 0,
  orders: 0,
  revenueCents: 0,
});

/** An error a shopper's browser ran into, sent by the website (truncated, never with personal data). */
export interface ClientErrorReport {
  message: string;
  stack: string | null;
  page: string | null;
  release: string | null;
}

/**
 * The website's own analytics: anonymous daily counts of each shopping step (no cookies, nothing that identifies a person), and
 * errors from shoppers' browsers, passed on to the same error reporting as the server's (Sentry when SENTRY_DSN is set).
 */
@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger('ClientError');
  private readonly cspLogger = new Logger('CSP');

  constructor(private readonly db: Db) {}

  /**
   * Adds one to each step (with its product, where it has one) for today, in shop time. The funnel steps are also counted under
   * the visit's source ('unknown' when the website sent none), for the owner's "Where sales come from" report, and under the
   * version of each traffic test the visit is in.
   */
  async record(
    events: { name: AnalyticsEvent; productId: string | null }[],
    source: VisitSource | null = null,
    tests: TestGroup[] = [],
  ) {
    for (const e of events) {
      await this.db.exec(
        `insert into public.analytics_daily (day, event, product_id, count)
         values (${shopWallSql('now()')}::date, $1, $2, 1)
         on conflict (day, event, product_id) do update set count = public.analytics_daily.count + 1`,
        [e.name, PER_PRODUCT.has(e.name) ? (e.productId ?? '') : ''],
      );
      if (!(EVENTS as readonly string[]).includes(e.name)) continue;
      await this.db.exec(
        `insert into public.analytics_sources_daily (day, event, source, medium, campaign, landing, count)
         values (${shopWallSql('now()')}::date, $1, $2, $3, $4, $5, 1)
         on conflict (day, event, source, medium, campaign, landing)
         do update set count = public.analytics_sources_daily.count + 1`,
        [
          e.name,
          source?.source ?? UNKNOWN_SOURCE,
          source?.medium ?? '',
          source?.campaign ?? '',
          source?.landing ?? '',
        ],
      );
      for (const { test, version } of tests)
        await this.db.exec(
          `insert into public.analytics_tests_daily (day, test, version, event, count)
           values (${shopWallSql('now()')}::date, $1, $2, $3, 1)
           on conflict (day, test, version, event)
           do update set count = public.analytics_tests_daily.count + 1`,
          [test, version, e.name],
        );
    }
  }

  /** Saves where the visit that created an order came from (once; a second call for the same order changes nothing). */
  async recordOrderSource(orderId: number, source: VisitSource) {
    await this.db.exec(
      `insert into public.order_sources (order_id, source, medium, campaign, landing)
       values ($1, $2, $3, $4, $5) on conflict (order_id) do nothing`,
      [orderId, source.source, source.medium, source.campaign, source.landing],
    );
  }

  /**
   * The owner's "Where sales come from": over the last `days`, the funnel steps, paid orders and revenue (whole cents) per source,
   * per campaign (source, medium and campaign, where a link carried one) and per kind of landing page. Revenue is what paid orders
   * kept: each order's total less what has been refunded on it (the admin's own refund totals, REFUNDED_CENTS_SQL), so an order
   * refunded in full adds nothing and one refunded in part adds the rest; paid orders include those refunded later, as on the dashboard. Orders and steps without a
   * source are listed under 'unknown'. Like summary(), paid orders count only from the first day sources were counted
   * (`countingFrom`), so orders paid before the website sent sources don't all pile up under 'unknown'.
   */
  async sourceReport(days: number) {
    if (!Number.isInteger(days) || days < 1 || days > 365)
      throw new AppError('days must be from 1 to 365.');
    const today = `${shopWallSql('now()')}::date`;
    const since = `${today} - ${days - 1}`;
    const counting = `(select min(day) from public.analytics_sources_daily)`;
    const [window, steps, orders] = await Promise.all([
      this.db.one<{ from: string; to: string; counting_from: string | null }>(
        `select (${since})::text as "from", ${today}::text as "to", ${counting}::text as counting_from`,
      ),
      this.db.many<SourceKey & { event: string; count: number }>(
        `select source, medium, campaign, landing, event, sum(count)::int as count
           from public.analytics_sources_daily where day >= ${since}
          group by source, medium, campaign, landing, event`,
      ),
      this.db.many<SourceKey & { orders: number; revenue_cents: number }>(
        `select coalesce(s.source, '${UNKNOWN_SOURCE}') as source, coalesce(s.medium, '') as medium,
                coalesce(s.campaign, '') as campaign, coalesce(s.landing, '') as landing,
                count(*)::int as orders,
                coalesce(sum(greatest(o.total_cents - ${REFUNDED_CENTS_SQL}, 0)) filter (where o.status::text <> 'refunded'), 0)::int as revenue_cents
           from public.orders o left join public.order_sources s on s.order_id = o.id
          where o.paid_at is not null and o.status::text = any($1::text[])
            and ${shopWallSql('o.paid_at')}::date >= ${since}
            and ${shopWallSql('o.paid_at')}::date >= coalesce(${counting}, ${since})
          group by 1, 2, 3, 4`,
        [SALE_STATUSES],
      ),
    ]);
    const bySource = new Map<string, SourceRow>();
    const byCampaign = new Map<string, SourceRow>();
    const byLanding = new Map<string, SourceRow>();
    const totals = emptyRow({});
    const add = (map: Map<string, SourceRow>, key: string, label: Partial<SourceKey>) => {
      let row = map.get(key);
      if (!row) map.set(key, (row = emptyRow(label)));
      return row;
    };
    const rowsFor = (k: SourceKey) => [
      totals,
      add(bySource, k.source, { source: k.source }),
      ...(k.medium || k.campaign
        ? [
            add(byCampaign, `${k.source}|${k.medium}|${k.campaign}`, {
              source: k.source,
              medium: k.medium,
              campaign: k.campaign,
            }),
          ]
        : []),
      ...(k.landing ? [add(byLanding, k.landing, { landing: k.landing })] : []),
    ];
    for (const s of steps) {
      const step = STEP_FIELDS[s.event as FunnelEvent];
      if (step) for (const row of rowsFor(s)) row[step] += s.count;
    }
    for (const o of orders) {
      for (const row of rowsFor(o)) {
        row.orders += o.orders;
        row.revenueCents += o.revenue_cents;
      }
    }
    const sorted = (map: Map<string, SourceRow>) =>
      [...map.values()].sort(
        (a, b) => b.revenueCents - a.revenueCents || b.orders - a.orders || b.visits - a.visits,
      );
    return {
      days,
      from: window!.from,
      to: window!.to,
      /** The first day sources were counted (null before any): paid orders before it are left out. */
      countingFrom: window!.counting_from,
      totals,
      bySource: sorted(bySource),
      byCampaign: sorted(byCampaign),
      byLanding: sorted(byLanding),
    };
  }

  /**
   * Each traffic test's two versions side by side over the last `days`: the funnel steps, zero where nothing was counted.
   * `countingFrom` is the first day the test was counted, whatever `days` is (null before any). Paid orders are not split: an order
   * does not say which version its visit had.
   */
  async testReport(days: number) {
    const today = `${shopWallSql('now()')}::date`;
    const since = `${today} - ${days - 1}`;
    const [window, steps] = await Promise.all([
      this.db.one<{ from: string; to: string }>(
        `select (${since})::text as "from", ${today}::text as "to"`,
      ),
      this.db.many<TestGroup & { event: FunnelEvent; count: number; began: string }>(
        `select test, version, event, min(day)::text as began,
                coalesce(sum(count) filter (where day >= ${since}), 0)::int as count
           from public.analytics_tests_daily group by test, version, event`,
      ),
    ]);
    return {
      days,
      from: window!.from,
      to: window!.to,
      tests: TRAFFIC_TESTS.map((test) => {
        const counted = steps.filter((s) => s.test === test);
        return {
          test,
          countingFrom: counted.map((s) => s.began).sort()[0] ?? null,
          versions: TEST_VERSIONS.map((version) => {
            const row = { version, visits: 0, productViews: 0, addToCarts: 0, checkouts: 0 };
            for (const s of counted) if (s.version === version) row[STEP_FIELDS[s.event]] = s.count;
            return row;
          }),
        };
      }),
    };
  }

  clientError(report: ClientErrorReport) {
    const error = new Error(report.message);
    error.name = 'ClientError';
    if (report.stack) error.stack = `ClientError: ${report.message}\n${report.stack}`;
    this.logger.warn(
      `${report.message}${report.page ? ` (on ${report.page})` : ''}${report.release ? ` [${report.release}]` : ''}`,
    );
    reportError(error);
  }

  /**
   * Content-Security-Policy violations the website's visitors' browsers reported, one log line each ("CSP" in the server's logs),
   * so the owner can see what the policy would block before it is enforced. Not sent to Sentry: a stray report is not an error.
   */
  cspViolations(violations: CspViolation[]) {
    for (const v of violations)
      this.cspLogger.warn(
        `${v.reportOnly ? 'would block' : 'blocked'} ${v.directive} ${v.blocked} on ${v.page}${v.source ? ` (from ${v.source})` : ''}`,
      );
  }

  /**
   * The last `days` days: totals per step with paid orders, each day's numbers, each day's clicks per home page block, and the most
   * viewed products. Paid orders count from the first day steps were counted (no earlier), so a new shop's funnel doesn't show more
   * orders than checkouts. Days without any count are left out of the lists; `countingFrom` and `homeClicksFrom` (null before any)
   * tell a quiet day from one before counting began.
   */
  async summary(days: number) {
    if (!Number.isInteger(days) || days < 1 || days > 365)
      throw new AppError('days must be from 1 to 365.');
    const since = `${shopWallSql('now()')}::date - ${days - 1}`;
    const [began, steps, orders, top] = await Promise.all([
      this.db.one<{ counting_from: string | null; home_clicks_from: string | null }>(
        `select min(day)::text as counting_from,
                (min(day) filter (where event = any($1::text[])))::text as home_clicks_from
           from public.analytics_daily`,
        [[...LATER_HOME_CLICKS]],
      ),
      this.db.many<{ day: string; event: string; count: number }>(
        `select day::text as day, event, sum(count)::int as count from public.analytics_daily
          where day >= ${since} group by day, event order by day, event`,
      ),
      this.db.many<{ day: string; count: number }>(
        `select ${shopWallSql('paid_at')}::date::text as day, count(*)::int as count from public.orders
          where paid_at is not null and status::text = any($1::text[])
            and ${shopWallSql('paid_at')}::date >= ${since}
            -- only from the first day steps were counted, so the funnel compares like with like
            and ${shopWallSql('paid_at')}::date >= coalesce((select min(day) from public.analytics_daily), ${since})
          group by 1 order by 1`,
        [SALE_STATUSES],
      ),
      this.db.many<{ id: string; name: string | null; views: number; carts: number }>(
        `select a.product_id as id, max(p.name) as name,
                sum(a.count) filter (where a.event = 'product_view')::int as views,
                coalesce(sum(a.count) filter (where a.event = 'add_to_cart'), 0)::int as carts
           from public.analytics_daily a left join public.catalog_products p on p.square_item_id = a.product_id
          where a.day >= ${since} and a.product_id <> ''
          group by a.product_id
          having sum(a.count) filter (where a.event = 'product_view') > 0
          order by views desc, carts desc limit 10`,
      ),
    ]);
    const totals = Object.fromEntries(EVENTS.map((e) => [e, 0])) as Record<
      FunnelEvent | 'paid',
      number
    >;
    totals.paid = 0;
    const byDay = new Map<string, Record<FunnelEvent | 'paid', number>>();
    const dayRow = (day: string) => {
      let row = byDay.get(day);
      if (!row) {
        row = { visit: 0, product_view: 0, add_to_cart: 0, checkout_view: 0, paid: 0 };
        byDay.set(day, row);
      }
      return row;
    };
    for (const s of steps) {
      if (!(EVENTS as readonly string[]).includes(s.event)) continue; // Finds and Faces counts are not in the funnel
      totals[s.event as FunnelEvent] += s.count;
      dayRow(s.day)[s.event as FunnelEvent] += s.count;
    }
    for (const o of orders) {
      totals.paid += o.count;
      dayRow(o.day).paid += o.count;
    }
    return {
      days,
      totals,
      daily: [...byDay]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, row]) => ({ day, ...row })),
      /** The first day anything was counted, whatever `days` is. */
      countingFrom: began!.counting_from,
      homeClicks: steps
        .filter((s) => s.event.startsWith(HOME_CLICK))
        .map((s) => ({ day: s.day, block: s.event.slice(HOME_CLICK.length), count: s.count })),
      /** The first day every home page block was counted (some were counted earlier). */
      homeClicksFrom: began!.home_clicks_from,
      topProducts: top,
    };
  }
}
