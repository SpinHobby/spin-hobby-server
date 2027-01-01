import { ValidateIf } from 'class-validator';
import { AppError } from '../../../../common/errors.js';
import { type MomentEdge, shopMomentIso } from '../../../../common/shop-moment.js';
import { Flag, Provided, Rule } from '../../../../common/validation/decorators.js';
import { optionalString, stringValue } from '../../../../common/validation/rules.js';
import type { DiscountKind } from '../../../discounts/discount-math.js';

const date =
  (field: string, edge: MomentEdge = 'start') =>
  (v: unknown) => {
    if (v == null || v === '') return null;
    return shopMomentIso(v, `${field} must be a date.`, edge); // without a zone: shop time (common/shop-moment.ts)
  };
const wholeOrNull = (field: string, max: number) => (v: unknown) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new AppError(`${field} must be a whole number from 1 to ${max}.`);
  return n;
};

export class CreateDiscountDto {
  /** What shoppers type, e.g. SPRING10 (3 to 32 letters, numbers, - or _; stored upper-case). */
  @Rule((v) => stringValue(v, 'code', 40))
  code!: string;

  /**
   * `percent` (value is 1 to 100) or `amount` (value is cents) off the goods, or `shipping` (no value): the order's cheapest shipping
   * option is free and dearer ones cost only the difference, as when the goods reach the free-shipping amount. Not for pickup orders.
   */
  @Rule((v) => {
    if (v === 'percent' || v === 'amount' || v === 'shipping') return v;
    throw new AppError('kind must be percent, amount or shipping.');
  })
  kind!: DiscountKind;

  /** What the code takes off: a percentage or cents, as `kind` says. Leave it out for `shipping` (anything sent is ignored). */
  @ValidateIf((dto: CreateDiscountDto) => dto.kind !== 'shipping')
  @Rule((v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 10_000_000)
      throw new AppError('value must be a whole number above 0.');
    return n;
  })
  value?: number;

  /** The goods must come to at least this (a whole number of cents, 0 or left out: no minimum) for the code to work. */
  @Rule((v) => {
    if (v == null || v === '') return 0;
    const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
    if (!Number.isInteger(n) || n < 0 || n > 10_000_000)
      throw new AppError('minSubtotalCents must be a whole number of 0 or more.');
    return n;
  })
  minSubtotalCents = 0;

  @Rule(date('startsAt'))
  startsAt: string | null = null;

  @Rule(date('endsAt', 'end'))
  endsAt: string | null = null;

  /** How many paid orders may use it (empty: no limit). */
  @Rule(wholeOrNull('maxUses', 1_000_000))
  maxUses: number | null = null;

  /** Each customer (same email or same account) may use it on one paid order only. */
  @Flag('oncePerCustomer')
  oncePerCustomer = false;

  /** For staff only: where the code was given out. */
  @Rule((v) => optionalString(v, 200))
  note: string | null = null;
}

export class UpdateDiscountDto {
  @Provided()
  @Rule((v) => {
    if (typeof v !== 'boolean') throw new AppError('active must be true or false.');
    return v;
  })
  active?: boolean;

  @Provided()
  @Rule(date('endsAt', 'end'))
  endsAt?: string | null;

  @Provided()
  @Rule(wholeOrNull('maxUses', 1_000_000))
  maxUses?: number | null;

  @Provided()
  @Flag('oncePerCustomer')
  oncePerCustomer?: boolean;

  @Provided()
  @Rule((v) => optionalString(v, 200))
  note?: string | null;
}
