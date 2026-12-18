import { AppError } from '../../../common/errors.js';
import { EmailAddress, Rule } from '../../../common/validation/decorators.js';
import { SOURCES, type Source } from '../consent.js';

/** Asking to join the shop's email list (the website's footer form). */
export class JoinMailingListDto {
  @EmailAddress()
  email!: string;

  /** Optional, for "Hi Hana" in the emails: up to 60 characters. */
  @Rule((v) => {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v !== 'string' || v.trim().length > 60)
      throw new AppError('First name: up to 60 characters.');
    return v.trim() || null;
  })
  firstName!: string | null;

  /** Where the form was shown: footer, home, product, sold-out, account or convention. */
  @Rule((v) => {
    if (typeof v !== 'string' || !(SOURCES as readonly string[]).includes(v))
      throw new AppError(`source must be one of: ${SOURCES.join(', ')}.`);
    return v;
  })
  source!: Source;

  /** The version of the wording the form showed next to its button (from `GET /mailing-list`). */
  @Rule((v) => {
    if (typeof v !== 'string' || !v || v.length > 40)
      throw new AppError('consentVersion is required.');
    return v;
  })
  consentVersion!: string;
}

/** The confirmation link's secret, from the email. */
export class ConfirmMailingListDto {
  @Rule((v) => {
    if (typeof v !== 'string' || !v || v.length > 100) throw new AppError('token is required.');
    return v;
  })
  token!: string;
}
