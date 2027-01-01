import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { isTest, siteBuildHookUrl, siteRebuildMinHours } from '../../config/app.config.js';
import { Db } from '../../database/db.service.js';
import { liveSaleFingerprint } from '../sales/live-sales.js';

/** How often to look for changes. A rebuild still waits for SITE_REBUILD_MIN_HOURS since the last one (unless a sale started or ended). */
const CHECK_MINUTES = 30;

/**
 * Whether a sale event started, ended or was edited between two fingerprints. The feed and the product pages then show a
 * price the checkout no longer (or not yet) charges, so the rebuild goes ahead without waiting SITE_REBUILD_MIN_HOURS. A
 * covered product changing during a sale does not count: that waits like any other product change.
 */
export function saleStartedOrEnded(before: string | null | undefined, after: string): boolean {
  const liveSales = (fingerprint: string | null | undefined) =>
    (fingerprint ?? '').split('|')[1]?.split('.')[0] ?? '';
  return liveSales(before) !== liveSales(after);
}

/**
 * Keeps the website's search-engine pages current. The sitemap, the Google Shopping feed and the page per product are written
 * when the website is built, so a product added in Square doesn't reach Google until the next build. This asks Netlify for one
 * (its build hook, SITE_BUILD_HOOK_URL) when what shoppers can see has changed: a product added, removed, renamed, repriced,
 * re-photographed or changing between in stock, sold out and pre-order; or an event they can read about. At most once every SITE_REBUILD_MIN_HOURS, except when a
 * sale event starts or ends (saleStartedOrEnded). Off without the hook.
 */
@Injectable()
export class SiteRebuildService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SiteRebuildService.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly db: Db) {}

  onModuleInit() {
    if (!siteBuildHookUrl() || isTest()) return;
    this.timer = setInterval(
      () => void this.check().catch(() => undefined),
      CHECK_MINUTES * 60_000,
    );
    this.timer.unref();
    this.logger.log(
      `Website rebuilds: checking every ${CHECK_MINUTES} min, at most every ${siteRebuildMinHours()} h.`,
    );
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** A short summary of every product and event shoppers can see; it changes when any of them changes in a way the website shows. */
  async fingerprint() {
    const row = await this.db.one<{ fingerprint: string }>(
      `select md5(coalesce(string_agg(concat_ws('|', id, name, price_cents, status, images[1]), ',' order by id), '')) as fingerprint
         from public.storefront_products`,
    );
    // the events page is written at build time too; nothing is added while there are none, so a shop without any keeps its summary
    const events = await this.db.one<{ fingerprint: string | null }>(
      `select md5(string_agg(jsonb_build_array(name, venue, city, start_date, end_date)::text, ',' order by start_date, id)) as fingerprint
         from public.store_events where is_visible and is_confirmed and start_date is not null`,
    );
    // a sale event starting or ending changes the prices shown, though no product changed
    const sales = liveSaleFingerprint();
    // before the "|": what follows it is the sales (saleStartedOrEnded)
    return (
      (row?.fingerprint ?? '') +
      (events?.fingerprint ? `-${events.fingerprint}` : '') +
      (sales ? `|${sales}` : '')
    );
  }

  /** Asks Netlify for a rebuild if the products changed since the last one asked for and it has been long enough. */
  async check(now = new Date()): Promise<'off' | 'unchanged' | 'waiting' | 'requested' | 'failed'> {
    const hook = siteBuildHookUrl();
    if (!hook) return 'off';
    const fingerprint = await this.fingerprint();
    const last = await this.db.one<{ fingerprint: string | null; requested_at: string | null }>(
      'select fingerprint, requested_at from public.site_rebuild where id',
    );
    if (last?.fingerprint === fingerprint) return 'unchanged';
    const wait = siteRebuildMinHours() * 3_600_000;
    if (
      last?.requested_at &&
      now.getTime() - new Date(last.requested_at).getTime() < wait &&
      !saleStartedOrEnded(last.fingerprint, fingerprint)
    )
      return 'waiting';
    const res = await fetch(hook, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!res?.ok) {
      this.logger.warn(`Website rebuild request failed: ${res ? res.status : 'no answer'}`);
      return 'failed';
    }
    await this.db.exec(
      `insert into public.site_rebuild (id, fingerprint, requested_at) values (true, $1, $2)
       on conflict (id) do update set fingerprint = excluded.fingerprint, requested_at = excluded.requested_at`,
      [fingerprint, now.toISOString()],
    );
    this.logger.log(
      'Asked Netlify to rebuild the website: the products or events shoppers see have changed.',
    );
    return 'requested';
  }
}
