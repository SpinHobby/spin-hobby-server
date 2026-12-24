import { AppError } from '../../../common/errors.js';
import { Rule } from '../../../common/validation/decorators.js';

/** At most this many products in one email. */
export const MAX_PRODUCTS = 12;

/** Trimmed text with its own message when it is too long (`stringValue` would call a long text missing). */
const upTo = (field: string, max: number) => (v: unknown) => {
  if (typeof v !== 'string' || !v.trim()) throw new AppError(`${field} is required.`);
  if (v.trim().length > max) throw new AppError(`${field}: up to ${max} characters.`);
  return v.trim();
};

/** An email to the list, as the owner writes it (POST for a new one, PUT to replace a draft's). */
export class SaveBroadcastDto {
  /** The subject line, on one line: up to 150 characters. */
  @Rule((v) => upTo('Subject', 150)(typeof v === 'string' ? v.replace(/\s+/g, ' ') : v))
  subject!: string;

  /** Plain text: a blank line starts a new paragraph. Shown as typed (any HTML in it is escaped). */
  @Rule((v) => upTo('Message', 5000)(typeof v === 'string' ? v.replace(/\r\n?/g, '\n') : v))
  body!: string;

  /** Products shown under the text, in this order: item ids, at most 12. */
  @Rule((v) => {
    if (v === undefined || v === null) return [];
    if (
      !Array.isArray(v) ||
      v.some((id) => typeof id !== 'string' || !id.trim() || id.length > 120)
    )
      throw new AppError('productIds must be a list of item ids.');
    const ids = [...new Set(v.map((id: string) => id.trim()))];
    if (ids.length > MAX_PRODUCTS) throw new AppError(`Pick at most ${MAX_PRODUCTS} products.`);
    return ids;
  })
  productIds: string[] = [];
}

/** The owner's yes to sending. */
export class SendBroadcastDto {
  /** How many people the confirmation said it would go to. Refused when that is no longer the number. */
  @Rule((v) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0)
      throw new AppError('recipients must be the number of people shown in the confirmation.');
    return v;
  })
  recipients!: number;
}
