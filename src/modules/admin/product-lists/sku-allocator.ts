import { AppError } from '../../../common/errors.js';

// The shop's own item ids for partner catalogues: plain 5-digit numbers (10000 to 99999), saved as the variation's SKU so
// Square's POS finds the item by it too. A SKU is given out once: never one that any variation, eBay listing or Square
// item already has (compared trimmed and without regard to case).

export interface SkuRange {
  min: number;
  max: number;
}

export const SKU_RANGE: SkuRange = { min: 10000, max: 99999 };

/** Not enough unused numbers left in the range. */
export class NoFreeSkusError extends AppError {
  constructor(range: SkuRange) {
    super(`No free ${String(range.max).length}-digit SKUs left (${range.min}–${range.max}).`, 409);
  }
}

/** The same SKU written differently ("sh-1 " and "SH-1") counts as one. */
export const skuKey = (sku: string) => sku.trim().toUpperCase();

/** `count` unused SKUs from the range, lowest first. Anything in `taken` (numeric or not) is never given out. */
export function allocateSkus(taken: Iterable<string>, count: number, range = SKU_RANGE): string[] {
  const used = new Set<string>();
  for (const sku of taken) used.add(skuKey(sku));
  const out: string[] = [];
  for (let n = range.min; n <= range.max && out.length < count; n++)
    if (!used.has(String(n))) out.push(String(n));
  if (out.length < count) throw new NoFreeSkusError(range);
  return out;
}

/** A SKU this feature gives out: exactly five digits within the range. */
export const isShopNumberSku = (sku: string, range = SKU_RANGE) =>
  /^\d+$/.test(sku) &&
  String(Number(sku)) === sku &&
  Number(sku) >= range.min &&
  Number(sku) <= range.max;
