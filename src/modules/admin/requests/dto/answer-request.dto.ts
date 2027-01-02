import { AppError } from '../../../../common/errors.js';
import { Flag, OptionalText, Rule } from '../../../../common/validation/decorators.js';
import { positiveInteger } from '../../../../common/validation/rules.js';
import { MAX_HOLD_DAYS } from '../../../orders/item-holds.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const blank = (v: unknown) => v === undefined || v === null || v === '';

/** The shop's answer to everyone waiting for one item. */
export class AnswerRequestDto {
  /** `true`: we have one (or can get one); `false`: it cannot be found. */
  @Flag('found')
  found!: boolean;

  /** A line for the shopper: the price and when, or why not. */
  @OptionalText(600)
  message: string | null = null;

  /** The listing to buy, when it is not the sold one itself (a new listing of the same item). */
  @OptionalText(120)
  buyProductId: string | null = null;

  /** ITEM_HOLDS on: the waiting request whose shopper one unit is kept for; null (the default) keeps it for nobody. */
  @Rule((v) => {
    if (blank(v)) return null;
    if (typeof v === 'string' && UUID.test(v)) return v.toLowerCase();
    throw new AppError('Choose who to keep the item for.');
  })
  holdRequestId: string | null = null;

  /** For how many days (1 to 7); needed with `holdRequestId`. */
  @Rule((v) => (blank(v) ? null : positiveInteger(v, 'The number of days', MAX_HOLD_DAYS)))
  holdDays: number | null = null;
}
