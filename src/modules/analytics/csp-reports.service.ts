import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { shopWallSql } from '../../common/shop-time.js';
import { Db } from '../../database/db.service.js';
import type { CspViolation } from './csp-report.js';
import { SALE_STATUSES } from './sale-statuses.js';
import {
  CspTally,
  cspVerdict,
  fitDay,
  groupKey,
  isKnown,
  isOther,
  KEEP_DAYS,
  type CspCount,
  type CspGroup,
} from './csp-summary.js';

/** Counts are kept in memory and written at most this often. */
const WRITE_EVERY_MS = 30_000;
/** The most groups the summary lists (the verdict reads them all). */
const MAX_LISTED = 200;

interface GroupRow {
  directive: string;
  blocked: string;
  page: string;
  source: string;
  report_only: boolean;
}
const toGroup = (r: GroupRow): CspGroup => ({
  directive: r.directive,
  blocked: r.blocked,
  page: r.page,
  source: r.source,
  reportOnly: r.report_only,
});

/**
 * What the website's Content-Security-Policy refused, or would refuse: a log line each, and counts per shop day for the owner's card
 * in Admin > Settings. Counting never makes a request wait or fail: a write that fails is tried again with the next one.
 */
@Injectable()
export class CspReportsService implements OnModuleDestroy {
  private readonly logger = new Logger('CSP');
  private readonly tally = new CspTally();
  private timer?: NodeJS.Timeout;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly db: Db) {}

  /** One log line each ("CSP" in the server's logs), and counted. Not sent to Sentry: a stray report is not an error. */
  record(violations: CspViolation[]) {
    for (const v of violations) {
      this.logger.warn(
        `${v.reportOnly ? 'would block' : 'blocked'} ${v.directive} ${v.blocked} on ${v.page}${v.source ? ` (from ${v.source})` : ''}`,
      );
      this.tally.add(v);
    }
    if (!this.tally.empty) this.writeLater();
  }

  private writeLater() {
    if (this.timer) return;
    this.timer = setTimeout(() => void this.flush(), WRITE_EVERY_MS);
    this.timer.unref();
  }

  /** Writes what was counted since the last write. Never throws: counts that could not be written are kept for the next time. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    return (this.writing = this.writing.then(async () => {
      for (const [day, rows] of this.tally.take())
        try {
          await this.write(day, rows);
        } catch (error) {
          for (const row of rows) this.tally.put(row);
          this.writeLater();
          this.logger.warn(
            `Could not save the report counts: ${error instanceof Error ? error.message : 'unknown error'}`,
          );
        }
    }));
  }

  private write(day: string, counted: CspCount[]) {
    return this.db.transaction(async (tx) => {
      // one writer at a time, so two servers cannot both use the day's last free rows
      await this.db.exec("select pg_advisory_xact_lock(hashtext('csp-reports'))", [], tx);
      const existing = await this.db.many<GroupRow>(
        'select directive, blocked, page, source, report_only from public.csp_reports_daily where day = $1',
        [day],
        tx,
      );
      const rows = fitDay(counted, new Set(existing.map((r) => groupKey(toGroup(r)))));
      await this.db.exec(
        `insert into public.csp_reports_daily as old (day, directive, blocked, page, source, report_only, count, first_seen, last_seen)
         select $1::date, * from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[], $7::int[], $8::timestamptz[], $9::timestamptz[])
         on conflict (day, directive, blocked, page, source, report_only) do update set
           count = old.count + excluded.count,
           first_seen = least(old.first_seen, excluded.first_seen),
           last_seen = greatest(old.last_seen, excluded.last_seen)`,
        [
          day,
          rows.map((r) => r.directive),
          rows.map((r) => r.blocked),
          rows.map((r) => r.page),
          rows.map((r) => r.source),
          rows.map((r) => r.reportOnly),
          rows.map((r) => r.count),
          rows.map((r) => r.firstSeen.toISOString()),
          rows.map((r) => r.lastSeen.toISOString()),
        ],
        tx,
      );
      await this.db.exec(
        `delete from public.csp_reports_daily where day < ${shopWallSql('now()')}::date - ${KEEP_DAYS}`,
        [],
        tx,
      );
    });
  }

  /** The last `days` shop days (today included) for the owner: each kind of report, and what the numbers can prove. */
  async summary(days: number) {
    const today = `${shopWallSql('now()')}::date`;
    const since = `${today} - ${days - 1}`;
    const began = '(select since from public.csp_reports_counting)';
    const [window, rows, visits, orders] = await Promise.all([
      this.db.one<{ from: string; to: string; counting_from: string | null }>(
        `select (${since})::text as "from", ${today}::text as "to",
                (select ${shopWallSql('since')}::date::text from public.csp_reports_counting) as counting_from`,
      ),
      this.db.many<GroupRow & { count: number; first_seen: string; last_seen: string }>(
        `select directive, blocked, page, source, report_only, sum(count)::int as count,
                min(first_seen) as first_seen, max(last_seen) as last_seen
           from public.csp_reports_daily where day >= ${since}
          group by directive, blocked, page, source, report_only
          order by max(last_seen) desc, directive, blocked, page, source, report_only`,
      ),
      this.db.many<{ day: string }>(
        `select distinct day::text as day from public.analytics_daily
          where day >= ${since} and event in ('visit', 'product_view') order by 1`,
      ),
      // real payments only, and only while reports were counted: an order before that, a test payment or a free one proves nothing
      this.db.many<{ provider: 'square' | 'paypal'; count: number }>(
        `select provider::text as provider, count(*)::int as count from public.orders
          where paid_at is not null and status::text = any($1::text[]) and total_cents > 0
            and coalesce(provider_payment_id, '') !~ '^(test-|SAMPLE-)'
            and ${shopWallSql('paid_at')}::date >= ${since} and paid_at >= ${began}
          group by provider`,
        [SALE_STATUSES],
      ),
    ]);
    const groups = rows.map((r) => ({
      ...toGroup(r),
      count: r.count,
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
      known: isKnown(r),
      other: isOther(r),
    }));
    const visitDays = visits.map((v) => v.day);
    const paid = (provider: string) => orders.find((o) => o.provider === provider)?.count ?? 0;
    return {
      days,
      from: window!.from,
      to: window!.to,
      /** The shop day counting began. */
      countingFrom: window!.counting_from,
      verdict: cspVerdict({
        groups,
        days,
        from: window!.from,
        to: window!.to,
        countingFrom: window!.counting_from,
        visitDays,
      }),
      groups: groups.slice(0, MAX_LISTED),
      /** How many more kinds there are than `groups` lists. */
      unlisted: Math.max(0, groups.length - MAX_LISTED),
      visitDays,
      paidOrders: { square: paid('square'), paypal: paid('paypal') },
    };
  }

  async onModuleDestroy() {
    await this.flush();
    clearTimeout(this.timer); // a last write that failed would otherwise plan another
  }
}
