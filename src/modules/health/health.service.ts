import { Injectable } from '@nestjs/common';
import { Db } from '../../database/db.service.js';
import {
  APPLY_BY_HAND,
  MigrationService,
  RELEASE_DOC,
} from '../../database/migrations/migration.service.js';
import { stagingAdmin } from '../auth/staging-admin.js';
import { explainDbError } from './db-error.js';
import { SquareFreshnessService } from '../square-sync/square-freshness.service.js';
import { StuckPaymentsService } from '../payments/stuck-payments.service.js';
import { CodeUsesCheckService } from '../discounts/code-uses-check.service.js';
import { environmentName, isEnvSet, releaseVersion } from '../../config/app.config.js';
import {
  supabasePublishableKey,
  supabaseServiceKey,
  supabaseUrl,
} from '../../config/supabase.config.js';
import { devLoginFlag } from '../../config/auth.config.js';
import {
  SHOP_FIXED_SINCE,
  SHOP_TIME_ZONE,
  ZONE_PROBE,
  runtimeZoneCheck,
  utcOffsetLabel,
} from '../../common/shop-time.js';

export type Check = { ok: boolean; [key: string]: unknown };

/** Settings the API cannot run without. */
const REQUIRED = [
  'DATABASE_URL',
  'SUPABASE_URL',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
];
/** Integrations that are switched on by their settings; reported, but never fail readiness. */
const OPTIONAL: Record<string, string[]> = {
  paypal: ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET'],
  square: ['SQUARE_ACCESS_TOKEN', 'SQUARE_APPLICATION_ID', 'SQUARE_LOCATION_ID'],
  // Without both, every Square webhook is refused (webhooks/square-signature.ts) and in-person sales reach the website's stock
  // only through the scheduled sync. Only whether they are set is reported, never their values.
  squareWebhook: ['SQUARE_WEBHOOK_SIGNATURE_KEY', 'SQUARE_WEBHOOK_URL'],
  email: ['RESEND_API_KEY', 'FROM_EMAIL'],
  cashierAi: ['ANTHROPIC_API_KEY'],
  auditDrive: ['GOOGLE_SERVICE_ACCOUNT_JSON', 'AUDIT_DRIVE_FOLDER_ID'],
  receiptsDrive: ['GOOGLE_SERVICE_ACCOUNT_JSON', 'RECEIPTS_DRIVE_FOLDER_ID'],
};
/** Tables the current code relies on (one per migration, newest last). */
const TABLES = [
  'profiles',
  'store_settings',
  'catalog_products',
  'hero_slides',
  'ai_usage_log',
  'store_categories',
];

/** The database's own offset for the shop's zone at ZONE_PROBE, in minutes: its time-zone data, not the shop's rule. */
const DATABASE_ZONE_PROBE_SQL = `select (extract(epoch from (timestamptz '${ZONE_PROBE}' at time zone '${SHOP_TIME_ZONE}')
  - (timestamptz '${ZONE_PROBE}' at time zone 'UTC')) / 60)::int as minutes`;

/** The zone-data line is information only, so a slow database gets 2 seconds for it, not the readiness checks' 12. */
export const SHOP_TIME_PROBE_MS = 2_000;

/** Gives a slow dependency 12 seconds to answer, so the health check itself can never hang. */
async function timed<T>(fn: () => Promise<T>, ms = 12_000): Promise<T> {
  return Promise.race([
    fn(),
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), ms),
    ),
  ]);
}

/** How long GET /health/shop waits for its checks before it answers with those it has: monitors give up after 15 to 30 seconds. */
export const SHOP_CHECKS_MS = 14_000;

/**
 * Is the API healthy, and if not, why? Each check answers `{ ok, ...details }` with a hint for the
 * person debugging a deployment. Readiness depends on config, database, schema and auth; storage,
 * migrations and the optional integrations are reported for information.
 */
@Injectable()
export class HealthService {
  constructor(
    private readonly db: Db,
    private readonly migrations: MigrationService,
    private readonly squareFreshness: SquareFreshnessService,
    private readonly stuckPayments: StuckPaymentsService,
    private readonly codeUses: CodeUsesCheckService,
  ) {}

  /** `npm run dev:local`: no Supabase at all; sign-in and uploads are simulated locally. */
  private get localDev() {
    return devLoginFlag();
  }

  /** The report being made right now, if any. */
  private running?: ReturnType<HealthService['build']>;

  /** The state of things now. Callers that ask while a report is being made share it; a finished one is never reused. */
  report() {
    this.running ??= this.build().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async build() {
    const checks: Record<string, Check> = {};
    checks.config = this.config();
    checks.database = await this.database();
    checks.schema = checks.database.ok
      ? await this.schema()
      : { ok: false, error: 'database_unavailable' };
    checks.migrations = this.migrationStatus(checks.schema);
    checks.auth = await this.auth();
    checks.storage = await this.storage();
    checks.squareStock = checks.database.ok
      ? await this.squareStock()
      : { ok: false, error: 'database_unavailable' };
    checks.payments = checks.database.ok
      ? await this.payments()
      : { ok: false, error: 'database_unavailable' };
    checks.discountCodes = checks.database.ok
      ? await this.discountCodes()
      : { ok: false, error: 'database_unavailable' };

    const ok = ['config', 'database', 'schema', 'auth'].every((name) => checks[name].ok);
    return {
      ok,
      body: {
        success: ok,
        status: ok ? 'ok' : 'degraded',
        checks,
        integrations: this.integrations(),
        environment: environmentName(),
        version: releaseVersion(),
        time: new Date().toISOString(),
        shopTime: await this.shopTime(checks.database.ok),
      },
    };
  }

  /**
   * The same checks for GET /health/shop (shop-health.ts), side by side instead of one after another, so the answer comes within
   * SHOP_CHECKS_MS even when several hang. One that has not finished by then counts as failed with a timeout.
   */
  async shopChecks() {
    const checks: Record<string, Check> = { config: this.config() };
    const names = [
      'database',
      'schema',
      'auth',
      'storage',
      'squareStock',
      'payments',
      'discountCodes',
    ];
    const keep = async (name: string, run: () => Promise<Check>) => {
      const result = await run();
      checks[name] = result;
      return result;
    };
    const needDatabase = async () => {
      if (!(await keep('database', () => this.database())).ok) return;
      await Promise.all([
        keep('schema', () => this.schema()),
        keep('squareStock', () => this.squareStock()),
        keep('payments', () => this.payments()),
        keep('discountCodes', () => this.discountCodes()),
      ]);
    };
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([
        needDatabase(),
        keep('auth', () => this.auth()),
        keep('storage', () => this.storage()),
      ]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHOP_CHECKS_MS);
      }),
    ]);
    clearTimeout(timer);
    const done = { ...checks }; // what finishes later must not change this answer
    const missing = (name: string): Check => ({
      ok: false,
      error:
        name !== 'database' && done.database?.ok === false ? 'database_unavailable' : 'timeout',
    });
    for (const name of names) done[name] ??= missing(name);
    done.migrations = this.migrationStatus(done.schema);
    return { checks: done, integrations: this.integrations() };
  }

  private config(): Check {
    const missing = REQUIRED.filter(
      (k) => !isEnvSet(k) && !(this.localDev && k !== 'DATABASE_URL'),
    );
    return { ok: missing.length === 0, missing };
  }

  private async database(): Promise<Check> {
    const started = Date.now();
    try {
      await timed(() => this.db.one('select 1 as ok'));
      return { ok: true, latencyMs: Date.now() - started };
    } catch (error) {
      return { ok: false, ...explainDbError(error) };
    }
  }

  /** Are the tables the code relies on there? */
  private async schema(): Promise<Check> {
    try {
      const rows = await this.db.many<{ name: string; present: boolean }>(
        'select t as name, to_regclass($1 || t) is not null as present from unnest($2::text[]) t',
        ['public.', TABLES],
      );
      const missingTables = rows.filter((r) => !r.present).map((r) => r.name);
      return {
        ok: missingTables.length === 0,
        missingTables,
        ...(missingTables.length
          ? {
              hint: 'Apply the migrations in supabase/migrations (the server does this on start when migration history exists).',
            }
          : {}),
      };
    } catch (error) {
      return { ok: false, ...explainDbError(error) };
    }
  }

  /**
   * Skipped (gaps) or failed migrations make this check not ok, with a warning naming the files. On purpose they do not fail
   * readiness: the shop keeps serving on the schema it has, and the host only watches /health/live anyway.
   */
  private migrationStatus(schema: Check): Check {
    const status = this.migrations.status;
    const warnings = [
      ...(status.failed
        ? [
            `Migration ${status.failed} FAILED and was rolled back; not tried after it: ${(status.notRun ?? []).join(', ') || 'none'}. ` +
              `Applied this start: ${status.applied.join(', ') || 'none'}.`,
          ]
        : []),
      ...(status.skipped?.length
        ? [
            `SKIPPED, never run automatically: ${status.skipped.join(', ')}. Apply by hand: ${APPLY_BY_HAND}.`,
          ]
        : []),
    ];
    return {
      ok: status.state === 'ok' || (status.state === 'skipped' && schema.ok === true),
      ...(warnings.length ? { warning: `${warnings.join(' ')} See ${RELEASE_DOC}.` } : {}),
      ...status,
    };
  }

  /** Can we reach Supabase Auth with our key, and which sign-in methods does it offer? */
  private async auth(): Promise<Check> {
    const url = supabaseUrl();
    const key = supabasePublishableKey();
    if (this.localDev) return { ok: true, mode: 'local-dev-login' };
    if (!url || !key) {
      return {
        ok: false,
        error: 'not_configured',
        hint: 'Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY.',
      };
    }
    try {
      const res = await timed(() => fetch(`${url}/auth/v1/settings`, { headers: { apikey: key } }));
      if (!res.ok) {
        return {
          ok: false,
          error: res.status === 401 ? 'key_rejected' : `http_${res.status}`,
          hint: 'Check SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY belong to the same project.',
        };
      }
      const settings = (await res.json()) as { external?: Record<string, boolean> };
      return {
        ok: true,
        password: Boolean(settings.external?.email),
        google: Boolean(settings.external?.google),
        discord: Boolean(settings.external?.discord),
        ...(stagingAdmin() && { stagingAdmin: true }),
      };
    } catch {
      return { ok: false, error: 'unreachable', hint: 'SUPABASE_URL could not be reached.' };
    }
  }

  /** Can the admin upload photos? (The product-images bucket exists and our key may use it.) */
  private async storage(): Promise<Check> {
    const url = supabaseUrl();
    const service = supabaseServiceKey();
    if (this.localDev && (!url || !service)) return { ok: true, mode: 'local-disk' };
    if (!url || !service) {
      return {
        ok: false,
        error: 'not_configured',
        hint: 'Set SUPABASE_SERVICE_ROLE_KEY for photo uploads.',
      };
    }
    try {
      const res = await timed(() =>
        fetch(`${url}/storage/v1/bucket/product-images`, {
          headers: { Authorization: `Bearer ${service}`, apikey: service },
        }),
      );
      if (res.ok) return { ok: true };
      const missing = res.status === 404 || res.status === 400;
      return {
        ok: false,
        error: missing
          ? 'bucket_missing'
          : res.status === 401 || res.status === 403
            ? 'key_rejected'
            : `http_${res.status}`,
        hint: missing
          ? 'The product-images bucket is created by migration 20260929120000.'
          : 'Check SUPABASE_SERVICE_ROLE_KEY.',
      };
    } catch {
      return { ok: false, error: 'unreachable' };
    }
  }

  /**
   * Is Square keeping the website's stock fresh: the scheduled sync's interval and how long ago Square's last webhook arrived. Reported
   * for information; never fails readiness.
   */
  private async squareStock(): Promise<Check> {
    try {
      return { ...(await timed(() => this.squareFreshness.report())) };
    } catch (error) {
      return { ok: false, ...explainDbError(error) };
    }
  }

  /**
   * Charges with no answer from the payment provider for longer than they should take to settle (the buyer may have been charged with
   * no order recorded). Reported for information; never fails readiness.
   */
  private async payments(): Promise<Check> {
    try {
      return { ...(await timed(() => this.stuckPayments.report())) };
    } catch (error) {
      return { ok: false, ...explainDbError(error) };
    }
  }

  /**
   * Discount codes whose stored count of uses differs from the orders holding them (a count left one too high by an order that crossed
   * a deploy or rollback). How many only: the codes are hinted at in the server log, since this page is public. The answer is at most
   * a few minutes old (CodeUsesCheckService.report), so a monitor polling this page never runs the query each time. Never fails readiness.
   */
  private async discountCodes(): Promise<Check> {
    try {
      return { ...(await timed(() => this.codeUses.report())) };
    } catch (error) {
      return { ok: false, ...explainDbError(error) };
    }
  }

  /**
   * Whether Node's and the database's own time-zone data agree with the shop's rule for Calgary in December 2026
   * (src/common/shop-time.ts). Shop time never depends on them, so this is information only and never fails readiness: it tells the
   * owner when a runtime still carries data from before Alberta stopped changing its clocks.
   */
  private async shopTime(databaseUp: boolean) {
    const { rule, runtime: node } = runtimeZoneCheck();
    let database: number | null = null;
    if (databaseUp) {
      try {
        const row = await timed(
          () => this.db.one<{ minutes?: number | null }>(DATABASE_ZONE_PROBE_SQL),
          SHOP_TIME_PROBE_MS,
        );
        database = typeof row?.minutes === 'number' ? row.minutes : null;
      } catch {
        database = null;
      }
    }
    const say = (who: string, minutes: number | null) =>
      minutes === null
        ? `${who} could not be asked.`
        : minutes === rule
          ? `${who} agrees (${utcOffsetLabel(minutes)}).`
          : `${who} says ${utcOffsetLabel(minutes)}: out of date, and not used for shop time.`;
    const tzData = process.versions.tz ?? 'unknown';
    return {
      summary: `Calgary time is ${utcOffsetLabel(rule)} all year since ${SHOP_FIXED_SINCE?.slice(0, 10)} (the shop's own rule). For December 2026, ${say(`Node's time-zone data (${tzData})`, node)} ${say("The database's time-zone data", database)}`,
      rule: utcOffsetLabel(rule),
      node: { tzData, december2026: utcOffsetLabel(node), agrees: node === rule },
      database:
        database === null
          ? { december2026: null, agrees: null }
          : { december2026: utcOffsetLabel(database), agrees: database === rule },
    };
  }

  /** Which optional integrations have all their settings. */
  private integrations(): Record<string, string> {
    return Object.fromEntries(
      Object.entries(OPTIONAL).map(([name, keys]) => [
        name,
        keys.every(isEnvSet) ? 'configured' : 'not_configured',
      ]),
    );
  }
}
