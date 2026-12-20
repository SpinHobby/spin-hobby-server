import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../database/db.service.js';
import { CodeUsesCheckService, driftLine } from './code-uses-check.service.js';

const dbAnswering = (rows: unknown[] | Error) =>
  ({
    many: async () => {
      if (rows instanceof Error) throw rows;
      return rows;
    },
  }) as unknown as Db;

describe('CodeUsesCheckService', () => {
  it('says nothing when every count agrees', async () => {
    const check = new CodeUsesCheckService(dbAnswering([]));
    expect(await check.report()).toEqual({ ok: true, differing: 0 });
    expect(await check.logDrift()).toEqual([]);
  });

  it('counts the codes that differ on /health without naming them, and names them in the log', async () => {
    const check = new CodeUsesCheckService(
      dbAnswering([{ id: 'c0de-1', code: 'PTS-ABC', stored: '2', held: '1' }]),
    );
    const report = await check.report();
    expect(report).toMatchObject({ ok: false, differing: 1 });
    expect(report.warning).toContain('1 discount code count');
    expect(report.warning).not.toContain('PTS-ABC');
    expect(await check.logDrift()).toEqual([{ id: 'c0de-1', code: 'PTS-ABC', stored: 2, held: 1 }]);
  });

  describe('on /health, polled every few seconds', () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    /** A database that counts how often the check's query runs. */
    const counting = (rows: unknown[] | Error = []) => {
      const db = { asked: 0 } as { asked: number; many: () => Promise<unknown[]> };
      db.many = async () => {
        db.asked++;
        if (rows instanceof Error) throw rows;
        return rows;
      };
      return db;
    };

    it('runs the query once for calls close together, and again once its answer is a few minutes old', async () => {
      vi.useFakeTimers({ now: new Date('2026-12-19T12:00:00Z') });
      const db = counting();
      const check = new CodeUsesCheckService(db as unknown as Db);
      await Promise.all([check.report(), check.report()]);
      await check.report();
      expect(db.asked).toBe(1);
      vi.setSystemTime(new Date('2026-12-19T12:04:59Z'));
      await check.report();
      expect(db.asked).toBe(1);
      vi.setSystemTime(new Date('2026-12-19T12:05:01Z'));
      await check.report();
      expect(db.asked).toBe(2);
    });

    it("remembers start-up's answer, and never a failure", async () => {
      const db = counting([{ id: 'c0de-1', code: 'PTS-ABC', stored: '2', held: '1' }]);
      const check = new CodeUsesCheckService(db as unknown as Db);
      await check.logDrift();
      expect(await check.report()).toMatchObject({ ok: false, differing: 1 });
      expect(db.asked).toBe(1);

      const down = counting(new Error('down'));
      const failing = new CodeUsesCheckService(down as unknown as Db);
      await expect(failing.report()).rejects.toThrow('down');
      await expect(failing.report()).rejects.toThrow('down');
      expect(down.asked).toBe(2);
    });
  });

  it('names each code in the log by its id, with its first two characters and its length, never in full (a points code can still be spent)', () => {
    // every points code is PTS- and ten random characters (rewards.service.ts), so only the id tells two of them apart
    const drifting = {
      id: '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b',
      code: 'PTS-7Q2KX9MB4D',
      stored: 2,
      held: 1,
    };
    const line = driftLine([
      drifting,
      { id: '11111111-2222-4333-8444-555555555555', code: 'RACE6', stored: 0, held: 1 },
    ]);
    expect(line).not.toContain('PTS-7Q2KX9MB4D');
    expect(line).not.toContain('RACE6');
    expect(line).toContain(
      'code 3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b (PT…, 14 characters) counts 2, orders hold 1',
    );
    expect(line).toContain(
      'code 11111111-2222-4333-8444-555555555555 (RA…, 5 characters) counts 0, orders hold 1',
    );
  });

  it('never throws at start-up when the database cannot be asked', async () => {
    const check = new CodeUsesCheckService(dbAnswering(new Error('down')));
    expect(await check.logDrift()).toEqual([]);
  });
});
