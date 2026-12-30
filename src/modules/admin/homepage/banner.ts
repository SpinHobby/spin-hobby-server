import { AppError } from '../../../common/errors.js';
import { type MomentEdge, shopMomentIso } from '../../../common/shop-moment.js';
import { isUuid } from '../categories/category-id.js';
import { numberBetween } from '../products/dto/photo-frame.dto.js';
import type { PhotoFrame } from '../products/photo-frames.service.js';

/** The most ads the banner holds. More than this and the late ones are never seen. */
export const MAX_ADS = 10;
/** The most products an admin picks to show behind one ad. */
export const MAX_PICKED = 12;
/** How many product pictures sit behind one ad. */
export const BACKDROP_PHOTOS = 5;
/** How far in an ad's own photo can be zoomed. Keep in step with MAX_ZOOM in spin-hobby src/v3/admin/FocusPicker.tsx. */
export const MAX_PHOTO_ZOOM = 3;

export const BACKDROPS = ['products', 'photo', 'chosen'] as const;
export type Backdrop = (typeof BACKDROPS)[number];

export function backdropValue(value: unknown): Backdrop {
  if (!BACKDROPS.includes(value as Backdrop))
    throw new AppError('backdrop must be products, photo or chosen.');
  return value as Backdrop;
}

/** Product ids in the order picked: text, no repeats, at most MAX_PICKED. */
export function pickedProducts(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !id || id.length > 80))
    throw new AppError('productIds must be a list of product ids.');
  const ids = [...new Set(value as string[])];
  if (ids.length > MAX_PICKED) throw new AppError(`Pick at most ${MAX_PICKED} products for an ad.`);
  return ids;
}

/** The event an ad is tied to, or null for none. */
export function adEventId(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (!isUuid(value)) throw new AppError('eventId must be the id of an event.');
  return value;
}

/** The point an ad's own photo is framed on, and how far in; null for the middle of the photo. */
export function photoFocusValue(value: unknown): PhotoFrame | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object') throw new AppError('photoFocus must hold x, y and zoom.');
  const { x, y, zoom } = value as Record<string, unknown>;
  return {
    x: numberBetween(x, 'x', 0, 100),
    y: numberBetween(y, 'y', 0, 100),
    zoom: numberBetween(zoom, 'zoom', 1, MAX_PHOTO_ZOOM),
  };
}

/** A date and time, or null for "no limit". `edge` 'end': a date alone runs to the end of that day (common/shop-moment.ts). */
export function optionalMoment(
  value: unknown,
  field: string,
  edge: MomentEdge = 'start',
): string | null {
  if (value === null || value === undefined || value === '') return null;
  return shopMomentIso(value, `${field} must be a date.`, edge); // without a zone: shop time (common/shop-moment.ts)
}

/** Whether an ad shows at `now`: switched on, and inside its dates. */
export function isLive(
  ad: { is_visible: boolean; starts_at: string | Date | null; ends_at: string | Date | null },
  now = new Date(),
): boolean {
  if (!ad.is_visible) return false;
  if (ad.starts_at && new Date(ad.starts_at) > now) return false;
  return !(ad.ends_at && new Date(ad.ends_at) <= now);
}

/**
 * The products behind each ad. An ad with picked products shows those (the ones shoppers can still see, in the order picked); the
 * others share the pool of recent products, each taking the next few so two ads never show the same pictures while there are enough.
 */
export function dealBackdrops<P extends { id: string }>(
  ads: { backdrop: Backdrop; product_ids: string[] }[],
  byId: Map<string, P>,
  pool: P[],
): P[][] {
  let next = 0;
  return ads.map((ad) => {
    if (ad.backdrop === 'photo') return [];
    const picked =
      ad.backdrop === 'chosen' ? ad.product_ids.flatMap((id) => byId.get(id) ?? []) : [];
    if (picked.length) return picked;
    if (!pool.length) return [];
    const dealt: P[] = [];
    for (let i = 0; i < Math.min(BACKDROP_PHOTOS, pool.length); i += 1)
      dealt.push(pool[(next + i) % pool.length]);
    next += dealt.length;
    return dealt;
  });
}
