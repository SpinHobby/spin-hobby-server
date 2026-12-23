import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../database/db.service.js';
import { OrdersService } from './orders.service.js';

/** A database for one late payment of an order whose short code's last use was taken meanwhile. */
const lateOverLimit = () => {
  const writes: { sql: string; params: unknown[] }[] = [];
  const db = {
    transaction: (fn: (tx: unknown) => unknown) => fn({}),
    one: async (sql: string) => {
      if (sql.includes('provider_payment_id from public.orders'))
        return {
          status: 'cancelled',
          discount_code: 'AB7',
          provider_metadata: {},
          provider_payment_id: null,
        };
      if (sql.includes('select id from public.discount_codes')) return { id: 'code-row-42' };
      return null; // not a pre-order; the code's last use is gone
    },
    many: async () => [], // no hand-entered unit is short
    exec: async (sql: string, params: unknown[]) => {
      writes.push({ sql, params });
    },
  };
  return { db: db as unknown as Db, writes };
};

describe('OrdersService.markPaid, a late payment past its code limit', () => {
  afterEach(() => vi.restoreAllMocks());

  it("warns naming the code by its row id, never the code itself, and records the code on the order's history", async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { db, writes } = lateOverLimit();
    const orders = new OrdersService(
      db,
      {} as never,
      {} as never,
      { configured: false } as never,
      { earnForOrder: async () => undefined } as never,
      { notifyPaid: async () => undefined, notifyPaidAfterCancel: async () => undefined } as never,
      {} as never,
    );
    expect(await orders.markPaid(7, 'SQ-LATE', null, {})).toEqual({ status: 'paid', first: true });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toEqual([
      'Order #7 was paid with discount code code-row-42 after its last use was taken.',
    ]);
    expect(lines.join(' ')).not.toContain('AB7');
    // the owner still sees which code in the order's history (staff only)
    const event = writes.find((w) => w.sql.includes("'code_over_limit'"));
    expect(JSON.parse(String(event?.params[1]))).toEqual({ code: 'AB7' });
  });
});
