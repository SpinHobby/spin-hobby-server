import { shopDayOf } from '../../common/shop-time.js';
import type { CspViolation } from './csp-report.js';

/**
 * Counting Content-Security-Policy reports, and saying whether a period was clean. Plain functions: csp-reports.service.ts does the
 * reading and writing. Anyone can post a report, so everything here is capped, and nothing in a report is trusted.
 */

/** Different rows kept per shop day; the rest of the day is counted in one 'other' row. */
export const MAX_ROWS_PER_DAY = 300;
/** Days a row is kept. */
export const KEEP_DAYS = 60;

/** What makes two reports the same one. */
export interface CspGroup {
  directive: string;
  blocked: string;
  page: string;
  /** The file that did it, without its build hash or line; '' when the browser did not say. */
  source: string;
  reportOnly: boolean;
}
export interface CspCount extends CspGroup {
  /** Shop day, YYYY-MM-DD. */
  day: string;
  count: number;
  firstSeen: Date;
  lastSeen: Date;
}

/** Where a day's reports go once it has MAX_ROWS_PER_DAY rows. A real report always has a page, so it is never mistaken for this. */
export const OTHER: CspGroup = {
  directive: 'other',
  blocked: '',
  page: '',
  source: '',
  reportOnly: true,
};
export const isOther = (g: Pick<CspGroup, 'directive' | 'page'>) =>
  g.directive === OTHER.directive && g.page === '';

/** At most `max` characters, and no half characters: the database refuses those, and one would hold up every other report. */
const clean = (text: string, max: number) =>
  text.slice(0, max).replace(/\p{Surrogate}/gu, '\ufffd');

/** "https://spinhobby.com/assets/index-Ab12_x9Z.js:12" → ".../assets/index.js": the same file whichever build or line it was. */
export const sourceFile = (source: string | null) =>
  (source ?? '').replace(/:\d+$/, '').replace(/-[\w-]{8}(?=\.(?:m?js|css)$)/, '');

export const groupOf = (v: CspViolation): CspGroup => ({
  directive: clean(v.directive, 60),
  blocked: clean(v.blocked, 300),
  page: clean(v.page, 300),
  source: clean(sourceFile(v.source), 300),
  reportOnly: v.reportOnly,
});

export const groupKey = (g: CspGroup) =>
  JSON.stringify([g.directive, g.blocked, g.page, g.source, g.reportOnly]);

/** Adds counts to a list keyed by day and group, turning a group into 'other' when `fits` says there is no room for it. */
class Counts {
  private readonly rows = new Map<string, CspCount>();

  add(row: CspCount) {
    const key = `${row.day} ${groupKey(row)}`;
    const old = this.rows.get(key);
    if (!old) {
      this.rows.set(key, { ...row });
      return;
    }
    old.count += row.count;
    if (row.firstSeen < old.firstSeen) old.firstSeen = row.firstSeen;
    if (row.lastSeen > old.lastSeen) old.lastSeen = row.lastSeen;
  }

  has = (row: CspCount) => this.rows.has(`${row.day} ${groupKey(row)}`);
  list = () => [...this.rows.values()];
}

/**
 * These counts made to fit the day's limit: a group the day already has (`existing`, its keys from groupKey) or has room for stays,
 * any other is added to the day's 'other' row.
 */
export function fitDay(rows: CspCount[], existing: Set<string>, max = MAX_ROWS_PER_DAY) {
  const taken = new Set([...existing].filter((key) => key !== groupKey(OTHER)));
  const out = new Counts();
  for (const row of rows) {
    const key = groupKey(row);
    if (isOther(row) || taken.has(key)) out.add(row);
    else if (taken.size < max) {
      taken.add(key);
      out.add(row);
    } else out.add({ ...row, ...OTHER });
  }
  return out.list();
}

/** The reports counted in memory until they are written: never more than MAX_ROWS_PER_DAY groups and 'other' for a day. */
export class CspTally {
  private counts = new Counts();
  private groups = new Map<string, number>();

  get empty() {
    return this.groups.size === 0;
  }

  add(violation: CspViolation, at = new Date()) {
    this.put({
      ...groupOf(violation),
      day: shopDayOf(at),
      count: 1,
      firstSeen: at,
      lastSeen: at,
    });
  }

  /** Also takes back counts that could not be written. */
  put(row: CspCount) {
    const used = this.groups.get(row.day) ?? 0;
    const known = isOther(row) || this.counts.has(row);
    if (!known && used >= MAX_ROWS_PER_DAY) {
      this.counts.add({ ...row, ...OTHER });
      return;
    }
    this.groups.set(row.day, known ? used : used + 1);
    this.counts.add(row);
  }

  /** Everything counted so far, by day; the tally starts again at nothing. */
  take(): Map<string, CspCount[]> {
    const days = new Map<string, CspCount[]>();
    for (const row of this.counts.list()) {
      const list = days.get(row.day);
      if (list) list.push(row);
      else days.set(row.day, [row]);
    }
    this.counts = new Counts();
    this.groups = new Map();
    return days;
  }
}

/**
 * Reports that are expected and stay blocked on purpose. Only what the website's docs/SECURITY.md names ("Known gaps"): the photo
 * editor's Python in the admin. The same address on a shopper's page is not expected: that host serves anybody's code.
 */
export function isKnown(g: Pick<CspGroup, 'blocked' | 'page'>): boolean {
  if (!/^\/admin(\/|$)/.test(g.page)) return false;
  try {
    const url = new URL(g.blocked);
    return (
      url.origin === 'https://cdn.jsdelivr.net' &&
      (url.pathname === '/' || url.pathname.startsWith('/pyodide/'))
    );
  } catch {
    return false;
  }
}

export interface CspVerdict {
  kind: 'nothing' | 'known' | 'look';
  /** One sentence for the owner: whether the period was clean, and why it says so. */
  reason: string;
  /** The period proves a clean run: nothing to look at, counted from before it began, and visited on every finished day of it. */
  clean: boolean;
}

/** `from` is the period's first day, `to` (today) its last. `countingFrom` is the day counting began; `visitDays` the days with a visit. */
export function cspVerdict(period: {
  groups: Pick<CspGroup, 'directive' | 'blocked' | 'page'>[];
  days: number;
  from: string;
  to: string;
  countingFrom: string | null;
  visitDays: string[];
}): CspVerdict {
  const { groups, days, from, to, countingFrom, visitDays } = period;
  const last = days === 1 ? 'today' : `in the last ${days} days`;
  const unknown = groups.filter((g) => !isKnown(g));
  if (unknown.length) {
    const many = unknown.some(isOther) ? 'more kinds of report than can be listed' : null;
    const kinds =
      many ?? (unknown.length === 1 ? '1 kind of report' : `${unknown.length} kinds of report`);
    return {
      kind: 'look',
      reason: `Not clean: ${kinds} ${last} ${unknown.length === 1 && !many ? 'is' : 'are'} not on the expected list.`,
      clean: false,
    };
  }
  const kind = groups.length ? 'known' : 'nothing';
  const what = groups.length
    ? "Only the photo editor's Python was reported (expected)"
    : 'Nothing was reported';
  // the day counting began is only part of a day, so it does not count as a full one
  if (!countingFrom || countingFrom >= from)
    return {
      kind,
      reason: `${what} so far, but reports are only counted since ${countingFrom ?? 'today'}, which is not yet ${days === 1 ? 'a full day' : `${days} full days`}.`,
      clean: false,
    };
  // today is not over, so a visit is not expected on it yet
  const quiet = days - 1 - visitDays.filter((d) => d >= from && d < to).length;
  if (quiet > 0)
    return {
      kind,
      reason: `${what} ${last}, but no visit was counted on ${quiet === 1 ? '1 of those days' : `${quiet} of those days`}, so it proves little.`,
      clean: false,
    };
  return { kind, reason: `Clean: ${what[0].toLowerCase()}${what.slice(1)} ${last}.`, clean: true };
}
