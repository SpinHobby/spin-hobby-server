import { PositiveInt, Text } from '../../../../common/validation/decorators.js';

/** Buying a label: which shipment, at which of its prices (all three from `POST /admin/orders/:id/shipping-label/rates`). */
export class BuyLabelDto {
  /** The shipment the prices are for. */
  @Text('shipmentId', 100)
  shipmentId!: string;

  /** The price chosen. */
  @Text('rateId', 100)
  rateId!: string;

  /** The price the owner was shown and confirmed, in cents. Anything but the kept price is refused, so no other sum is ever spent. */
  @PositiveInt('cents', 1_000_000)
  cents!: number;
}
