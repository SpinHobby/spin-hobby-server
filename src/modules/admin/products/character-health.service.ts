import { SHOP_TIME_ZONE } from '../../../config/shop.config.js';
import { Injectable } from '@nestjs/common';
import { Db } from '../../../database/db.service.js';
import {
  buildCharacterHealth,
  type CharacterHealthReport,
  type HealthRow,
} from './character-health.js';

/** How long a report is reused, so opening product after product does not rescan the catalogue each time. */
const CACHE_MS = 60_000;

/**
 * Read-only counts about product characters, for deciding whether a "faces" row can be built. Admin only and it changes nothing, so it
 * has no env switch (decided on purpose: shoppers never reach it, and staff-only reads need no gate). It scans the whole catalogue and
 * the product edit drawer asks for it on every open, so the answer is kept for a minute.
 */
@Injectable()
export class CharacterHealthService {
  private cached: { at: number; report: CharacterHealthReport } | null = null;

  constructor(private readonly db: Db) {}

  async report(): Promise<CharacterHealthReport> {
    if (this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached.report;
    const report = await this.build();
    this.cached = { at: Date.now(), report };
    return report;
  }

  private async build(): Promise<CharacterHealthReport> {
    // "buyable" is the storefront's own idea: a price, a photo, and status in/low (what the "new" group shows). Weeks start on Monday in
    // the shop's time zone. The face point is looked up for the first photo only, the one a face crop would be cut from.
    const [rows, week] = await Promise.all([
      this.db.many<{
        character: string | null;
        series: string | null;
        buyable: boolean;
        first_photo_has_focus: boolean;
        week_start: string;
        created_minute: string;
      }>(
        `select p.character, p.series,
                (p.price_cents > 0 and cardinality(p.images) > 0 and p.status in ('in', 'low')) as buyable,
                exists (select 1 from public.photo_focus f where f.square_item_id = p.id and f.image_url = p.images[1]) as first_photo_has_focus,
                to_char(date_trunc('week', p.created_at at time zone '${SHOP_TIME_ZONE}'), 'YYYY-MM-DD') as week_start,
                to_char(date_trunc('minute', p.created_at), 'YYYY-MM-DD"T"HH24:MI') as created_minute
           from public.storefront_products p`,
      ),
      this.db.one<{ week_start: string }>(
        `select to_char(date_trunc('week', now() at time zone '${SHOP_TIME_ZONE}'), 'YYYY-MM-DD') as week_start`,
      ),
    ]);
    const health: HealthRow[] = rows.map((r) => ({
      character: r.character,
      series: r.series,
      buyable: r.buyable,
      firstPhotoHasFocus: r.first_photo_has_focus,
      weekStart: r.week_start,
      createdMinute: r.created_minute,
    }));
    return buildCharacterHealth(health, week?.week_start ?? '1970-01-05');
  }
}
