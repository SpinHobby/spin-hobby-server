import { AppError } from '../../../common/errors.js';
import { EmailAddress, Rule, withCode } from '../../../common/validation/decorators.js';
import { SOURCES, type Source } from '../consent.js';

/** Asking to join the shop's email list (the website's footer form). */
export class JoinMailingListDto {
  /** Refused with the code EMAIL_INVALID, which the website's form shows at its email box. */
  @EmailAddress(withCode('EMAIL_INVALID'))
  email!: string;

  /** Optional, for "Thanks, Hana!" in the welcome email after confirming (never in the confirmation email): up to 60 characters. */
  @Rule((v) => {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v !== 'string') throw new AppError('First name must be text.');
    if (v.trim().length > 60) throw new AppError('First name: up to 60 characters.');
    return v.trim() || null;
  })
  firstName!: string | null;

  /** The form's hidden field ("website"), left empty by people and filled in by bots: anything in it and nothing is sent. */
  @Rule((v) => v !== undefined && v !== null && v !== '')
  website!: boolean;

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
