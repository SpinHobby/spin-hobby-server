import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { errorText } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';

/**
 * Each code whose stored `uses` differs from the orders that really hold a use of it, at most 50. An order holds a use when it was paid
 * (paid_at: also when later refunded or cancelled by staff, which never give a use back), or while it is an open checkout whose charge
 * claimed one (code_claimed). A late payment recorded past the code's limit (code_over_limit) was never counted, so it holds none.
 */
const DIFFERING = `select c.id, c.code, c.uses::int as stored, coalesce(h.n, 0)::int as held
   from public.discount_codes c
   left join (
     select o.discount_code, count(*)::int as n
       from public.orders o
      where o.discount_code is not null
        and (o.paid_at is not null
             or (o.status = 'pending' and coalesce((o.provider_metadata ->> 'code_claimed')::boolean, false)))
        and not exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'code_over_limit')
      group by 1
   ) h on h.discount_code = c.code
  where c.uses <> coalesce(h.n, 0)
  order by c.code
  limit 50`;

export interface CodeUseDrift {
  /** The code's row id: the log names a code by it, since it cannot be spent. */
  id: string;
  code: string;
  stored: number;
  held: number;
}

export interface CodeUsesReport {
  /** Information only: false when some code's count differs. Never fails readiness. */
  ok: boolean;
  /** How many codes differ (at most 50 are looked at). The codes themselves are only in the server log: /health is public. */
  differing: number;
  warning?: string;
}

/** How long /health reuses the check's last answer: polled every few seconds, it must not run a query over every order each time. */
const REPORT_FRESH_MS = 5 * 60_000;
/** How long the check's query may take for /health (under the health check's own 12 seconds); one that hangs is given up and forgotten. */
export const REPORT_DEADLINE_MS = 10_000;

/** Codes shorter than this are named by their id alone: two characters of a 3- or 4-character code give most of it away. */
const HINT_MIN_LENGTH = 8;

/**
 * A code as the log names it: its row id, which tells codes apart and cannot be spent, and for a long code its first two characters
 * and its length as a hint (code 3f2a… (PT…, 14 characters)). Never the code itself: a drifting code can be a customer's single-use
 * points code that still works, and every points code starts PTS- and has 14 characters, so the hint alone could not tell two apart.
 */
const codeHint = (d: CodeUseDrift) =>
  d.code.length >= HINT_MIN_LENGTH
    ? `code ${d.id} (${d.code.slice(0, 2)}…, ${d.code.length} characters)`
    : `code ${d.id}`;

/** The start-up warning's text, naming no code in full. */
export function driftLine(drift: CodeUseDrift[]): string {
  return `Discount code uses differ from the orders that hold them (nothing was changed; check each in Admin > Discounts): ${drift
    .map((d) => `${codeHint(d)} counts ${d.stored}, orders hold ${d.held}`)
    .join('; ')}.`;
}

const toReport = (drift: CodeUseDrift[]): CodeUsesReport => ({
  ok: drift.length === 0,
  differing: drift.length,
  ...(drift.length
    ? {
        warning: `${drift.length} ${drift.length === 1 ? 'discount code counts a different number of uses than the orders that hold it' : 'discount codes count a different number of uses than the orders that hold them'}. The server log lists each by its id and first characters (search for "Discount code uses"). Nothing was changed.`,
      }
    : {}),
});

/**
 * A read-only check of discount code counts. A code's use used to be counted when an order was paid; it is now claimed when the charge
 * starts and given back when an unpaid order is cancelled. An order that crosses a deploy or a rollback between the two ways can leave
 * a count one too high (or low), which can hide a customer's single-use points code. This compares each count with the orders and
 * names the codes that differ in the log at start-up (by a hint, driftLine); GET /health shows how many, from an answer at most a few
 * minutes old. It never changes a count: a person decides.
 */
@Injectable()
export class CodeUsesCheckService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CodeUsesCheckService.name);

  /** The last answer and when it was asked for (a promise, so calls that arrive together share one query). */
  private remembered: { at: number; report: Promise<CodeUsesReport> } | null = null;

  constructor(private readonly db: Db) {}

  /** At start-up, in the background (never delays or stops the server): one warning naming the codes that differ. */
  onApplicationBootstrap() {
    void this.logDrift();
  }

  async differing(): Promise<CodeUseDrift[]> {
    const rows = await this.db.many<CodeUseDrift>(DIFFERING);
    return rows.map((r) => ({
      id: String(r.id),
      code: r.code,
      stored: Number(r.stored),
      held: Number(r.held),
    }));
  }

  /**
   * For /health: how many codes differ, asked of the database at most once every REPORT_FRESH_MS. A failure is not remembered, nor
   * is a query that hangs: past REPORT_DEADLINE_MS it is given up, so the next call asks again instead of waiting on it for 5 minutes.
   */
  report(): Promise<CodeUsesReport> {
    const now = Date.now();
    if (this.remembered && now - this.remembered.at < REPORT_FRESH_MS)
      return this.remembered.report;
    let timer: NodeJS.Timeout | undefined;
    const report = Promise.race([
      this.differing().then(toReport),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })),
          REPORT_DEADLINE_MS,
        );
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    const entry = { at: now, report };
    this.remembered = entry;
    report.catch(() => {
      if (this.remembered === entry) this.remembered = null;
    });
    return report;
  }

  /** Returns the codes it named (tests). */
  async logDrift(): Promise<CodeUseDrift[]> {
    try {
      const drift = await this.differing();
      this.remembered = { at: Date.now(), report: Promise.resolve(toReport(drift)) }; // /health starts from this answer
      if (drift.length) this.logger.warn(driftLine(drift));
      return drift;
    } catch (e) {
      this.logger.warn(`Discount code uses check failed: ${errorText(e)}`);
      return [];
    }
  }
}
