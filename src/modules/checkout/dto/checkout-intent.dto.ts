import { Expose, Transform } from 'class-transformer';
import { EmailAddress, Rule } from '../../../common/validation/decorators.js';
import type { QuoteInput } from '../../orders/quote.service.js';
import { checkoutAddress } from './checkout-address.js';
import { cartRequest } from './quote-request.dto.js';

/** What `POST /checkout/intent` takes: the cart, who is buying, and where it goes and is billed. */
export class CheckoutIntentDto {
  /**
   * The cart, in the same shape as `POST /cart/quote`. Also accepted under the older field name `quoteInput`
   * (it wins if both are sent). The two transforms run top to bottom: the alias is copied into place first,
   * then the rule checks and cleans it. `@Expose` makes this run even when only the old name was sent.
   */
  @Expose()
  @Transform(({ obj, value }) => obj.quoteInput ?? value)
  @Rule(cartRequest)
  quote!: QuoteInput;

  @EmailAddress()
  email!: string;

  /**
   * Billing address: `{ firstName, lastName, address1, address2?, city, province, postalCode, country, phone? }`. Name, street,
   * city, province and postal code are required; a Canadian postal code must belong to the province, a US ZIP is 12345 or
   * 12345-6789 with a real state.
   */
  @Rule(checkoutAddress('billing'))
  billing!: Record<string, unknown>;

  /** Shipping address, same shape and checks as billing. Its country and province decide the order's tax and shipping zone. */
  @Rule(checkoutAddress('shipping'))
  shipping!: Record<string, unknown>;
}
