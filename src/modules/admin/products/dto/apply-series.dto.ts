import { AppError } from '../../../../common/errors.js';
import { Rule } from '../../../../common/validation/decorators.js';

/** One product and the series from the shop's list to give it. */
export interface SeriesChoice {
  id: string;
  series: string;
}

/** Suggested series accepted on Admin > Catalog health. */
export class ApplySeriesDto {
  /**
   * The ticked products (1 to 500), each with the series name shown in the confirmation. Only a product that still has no series
   * changes, and only to a series already in the list, so sending the same list again changes nothing more.
   */
  @Rule((value) => {
    if (!Array.isArray(value) || !value.length || value.length > 500)
      throw new AppError('Tick between 1 and 500 products.');
    const seen = new Set<string>();
    return value.map((v: unknown) => {
      const { id, series } = (v ?? {}) as Record<string, unknown>;
      if (typeof id !== 'string' || !id || id.length > 64 || seen.has(id))
        throw new AppError('Each product can be listed once.');
      if (typeof series !== 'string' || !series.trim() || series.trim().length > 120)
        throw new AppError('Each product needs a series name (120 characters at most).');
      seen.add(id);
      return { id, series: series.trim() };
    });
  })
  items!: SeriesChoice[];
}
