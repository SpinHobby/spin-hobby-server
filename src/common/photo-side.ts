/**
 * The sizes a shop can keep its product photos at (Admin > Settings), by the longest side in pixels: Standard, High and Maximum. A photo is
 * never enlarged to reach one.
 */
export const PHOTO_SIDES = [2048, 3072, 4096] as const;
export type PhotoSide = (typeof PHOTO_SIDES)[number];

/** High: sharp on a 2x screen at the product page's largest zoom, and a JPEG of it is a few MB. */
export const DEFAULT_PHOTO_SIDE: PhotoSide = 3072;

export const isPhotoSide = (value: unknown): value is PhotoSide =>
  PHOTO_SIDES.some((side) => side === value);
