import { Injectable } from '@nestjs/common';
import { AppError } from '../../../common/errors.js';
import { facePointsEnabled } from '../../../config/photos.config.js';
import { Db } from '../../../database/db.service.js';
import type { PhotoFrame } from './photo-frames.service.js';

/** How many photos the photo computer is given at once. */
const CLAIM_LIMIT = 20;

/**
 * Face points found by the photo computer (Gleamshelf): it is given main photos nobody has set a point for, and what it saw is kept.
 * A photo is answered once (photo_face_looks), and a person's choice always wins: a point they set is never changed, and one they
 * cleared is not filled again.
 */
@Injectable()
export class FacePointsService {
  constructor(private readonly db: Db) {}

  /**
   * Main photos of products shoppers can see, still to be looked at, in product order after the product `after`. Nothing is reserved: a
   * photo is offered again until it is answered, and only the first answer counts.
   */
  async claim(after: string | null) {
    if (!facePointsEnabled()) return [];
    const rows = await this.db.many<{ id: string; image_url: string }>(
      `select p.id, p.images[1] as image_url
         from public.storefront_products p
        where cardinality(p.images) > 0
          and ($1::text is null or p.id > $1)
          and not exists (select 1 from public.photo_focus f where f.square_item_id = p.id and f.image_url = p.images[1])
          and not exists (select 1 from public.photo_face_looks l where l.square_item_id = p.id and l.image_url = p.images[1])
        order by p.id
        limit ${CLAIM_LIMIT}`,
      [after],
    );
    return rows.map((r) => ({ productId: r.id, imageUrl: r.image_url }));
  }

  /** Keeps what the photo computer saw in one photo. False when it was not used: switched off, or the photo was already settled. */
  async report(itemId: string, url: string, point: PhotoFrame | null): Promise<boolean> {
    if (!facePointsEnabled()) return false;
    const known = await this.db.one(
      'select 1 from public.product_images where square_item_id = $1 and image_url = $2',
      [itemId, url],
    );
    if (!known) throw new AppError('That photo does not belong to this product.', 404);
    return this.db.transaction(async (tx) => {
      // the look comes first, as in PhotoFocusService.clear: of an answer and a person's clearing at the same moment, the clearing stands
      const first = await this.db.one(
        `insert into public.photo_face_looks (square_item_id, image_url, outcome) values ($1, $2, $3)
         on conflict (square_item_id, image_url) do nothing returning 1`,
        [itemId, url, point ? 'face' : 'no_face'],
        tx,
      );
      if (!first) return false;
      if (!point) {
        // a point a person set since the claim stays, so "no face" was not used
        const set = await this.db.one(
          'select 1 from public.photo_focus where square_item_id = $1 and image_url = $2',
          [itemId, url],
          tx,
        );
        return set === null;
      }
      const saved = await this.db.one(
        `insert into public.photo_focus (square_item_id, image_url, x, y, zoom, set_by) values ($1, $2, $3, $4, $5, 'app')
         on conflict (square_item_id, image_url) do nothing returning 1`,
        [itemId, url, point.x, point.y, point.zoom],
        tx,
      );
      return saved !== null;
    });
  }
}
