import { AppError } from '../../../common/errors.js';
import { EmailAddress, Rule, Text } from '../../../common/validation/decorators.js';
import { ARRIVAL_KINDS, type ArrivalKind } from '../arrival-follow.service.js';

/** Following a series, maker or character for new arrivals (the product page's follow box). */
export class ArrivalFollowDto {
  @EmailAddress()
  email!: string;

  /** "series", "maker" or "character". */
  @Rule((v) => {
    if (!(ARRIVAL_KINDS as readonly unknown[]).includes(v))
      throw new AppError(`kind must be one of: ${ARRIVAL_KINDS.join(', ')}.`);
    return v;
  })
  kind!: ArrivalKind;

  /** The name of the series, maker or character, as a product in the shop has it (upper or lower case alike). */
  @Text('name', 120)
  name!: string;
}
