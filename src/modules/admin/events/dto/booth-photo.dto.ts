import { AppError } from '../../../../common/errors.js';
import { Flag, OptionalText, Provided, Rule } from '../../../../common/validation/decorators.js';
import { boolValue } from '../../../../common/validation/rules.js';
import { isOurStorageUrl } from '../../../../integrations/storage/storage.service.js';

/** The address of a photo the shop's own upload produced (the same addresses a product photo can have). */
const uploadedPhoto = (value: unknown) => {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!url || url.length > 1000 || !isOurStorageUrl(url))
    throw new AppError('imageUrl must be a photo uploaded to the shop.');
  return url;
};

const sortOrderValue = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isInteger(value) || Math.abs(value) > 1_000_000)
    throw new AppError('sortOrder must be a whole number.');
  return value;
};

/** A new booth photo. */
export class CreateBoothPhotoDto {
  @Rule(uploadedPhoto)
  imageUrl!: string;

  @OptionalText(120)
  caption: string | null = null;

  /** The convention the photo was taken at. */
  @OptionalText(80)
  eventName: string | null = null;

  @Rule((v) => (v === undefined ? true : boolValue(v, 'isVisible')))
  isVisible = true;
}

/** Changes to a booth photo: any subset; fields that aren't sent are left alone. */
export class UpdateBoothPhotoDto {
  @Provided()
  @OptionalText(120)
  caption?: string | null;

  @Provided()
  @OptionalText(80)
  eventName?: string | null;

  @Provided()
  @Flag('isVisible')
  isVisible?: boolean;

  /** A whole number, within the range the database holds. */
  @Provided()
  @Rule(sortOrderValue)
  sortOrder?: number;
}
