import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../database/db.service.js';
import {
  chargingWithHold,
  checkoutsWithHold,
  closeItemHolds,
  itemHoldTokens,
  keptFromAsker,
  linkItemHolds,
  unitsKept,
  withoutKept,
} from './item-holds.js';
import { newHoldToken } from './own-hold.js';

/** A database that answers every read with `rows` and notes what it was asked. */
const fakeDb = (rows: object[] = []) => {
  const many = vi.fn(async (_sql: string, _params?: unknown[]) => rows);
  const exec = vi.fn(async () => undefined);
  return { db: { many, exec } as unknown as Db, many, exec };
};
const product = (variationId: string, stockCount: number | null, status = 'in') => ({
  variationId,
  stockCount,
  status,
});

beforeEach(() => vi.stubEnv('ITEM_HOLDS', 'on'));
afterEach(() => vi.unstubAllEnvs());

describe('the tokens of kept items', () => {
  it('keeps well-formed ones, once each and at most ten, and takes anything else as none', () => {
    const { token } = newHoldToken();
    expect(itemHoldTokens([token, token, 'short', 42, null])).toEqual([token]);
    for (const wrong of [undefined, null, token, {}, 7]) expect(itemHoldTokens(wrong)).toEqual([]);
    const many = Array.from({ length: 12 }, () => newHoldToken().token);
    expect(itemHoldTokens(many)).toEqual(many.slice(0, 10));
  });

  it('never reach the database as they are, only their hashes', async () => {
    const { token, hash } = newHoldToken();
    const { db, many } = fakeDb();
    await unitsKept(db, ['V'], new Map(), { tokens: [token] });
    await checkoutsWithHold(db, [token], ['V']);
    await chargingWithHold(db, [token], ['V']);
    expect(many).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(many.mock.calls)).toContain(hash);
    expect(JSON.stringify(many.mock.calls)).not.toContain(token);
  });
});

describe('units the asker must leave for others', () => {
  const [mine, other] = [true, false];
  // what the asker can buy is the units left minus the answer
  it.each([
    ['no hold of their own: every hold is against them', [other, other], 3, 2],
    ['the first of two, one unit each: only their own', [mine, other], 2, 1],
    ['the second of two, one unit each: only their own', [other, mine], 2, 1],
    ['a unit that nobody needs is for them too', [mine, other], 3, 1],
    ['one unit for two holds goes to the first', [mine, other], 1, 0],
    ['one unit for two holds is not for the second', [other, mine], 1, 1],
    ['two holds of their own around another', [mine, other, mine], 2, 1],
    ['nothing left', [mine, other], 0, 1],
    ['more in checkouts than in stock', [mine], -1, 0],
    ['stock that is not counted', [other, mine], null, 1],
  ])('%s', (_what, own, left, kept) => {
    expect(keptFromAsker(own, left)).toBe(kept);
  });
});

describe('what shoppers see while units are kept', () => {
  it('takes the kept units off the count, and the last one off sale', async () => {
    const { db } = fakeDb([{ id: 'A', kept: 1 }]);
    expect(await withoutKept(db, [product('A', 1, 'low')])).toEqual([
      { variationId: 'A', stockCount: 0, status: 'out', kept: true },
    ]);
    const list = [product('A', 2), product('B', 1)];
    expect(await withoutKept(db, list)).toEqual([product('A', 1), product('B', 1)]);
  });

  it('leaves pre-orders, sold-out and uncounted items alone without asking', async () => {
    const { db, many } = fakeDb([{ id: 'A', kept: 1 }]);
    const list = [product('A', 1, 'pre'), product('A', 0, 'out'), product('A', null)];
    expect(await withoutKept(db, list)).toBe(list);
    expect(many).not.toHaveBeenCalled();
  });
});

describe('while ITEM_HOLDS is off', () => {
  it.each(['', 'off', 'true'])('(%j) asks the database nothing and changes nothing', async (v) => {
    vi.stubEnv('ITEM_HOLDS', v);
    const { db, many, exec } = fakeDb([{ id: 'A', kept: 1, variation_id: 'A' }]);
    const tokens = [newHoldToken().token];
    const list = [product('A', 1)];
    expect(await withoutKept(db, list)).toBe(list);
    expect((await unitsKept(db, ['A'], new Map())).size).toBe(0);
    expect(await checkoutsWithHold(db, tokens, ['A'])).toEqual([]);
    expect(await chargingWithHold(db, tokens, ['A'])).toEqual([]);
    await linkItemHolds(db, 1, ['A'], { tokens }, {} as never);
    // an ordinary order carries no hold, so its payment asks nothing either
    await closeItemHolds(db, 1, { hold_token_hash: 'x' }, {} as never);
    expect(many).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });
});
