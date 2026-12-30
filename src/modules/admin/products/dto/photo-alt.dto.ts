import { AppError } from '../../../../common/errors.js';
import { Rule } from '../../../../common/validation/decorators.js';
import { cleanAltText } from '../../imports/draft.js';
import { photoAddress } from './photo-frame.dto.js';

/** What one product photo shows, in words. */
export class PhotoAltDto {
  @Rule(photoAddress)
  url!: string;

  /** One line of plain text, cleaned the way a draft's is; blank or null: none. */
  @Rule((value) => {
    if (value !== null && typeof value !== 'string')
      throw new AppError('Send the alt text as text, or null for none.');
    return cleanAltText(value);
  })
  altText!: string | null;
}
