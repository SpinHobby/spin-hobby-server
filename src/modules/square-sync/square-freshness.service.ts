import { Injectable } from '@nestjs/common';
import { Db } from '../../database/db.service.js';
import { isProduction, isStaging } from '../../config/app.config.js';
import { squareSyncIntervalMinutes } from '../../config/square.config.js';

/** When the last Square webhook arrived. Only deliveries with a valid signature are stored (WebhooksService), so this is the last real one. */
const LAST_SQUARE_WEBHOOK =
  "select max(received_at) as at from public.webhook_events where provider = 'square'";

export interface SquareFreshness {
  /** False only on the live site with the scheduled sync off: stock then depends on Square's webhook alone. */
  ok: boolean;
  /** SQUARE_SYNC_INTERVAL_MINUTES as the sync reads it (0 = only when asked). */
  syncIntervalMinutes: number;
  lastWebhookAt: string | null;
  /** Whole minutes since the last Square webhook; null when none has arrived. */
  lastWebhookAgeMinutes: number | null;
  /** A plain sentence for the person reading /health or the admin, when something needs doing. */
  warning?: string;
}

/**
 * Is Square keeping the website's stock fresh? Items sold in person reach the website through Square's inventory webhook, and through
 * the scheduled sync when SQUARE_SYNC_INTERVAL_MINUTES is set. Reported on GET /health and in the admin's Square readiness list.
 */
@Injectable()
export class SquareFreshnessService {
  constructor(private readonly db: Db) {}

  async report(): Promise<SquareFreshness> {
    const interval = squareSyncIntervalMinutes();
    const syncIntervalMinutes = Number.isFinite(interval) && interval > 0 ? interval : 0;
    const row = await this.db.one<{ at: string | Date | null }>(LAST_SQUARE_WEBHOOK);
    const at = row?.at ? new Date(row.at) : null;
    const lastWebhookAt = at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
    const lastWebhookAgeMinutes = lastWebhookAt
      ? Math.max(0, Math.floor((Date.now() - at!.getTime()) / 60_000))
      : null;
    const live = isProduction() && !isStaging();
    const warnings: string[] = [];
    if (live && !syncIntervalMinutes)
      warnings.push(
        "The scheduled Square sync is off (SQUARE_SYNC_INTERVAL_MINUTES is 0), so items sold in person leave the website only when Square's webhook arrives. Set SQUARE_SYNC_INTERVAL_MINUTES (for example 5) in Render.",
      );
    if (live && !lastWebhookAt)
      warnings.push(
        'No Square webhook has arrived yet: check the webhook subscription and SQUARE_WEBHOOK_SIGNATURE_KEY in Square Developer.',
      );
    return {
      ok: !(live && !syncIntervalMinutes),
      syncIntervalMinutes,
      lastWebhookAt,
      lastWebhookAgeMinutes,
      ...(warnings.length ? { warning: warnings.join(' ') } : {}),
    };
  }
}
