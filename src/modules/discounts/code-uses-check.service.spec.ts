import { describe, expect, it } from 'vitest';
import type { Db } from '../../database/db.service.js';
import { CodeUsesCheckService } from './code-uses-check.service.js';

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
      dbAnswering([{ code: 'PTS-ABC', stored: '2', held: '1' }]),
    );
    const report = await check.report();
    expect(report).toMatchObject({ ok: false, differing: 1 });
    expect(report.warning).toContain('1 discount code count');
    expect(report.warning).not.toContain('PTS-ABC');
    expect(await check.logDrift()).toEqual([{ code: 'PTS-ABC', stored: 2, held: 1 }]);
  });

  it('never throws at start-up when the database cannot be asked', async () => {
    const check = new CodeUsesCheckService(dbAnswering(new Error('down')));
    expect(await check.logDrift()).toEqual([]);
  });
});
