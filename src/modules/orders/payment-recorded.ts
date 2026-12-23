/**
 * When the shop learned an order (`o`) was paid: its paid_at, except for a payment recorded after the fact, whose paid_at is when the
 * provider took the money (OrdersService.markPaid).
 */
export const PAYMENT_RECORDED_AT = `coalesce((o.provider_metadata ->> 'payment_recorded_at')::timestamptz, o.paid_at)`;
