import { Injectable } from '@nestjs/common';
import { HealthService, type Check } from './health.service.js';

/** How long an answer is reused, so a monitor or a stranger asking often cannot load the database. */
export const SHOP_HEALTH_FRESH_MS = 30_000;
/** A failure that could be a blip counts once it is seen again at least this much later. */
export const SHOP_HEALTH_CONFIRM_MS = 10_000;

/** One plain sentence about one check. GET /health/shop is public: no order number, amount, email or setting value. */
export interface ShopHealthLine {
  check: string;
  says: string;
}

export interface ShopHealth {
  success: boolean;
  status: 'ok' | 'attention';
  /** What needs doing now: any of these makes the answer 503. */
  problems: ShopHealthLine[];
  /** Worth knowing; never changes the status. */
  notes: ShopHealthLine[];
  /** When the checks ran (an answer is reused for 30 seconds). */
  time: string;
}

const SAYS = {
  config:
    'A setting the API cannot run without is missing. Open /health to see which, and set it in Render.',
  database: 'The database does not answer. Look at the project in Supabase, then at /health.',
  auth: 'Sign-in does not work. Look at the project in Supabase, then at /health.',
  schema:
    'The database lacks tables this version needs. Look at the last deploy in Render and at /health.',
  migrations:
    'A database change did not go through with the last release. Open /health to see which, and follow the release notes.',
  payments:
    'A payment needs a person: Square or PayPal gave no clear answer, or still holds money for a cancelled order. Look in Admin > Orders, and in Square or PayPal before contacting the buyer.',
  squareStock:
    'The scheduled Square sync is off, so items sold in person can stay for sale on the website. Open /health to see how to turn it on.',
  storage: 'Photo uploads do not work at the moment. Open /health for the reason.',
  discountCodes:
    'A discount code counts a different number of uses than its orders. Nothing was changed.',
} as const;
type CheckName = keyof typeof SAYS;

/** Checks that could not look (a timeout, a failed query) instead of finding something wrong. */
const COULD_NOT_LOOK: Partial<Record<CheckName, string>> = {
  payments: 'The payments could not be checked. Open /health for the reason.',
  squareStock: 'The Square stock sync could not be checked. Open /health for the reason.',
  discountCodes: 'The discount codes could not be checked.',
};

/** What `judge` makes of one failed check: an alarm at once, one only when seen twice, or a note. */
type Finding = ShopHealthLine & { when: 'now' | 'twice' | 'never' };

/** Reads the checks of GET /health: everything that is not ok, and how seriously to take it. */
export function judge(checks: Record<string, Check>): Finding[] {
  const found: Finding[] = [];
  const add = (check: CheckName, when: Finding['when'], says: string = SAYS[check]) =>
    found.push({ check, says, when });
  const bad = (name: CheckName) => checks[name]?.ok !== true;

  if (bad('config')) add('config', 'now');
  if (bad('database')) add('database', 'twice');
  // without a database nothing below it can be asked: that is one problem, not five
  const databaseUp = !bad('database');
  if (databaseUp && bad('schema')) add('schema', 'twice');
  if (bad('auth')) add('auth', 'twice');
  // 'skipped' is only not ok because the tables are missing or could not be read, which the schema line says; 'not-run' is a server still starting
  const state = checks.migrations?.state;
  if (bad('migrations') && state !== 'skipped')
    add('migrations', state === 'not-run' ? 'never' : 'now');
  for (const name of ['payments', 'squareStock'] as const)
    if (databaseUp && bad(name)) {
      if (checks[name]?.error) add(name, 'twice', COULD_NOT_LOOK[name]);
      else add(name, 'now');
    }
  if (bad('storage')) add('storage', 'never');
  if (databaseUp && bad('discountCodes'))
    add(
      'discountCodes',
      'never',
      checks.discountCodes?.error ? COULD_NOT_LOOK.discountCodes : undefined,
    );
  return found;
}

/**
 * GET /health/shop: can the shop sell and take money safely? One address for an uptime monitor that only looks at the status code.
 * GET /health stays 200 with a payment left unanswered or the stock sync off, since those do not stop the API; this one answers 503.
 * A failure that may be a blip (the database, sign-in, the tables, a check that could not look) is a note until a second check at
 * least SHOP_HEALTH_CONFIRM_MS later sees it too. What was seen is kept in memory, so it starts over with the server.
 */
@Injectable()
export class ShopHealthService {
  private last: { at: number; answer: ShopHealth } | null = null;
  private running: Promise<ShopHealth> | null = null;
  /** When each failure that may be a blip was first seen, without a good check since. */
  private readonly firstSeen = new Map<string, number>();

  constructor(private readonly health: HealthService) {}

  /** The latest answer, at most SHOP_HEALTH_FRESH_MS old. Requests that arrive during a check wait for that one. */
  report(): Promise<ShopHealth> {
    if (this.last && Date.now() - this.last.at < SHOP_HEALTH_FRESH_MS)
      return Promise.resolve(this.last.answer);
    this.running ??= this.check().finally(() => (this.running = null));
    return this.running;
  }

  private async check(): Promise<ShopHealth> {
    const at = Date.now();
    const { checks, integrations } = await this.health.shopChecks();
    const found = judge(checks);
    const key = (f: Finding) => `${f.check}: ${f.says}`;
    const blips = new Set(found.filter((f) => f.when === 'twice').map(key));
    for (const seen of this.firstSeen.keys()) if (!blips.has(seen)) this.firstSeen.delete(seen);

    const problems: ShopHealthLine[] = [];
    const notes: ShopHealthLine[] = [];
    for (const f of found) {
      const line = { check: f.check, says: f.says };
      if (f.when === 'never') notes.push(line);
      else if (f.when === 'now') problems.push(line);
      else {
        const first = this.firstSeen.get(key(f));
        if (first === undefined) this.firstSeen.set(key(f), at);
        if (first !== undefined && at - first >= SHOP_HEALTH_CONFIRM_MS) problems.push(line);
        else notes.push({ ...line, says: `${f.says} Seen once: it may pass by itself.` });
      }
    }
    const off = Object.keys(integrations).filter((name) => integrations[name] !== 'configured');
    if (off.length)
      notes.push({ check: 'integrations', says: `Not set up here: ${off.join(', ')}.` });
    const answer: ShopHealth = {
      success: problems.length === 0,
      status: problems.length ? 'attention' : 'ok',
      problems,
      notes,
      time: new Date(at).toISOString(),
    };
    this.last = { at: Date.now(), answer };
    return answer;
  }
}
