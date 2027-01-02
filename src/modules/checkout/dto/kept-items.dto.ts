import { Rule } from '../../../common/validation/decorators.js';
import { itemHoldTokens } from '../../orders/item-holds.js';

/** What `POST /cart/kept` takes: the tokens from the links of items kept for this shopper. */
export class KeptItemsDto {
  /** At most 10; anything that is not a token is ignored. */
  @Rule(itemHoldTokens)
  tokens: string[] = [];
}
