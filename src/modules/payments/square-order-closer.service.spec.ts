import { afterEach, describe, expect, it } from 'vitest';
import type { Db } from '../../database/db.service.js';
import type { SquareHttpClient } from '../../integrations/square/square-http.client.js';
import { SquareOrderCloser } from './square-order-closer.service.js';

afterEach(() => {
  delete process.env.SQUARE_CANCEL_DECLINED;
});

describe('SquareOrderCloser', () => {
  it('waits on shutdown for a close still under way', async () => {
    process.env.SQUARE_CANCEL_DECLINED = 'true';
    let finished = false;
    const db = {
      one: () =>
        new Promise((resolve) =>
          setTimeout(() => {
            finished = true;
            resolve({ square_order_id: 'SQ-1', status: 'cancelled', closed: true });
          }, 50),
        ),
    } as unknown as Db;
    const closer = new SquareOrderCloser(db, {} as SquareHttpClient);
    closer.closeLater(1);
    expect(finished).toBe(false);
    await closer.onModuleDestroy();
    expect(finished).toBe(true);
  });

  it('starts nothing with the switch off', async () => {
    let asked = false;
    const db = { one: async () => ((asked = true), null) } as unknown as Db;
    const closer = new SquareOrderCloser(db, {} as SquareHttpClient);
    closer.closeLater(1);
    await closer.onModuleDestroy();
    expect(asked).toBe(false);
  });
});
