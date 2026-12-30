import { Injectable } from '@nestjs/common';
import { AppError } from '../../../common/errors.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import { AdminLog } from '../admin-log.service.js';

/** What each of a product's photos shows, in words (product_images.alt_text). A photo without one is described by the product's name. */
@Injectable()
export class PhotoAltsService {
  constructor(
    private readonly db: Db,
    private readonly log: AdminLog,
  ) {}

  /** The alt texts of the product's photos that have one, by photo address. */
  async list(itemId: string, queryable?: Queryable): Promise<Record<string, string>> {
    const rows = await this.db.many<{ image_url: string; alt_text: string }>(
      `select image_url, alt_text from public.product_images
        where square_item_id = $1 and alt_text is not null order by sort_order`,
      [itemId],
      queryable,
    );
    return Object.fromEntries(rows.map((r) => [r.image_url, r.alt_text]));
  }

  /** Saves one photo's alt text, already cleaned (null: none). Returns all of the product's alt texts. */
  async set(adminId: string, itemId: string, url: string, altText: string | null) {
    return this.db.transaction(async (tx) => {
      // a sync or a save of the product writes its photo rows anew: wait for it, so the words go on the new row
      await this.db.one(
        'select 1 from public.catalog_products where square_item_id = $1 for update',
        [itemId],
        tx,
      );
      const saved = await this.db.many(
        'update public.product_images set alt_text = $3 where square_item_id = $1 and image_url = $2 returning id',
        [itemId, url, altText],
        tx,
      );
      if (!saved.length) throw new AppError('That photo does not belong to this product.', 404);
      await this.log.write(adminId, 'product.photo_described', itemId, { url, altText }, tx);
      return this.list(itemId, tx);
    });
  }
}
