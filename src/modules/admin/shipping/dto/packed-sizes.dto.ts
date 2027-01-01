import { AppError } from '../../../../common/errors.js';
import { Rule } from '../../../../common/validation/decorators.js';
import { parcelField } from '../../../shipping/parcel-fields.js';

const MAX_PRODUCTS = 200;
type Part = 'weightG' | 'lengthCm' | 'widthCm' | 'heightCm';

/** One product's own packed size (grams, cm). A null part comes from its category, else the shop's default. */
export type PackedSizeItem = { id: string } & Record<Part, number | null>;

/** Packed sizes for many products at once: every product sent is saved, or none is. */
export class SavePackedSizesDto {
  /** 1 to 200 products, each once, with all four parts: a part left out is refused, since saving it blank would clear it. */
  @Rule((value) => {
    if (!Array.isArray(value) || !value.length) throw new AppError('Choose at least one product.');
    if (value.length > MAX_PRODUCTS)
      throw new AppError(`Save at most ${MAX_PRODUCTS} products at a time.`);
    const items = value.map((sent: Record<string, unknown> | null): PackedSizeItem => {
      const id = sent?.id;
      if (!sent || typeof id !== 'string' || !id || id.length > 64)
        throw new AppError('Invalid product.');
      const part = (field: Part) => {
        if (sent[field] === undefined) throw new AppError(`${field} is required (null clears it).`);
        return parcelField(field)(sent[field]);
      };
      return {
        id,
        weightG: part('weightG'),
        lengthCm: part('lengthCm'),
        widthCm: part('widthCm'),
        heightCm: part('heightCm'),
      };
    });
    if (new Set(items.map((i) => i.id)).size !== items.length)
      throw new AppError('A product is in the list twice.');
    return items;
  })
  items!: PackedSizeItem[];
}
