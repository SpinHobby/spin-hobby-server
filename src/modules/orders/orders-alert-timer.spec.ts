import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db, Queryable } from '../../database/db.service.js';
import { OrdersService } from './orders.service.js';

/** OrdersService with nothing behind it: only its timers are under test. */
const service = () =>
  new OrdersService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );

const saved = { ...process.env };
afterEach(() => {
  vi.useRealTimers();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

describe('OrdersService timers', () => {
  it('tells the shop of unanswered payments on its own timer, even with the clean-up switched off', async () => {
    vi.useFakeTimers();
    process.env.ORDER_EXPIRY_INTERVAL_MINUTES = '0';
    process.env.PAYMENT_ALERT_INTERVAL_MINUTES = '2';
    const orders = service();
    const expire = vi.spyOn(orders, 'expireStale').mockResolvedValue(0);
    const flag = vi.spyOn(orders, 'flagUnanswered').mockResolvedValue([]);
    orders.onModuleInit();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(flag).toHaveBeenCalledTimes(1);
    expect(expire).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(flag).toHaveBeenCalledTimes(2);
    orders.onModuleDestroy();
  });

  it('runs the clean-up on its own interval, and the alerts on theirs (default every 2 minutes)', async () => {
    vi.useFakeTimers();
    process.env.ORDER_EXPIRY_INTERVAL_MINUTES = '10';
    delete process.env.PAYMENT_ALERT_INTERVAL_MINUTES;
    const orders = service();
    const expire = vi.spyOn(orders, 'expireStale').mockResolvedValue(0);
    const flag = vi.spyOn(orders, 'flagUnanswered').mockResolvedValue([]);
    orders.onModuleInit();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(flag).toHaveBeenCalledTimes(5);
    orders.onModuleDestroy();
  });
});

describe('OrdersService.flagUnanswered', () => {
  it('records the alerts under a lock of the same transaction, so two processes never record one twice', async () => {
    const tx = {} as Queryable;
    const ran: string[] = [];
    const run = async (sql: string, _params: unknown[], on?: Queryable) => {
      expect(on).toBe(tx);
      ran.push(sql);
      return [];
    };
    const db = {
      transaction: async (work: (on: Queryable) => Promise<unknown>) => {
        const result = await work(tx);
        ran.push('commit');
        return result;
      },
      exec: run,
      many: run,
    } as unknown as Db;
    const notifyPending = async () => void ran.push('send');
    const none = {} as never;
    await new OrdersService(
      db,
      none,
      none,
      none,
      none,
      {
        notifyPending,
      } as never,
      none,
    ).flagUnanswered();
    expect(ran).toEqual([
      expect.stringContaining('pg_advisory_xact_lock'),
      expect.stringContaining('insert into public.order_events'),
      'commit',
      'send',
    ]);
  });
});
