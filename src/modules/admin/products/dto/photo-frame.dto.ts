import { AppError } from '../../../../common/errors.js';
import { Rule } from '../../../../common/validation/decorators.js';

/** A number (or numeric text) from `min` to `max`, kept to two decimals. */
export function numberBetween(value: unknown, field: string, min: number, max: number): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)
    throw new AppError(`"${field}" must be a number from ${min} to ${max}.`);
  return Math.round(n * 100) / 100;
}

/** A photo's web address, as the shop stores it. */
export function photoAddress(value: unknown): string {
  if (typeof value !== 'string' || !/^https?:\/\//.test(value) || value.length > 1000)
    throw new AppError("Send the photo's address.");
  return value;
}

const between = (field: string, min: number, max: number) =>
  Rule((value) => numberBetween(value, field, min, max));

/** Where one product photo sits in its square: the point kept in view (x, y in %) and the zoom (1 = none). */
export class PhotoFrameDto {
  @Rule(photoAddress)
  url!: string;

  @between('x', 0, 100)
  x!: number;

  @between('y', 0, 100)
  y!: number;

  @between('zoom', 1, 4)
  zoom!: number;
}
