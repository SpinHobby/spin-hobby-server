import { AppError } from '../../../../common/errors.js';
import { OptionalText, Rule, Text } from '../../../../common/validation/decorators.js';
import type { PhotoFrame } from '../photo-frames.service.js';
import { numberBetween, photoAddress } from './photo-frame.dto.js';

/** Where the face is, or null for "no face". A point left out is refused: a look that failed must not count as "no face". */
export function facePoint(value: unknown): PhotoFrame | null {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value))
    throw new AppError('"point" must be { x, y, zoom }, or null when there is no face.');
  const { x, y, zoom } = value as Record<string, unknown>;
  return {
    x: numberBetween(x, 'x', 0, 100),
    y: numberBetween(y, 'y', 0, 100),
    zoom: numberBetween(zoom, 'zoom', 1, 4),
  };
}

/** The photo computer asking for photos to look at. */
export class ClaimFacePointsDto {
  /** The last product of the list before, to get the next ones: a photo it could not look at then does not hold up the rest. */
  @OptionalText(200)
  after: string | null = null;
}

/** What the photo computer saw in one photo. */
export class FacePointReportDto {
  @Text('productId', 200)
  productId!: string;

  /** The photo's address, as it was claimed. */
  @Rule(photoAddress)
  imageUrl!: string;

  /** The face's point (x, y: 0-100 % across and down) and zoom (1-4), or null when there is no face. */
  @Rule(facePoint)
  point!: PhotoFrame | null;
}
