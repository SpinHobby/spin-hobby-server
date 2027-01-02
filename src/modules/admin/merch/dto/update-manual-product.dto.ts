import { OptionalText, Provided, Rule, Text } from '../../../../common/validation/decorators.js';
import { imageUrls, photoReplaces, priceCents, stock } from './merch-rules.js';

/** Changes to a hand-entered product: any subset. Fields that aren't sent are left alone. */
export class UpdateManualProductDto {
  @Provided()
  @Text('name', 200)
  name?: string;

  @Provided()
  @OptionalText(120)
  category?: string | null;

  @Provided()
  @OptionalText(2000)
  description?: string | null;

  /** Price in cents, above 0. */
  @Provided()
  @Rule(priceCents)
  priceCents?: number;

  /** Units in stock; null or blank means not tracked (unlimited). */
  @Provided()
  @Rule(stock)
  stockCount?: number | null;

  /**
   * The count the change was made from (null: not tracked). When it is no longer the count, nothing is saved (409 STOCK_CHANGED, with the
   * count now), so a sale made meanwhile is never undone. Left out by an older website: `stockCount` is then saved as it is.
   */
  @Provided()
  @Rule(stock)
  expectedStock?: number | null;

  /** Replaces all photos (up to 8 URLs). */
  @Provided()
  @Rule(imageUrls)
  imageUrls?: string[];

  /** Sent with `imageUrls`: which photo each edited one replaces, so it keeps that photo's alt text. */
  @Provided()
  @Rule(photoReplaces)
  photoReplaces?: Record<string, string>;
}
