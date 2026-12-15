import { IsOptional } from 'class-validator';
import { AppError } from '../../../../common/errors.js';
import { Rule, Text } from '../../../../common/validation/decorators.js';
import { optionalString } from '../../../../common/validation/rules.js';
import { COLUMN_KEYS, type ColumnKey } from '../catalogue-xlsx.js';
import { parseUpc } from '../upc.js';

/** The most variations one list, SKU request or export takes. */
export const MAX_VARIATIONS = 1000;

/** 1 to 1,000 variation ids, duplicates dropped, order kept. */
function variationIds(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > MAX_VARIATIONS ||
    value.some((id) => typeof id !== 'string' || !id || id.length > 200)
  )
    throw new AppError(`Select between 1 and ${MAX_VARIATIONS} products.`);
  return [...new Set(value as string[])];
}

/** The partner's share of the selling price, in percent: above 0, at most 100, at most two decimals. */
function sharePercent(value: unknown): number {
  const n = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(n) || n <= 0 || n > 100 || Math.abs(Math.round(n * 100) - n * 100) > 1e-6)
    throw new AppError('The vendor share must be a percentage above 0 and at most 100.');
  return Math.round(n * 100) / 100;
}

/** The spreadsheet's columns: at least one known key, duplicates dropped; left out, every column. */
function catalogueColumns(value: unknown): ColumnKey[] {
  if (value === undefined || value === null) return [...COLUMN_KEYS];
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((k) => typeof k !== 'string' || !(COLUMN_KEYS as readonly string[]).includes(k))
  )
    throw new AppError(`Pick at least one column: ${COLUMN_KEYS.join(', ')}.`);
  return [...new Set(value as ColumnKey[])];
}

/** `GET /admin/product-lists/items`. Values are checked by ProductListsService (400 for a bad category). */
export class ProductListItemsQuery {
  /** Search text. Every word must match the name, variation name, series, SKU or UPC / JAN. */
  @IsOptional()
  q?: string | null;

  /** A shop category id: the products in it and in every category under it. */
  @IsOptional()
  categoryId?: string | null;

  /** `false` to include products with no stock; by default only products in stock (or not counted) are listed. */
  @IsOptional()
  inStock?: string | null;

  /** `has`: only rows with a UPC / JAN; `missing`: only rows without one; empty: both. */
  @IsOptional()
  upc?: string | null;
}

export class VariationIdsDto {
  /** Variation ids (1 to 1,000). */
  @Rule(variationIds)
  variationIds!: string[];
}

export class SkuAssignmentDto {
  variationId!: string;
  sku!: string;
}

export class ApplySkusDto {
  /** The SKUs the preview gave out, one per variation (1 to 1,000). */
  @Rule((value) => {
    if (
      !Array.isArray(value) ||
      !value.length ||
      value.length > MAX_VARIATIONS ||
      value.some(
        (a) =>
          !a ||
          typeof a !== 'object' ||
          typeof a.variationId !== 'string' ||
          !a.variationId ||
          a.variationId.length > 200 ||
          typeof a.sku !== 'string',
      )
    )
      throw new AppError(`Send between 1 and ${MAX_VARIATIONS} SKUs to save.`);
    const list = (value as SkuAssignmentDto[]).map((a) => ({
      variationId: a.variationId,
      sku: a.sku.trim(),
    }));
    if (new Set(list.map((a) => a.variationId)).size !== list.length)
      throw new AppError('Each product can be given one SKU.');
    if (new Set(list.map((a) => a.sku)).size !== list.length)
      throw new AppError('The same SKU was given to two products.');
    return list;
  })
  assignments!: SkuAssignmentDto[];
}

export class SetUpcDto {
  @Text('variationId', 200)
  variationId!: string;

  /** 8, 12 or 13 digits (spaces and dashes are dropped); empty clears the barcode. */
  @Rule((value) => {
    if (typeof value !== 'string' || value.length > 40)
      throw new AppError('A UPC / JAN has 8, 12 or 13 digits.');
    const parsed = parseUpc(value);
    if (parsed.error) throw new AppError(parsed.error);
    return value;
  })
  upc!: string;
}

export class ExportDto {
  /** The variations to list, in this order. */
  @Rule(variationIds)
  variationIds!: string[];

  /** Who the catalogue is for ("Oomomo Calgary"): in its title and file name. */
  @Text('partner', 80)
  partner!: string;

  /** The partner's cost as a share of the selling price, in percent (e.g. 65). */
  @Rule(sharePercent)
  sharePercent!: number;

  /** The columns to include (keys of COLUMNS, e.g. ["name", "upc", "srp"]); left out, all of them. */
  @Rule(catalogueColumns)
  columns: ColumnKey[] = [...COLUMN_KEYS];
}

export class SaveListDto {
  /** The list's name, e.g. "Oomomo – Dec 2026". */
  @Text('name', 80)
  name!: string;

  /** Who the list is for; may be left empty. */
  @Rule((value) => optionalString(value, 80) ?? '')
  partner = '';

  @Rule(sharePercent)
  sharePercent = 65;

  /** The variations on the list, in order. */
  @Rule(variationIds)
  variationIds!: string[];
}
