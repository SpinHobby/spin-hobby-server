import { AppError } from '../../../../common/errors.js';
import { positiveInteger } from '../../../../common/validation/rules.js';
import { Provided, Rule } from '../../../../common/validation/decorators.js';

const requestKey = (value: unknown) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value))
    throw new AppError('requestKey must be 8 to 64 letters, digits, - or _.');
  return value;
};

export class AddStockDto {
  /** How many units to add (1 to 10,000). */
  @Rule((v) => positiveInteger(v, 'quantity', 10_000))
  quantity!: number;

  /**
   * The admin's own key for this one addition. For a product kept in Square, sending the same one again (after an error) adds the units
   * once. A hand-entered product does not use it: every request adds its units.
   */
  @Provided()
  @Rule(requestKey)
  requestKey?: string;
}
