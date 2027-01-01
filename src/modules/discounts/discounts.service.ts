import { Injectable } from '@nestjs/common';
import { AppError, notFound } from '../../common/errors.js';
import { Db, type Queryable } from '../../database/db.service.js';
import {
  normalizeCode,
  SHIPPING_CODE_VALUE,
  type DiscountKind,
  type DiscountRule,
} from './discount-math.js';
import { UnknownCodes } from './unknown-codes.js';

export interface DiscountCodeRow extends DiscountRule {
  id: string;
  note: string | null;
  created_at: string;
}

export interface DiscountCodeInput {
  code: string;
  kind: DiscountKind;
  /** Not needed for a `shipping` code: SHIPPING_CODE_VALUE is stored whatever is sent. */
  value?: number;
  minSubtotalCents?: number;
  startsAt?: string | null;
  endsAt?: string | null;
  maxUses?: number | null;
  oncePerCustomer?: boolean;
  note?: string | null;
}

/** Who is buying, as far as checkout knows: the email typed (lower-case) and the signed-in account. */
export interface CodeBuyer {
  email: string | null;
  userId: string | null;
}

/**
 * Whether this buyer has used code $1: an order for the same email ($2, lower-case as orders keep it) or the same account ($3).
 *
 * A use is a paid order, also when it was refunded later, as in the code's own count (`uses`, code-uses-check.service.ts): the shop
 * decides whether a refunded customer gets another code. Unpaid and cancelled orders are none.
 *
 * With $4, the order about to be charged, another order whose charge has claimed the code (`code_claimed`, OrdersService.beginCapture)
 * counts too: its money may be moving, and both could end up paid.
 */
const USED_BY_BUYER = `select 1 from public.orders o
    where o.discount_code = $1
      and (o.billing_email = $2::text or o.user_id = $3::uuid)
      and ((o.paid_at is not null and o.status <> 'cancelled')
           or ($4::bigint is not null and o.id <> $4::bigint and o.status = 'pending'
               and coalesce((o.provider_metadata ->> 'code_claimed')::boolean, false)))
    limit 1`;

/** Discount codes: looked up at checkout, counted when paid, managed by the owner (Admin > Discount codes). */
@Injectable()
export class DiscountsService {
  /** Codes that do not exist, per address (findTyped). */
  readonly unknownCodes = new UnknownCodes();

  constructor(private readonly db: Db) {}

  /** The code as typed (any capitals or spaces), or null. */
  find(raw: string, tx?: Queryable) {
    return this.db.one<DiscountCodeRow>(
      'select * from public.discount_codes where code = $1',
      [normalizeCode(raw)],
      tx,
    );
  }

  /**
   * `find` for a code a shopper typed, sent from this address. An address that sent many codes that do not exist gets null for the next
   * ones without a look-up (unknown-codes.ts).
   */
  findTyped(raw: string, address: string | null | undefined, tx?: Queryable) {
    if (!address) return this.find(raw, tx);
    return this.unknownCodes.find(address, normalizeCode(raw), () => this.find(raw, tx));
  }

  /** Whether this buyer has used the code (USED_BY_BUYER); with `chargingOrderId`, or is paying for another order with it now. */
  async usedBy(code: string, buyer: CodeBuyer, tx?: Queryable, chargingOrderId?: number) {
    const used = await this.db.one(
      USED_BY_BUYER,
      [code, buyer.email, buyer.userId, chargingOrderId ?? null],
      tx,
    );
    return !!used;
  }

  /** One more paid order used this code. */
  async countUse(code: string, tx?: Queryable) {
    await this.db.exec(
      'update public.discount_codes set uses = uses + 1 where code = $1',
      [code],
      tx,
    );
  }

  list() {
    return this.db.many<DiscountCodeRow>(
      'select * from public.discount_codes order by active desc, created_at desc limit 500',
    );
  }

  async create(adminId: string, input: DiscountCodeInput, tx?: Queryable) {
    const code = normalizeCode(input.code);
    if (!/^[A-Z0-9_-]{3,32}$/.test(code))
      throw new AppError('A code is 3 to 32 letters, numbers, - or _.');
    const value = input.kind === 'shipping' ? SHIPPING_CODE_VALUE : input.value;
    if (!value) throw new AppError('value must be a whole number above 0.');
    if (input.kind === 'percent' && value > 100) throw new AppError('A percentage is at most 100.');
    if (input.startsAt && input.endsAt && Date.parse(input.endsAt) <= Date.parse(input.startsAt))
      throw new AppError('The end date must be after the start date.');
    if (await this.find(code, tx)) throw new AppError(`There's already a code ${code}.`);
    return this.db.one<DiscountCodeRow>(
      `insert into public.discount_codes (code, kind, value, min_subtotal_cents, starts_at, ends_at, max_uses, once_per_customer, note, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`,
      [
        code,
        input.kind,
        value,
        input.minSubtotalCents ?? 0,
        input.startsAt ?? null,
        input.endsAt ?? null,
        input.maxUses ?? null,
        input.oncePerCustomer ?? false,
        input.note ?? null,
        adminId,
      ],
      tx,
    );
  }

  /**
   * Switches a code on or off, or changes its end date, cap, once-per-customer setting or note. The code, kind and value stay as they
   * were sold.
   */
  async update(
    id: string,
    changes: {
      active?: boolean;
      endsAt?: string | null;
      maxUses?: number | null;
      oncePerCustomer?: boolean;
      note?: string | null;
    },
  ) {
    const row = await this.db.one<DiscountCodeRow>(
      `update public.discount_codes set
          active = coalesce($2, active),
          ends_at = case when $3 then $4::timestamptz else ends_at end,
          max_uses = case when $5 then $6::int else max_uses end,
          once_per_customer = coalesce($7, once_per_customer),
          note = case when $8 then $9 else note end
        where id = $1 returning *`,
      [
        id,
        changes.active ?? null,
        'endsAt' in changes,
        changes.endsAt ?? null,
        'maxUses' in changes,
        changes.maxUses ?? null,
        changes.oncePerCustomer ?? null,
        'note' in changes,
        changes.note ?? null,
      ],
    );
    if (!row) throw notFound('Discount code');
    return row;
  }
}
