import { Expose, Transform } from 'class-transformer';
import { registerDecorator } from 'class-validator';
import { EmailAddress, Rule } from '../../../common/validation/decorators.js';
import { giftMessage } from '../../orders/delivery.js';
import type { QuoteInput } from '../../orders/quote.service.js';
import { parseSource, type VisitSource } from '../../analytics/source.js';
import { addressFields, checkoutAddress } from './checkout-address.js';
import { cartRequest } from './quote-request.dto.js';
import { itemHoldTokens } from '../../orders/item-holds.js';
import { holdToken } from '../../orders/own-hold.js';

/** Whether the request's cart (sent as `quote`, or under the older name `quoteInput`) asks for local pickup. */
const pickupCart = (body: unknown) => {
  const b = (body ?? {}) as { quote?: { delivery?: unknown }; quoteInput?: { delivery?: unknown } };
  return (b.quoteInput ?? b.quote)?.delivery === 'pickup';
};

/**
 * A shipped order's billing and shipping addresses get the full check (`checkoutAddress`). A pickup order keeps no street: its
 * shipping is only the collector's name and phone (OrdersService checks those), and a billing address is checked in full only when
 * the buyer typed a street (with none, the collector stands for it). Either way only the fields an address has are passed on.
 */
function checkoutAddressFor(which: 'shipping' | 'billing') {
  const full = checkoutAddress(which);
  const fields = addressFields(which);
  return (value: unknown, body: unknown): Record<string, unknown> => {
    if (!pickupCart(body)) return full(value);
    const kept = fields(value);
    return which === 'billing' && kept.address1 ? full(value) : kept;
  };
}

/** Like `@Rule`, but the address rule also sees the rest of the request (whether the cart is for pickup). */
function AddressRule(which: 'shipping' | 'billing'): PropertyDecorator {
  const rule = checkoutAddressFor(which);
  return (target, propertyKey) => {
    Transform(({ value, obj }) => {
      try {
        return rule(value, obj);
      } catch {
        return value;
      }
    })(target, propertyKey);
    registerDecorator({
      name: 'checkoutAddress',
      target: target.constructor,
      propertyName: propertyKey as string,
      validator: {
        validate: (value: unknown, args) => {
          try {
            rule(value, args?.object);
            return true;
          } catch {
            return false;
          }
        },
        defaultMessage: (args) => {
          try {
            rule(args?.value, args?.object);
          } catch (error) {
            if (error instanceof Error) return error.message;
          }
          return 'Invalid value.';
        },
      },
    });
  };
}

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
  @AddressRule('billing')
  billing!: Record<string, unknown>;

  /**
   * Shipping address, same shape and checks as billing. Its country and province decide the order's tax and shipping zone. For a
   * pickup cart (`quote.delivery: 'pickup'`) only the name and phone of whoever collects it are kept (`{ firstName, lastName, phone }`),
   * and they are required.
   */
  @AddressRule('shipping')
  shipping!: Record<string, unknown>;

  /** An optional gift note (plain text, up to 200 characters), seen only by the shop's staff and the buyer. */
  @Rule(giftMessage)
  giftMessage: string | null = null;

  /** "This is a gift": nothing priced goes in the box (the packing slip says so). */
  @Rule((v) => v === true)
  giftHidePrices = false;

  /**
   * Where the visit came from, `{ source, medium, campaign, landing }`, kept with the order for the owner's source report.
   * Optional: older websites and browsers that ask not to be tracked send none. Unknown sources become `other`, and an unsafe
   * campaign or medium is dropped rather than refusing the checkout.
   */
  @Rule((v) => parseSource(v))
  source: VisitSource | null = null;

  /**
   * The `holdToken` this tab's earlier `POST /checkout/intent` returned (optional). That checkout, if still unpaid and no charge was
   * asked for, is cancelled (`superseded`) so it doesn't block this one. Anything else is ignored. The answer carries the token
   * that proves the new checkout: the same one when the server handed it out before, so a tab that missed an answer keeps its proof;
   * a new one when none was sent or the server does not know it.
   */
  @Rule(holdToken)
  holdToken: string | null = null;

  /** The tokens from the links of items kept for this shopper, as in `POST /cart/quote` (optional). */
  @Rule(itemHoldTokens)
  itemHolds: string[] = [];
}
