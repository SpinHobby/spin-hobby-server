import { describe, expect, it } from 'vitest';
import type { CspViolation } from './csp-report.js';
import {
  CspTally,
  cspVerdict,
  fitDay,
  groupKey,
  groupOf,
  isKnown,
  isOther,
  MAX_ROWS_PER_DAY,
  sourceFile,
} from './csp-summary.js';

const violation = (over: Partial<CspViolation> = {}): CspViolation => ({
  directive: 'script-src-elem',
  blocked: 'https://evil.example/x.js',
  page: '/checkout',
  source: null,
  reportOnly: true,
  ...over,
});
const noon = new Date('2027-01-10T18:00:00Z');
const all = (tally: CspTally) => [...tally.take().values()].flat();

describe('grouping reports', () => {
  it.each([
    [
      'https://spinhobby.com/assets/build/index-Ab1_x-9Z.js:12',
      'https://spinhobby.com/assets/build/index.js',
    ],
    ['https://spinhobby.com/assets/index-Ab12cd34.css', 'https://spinhobby.com/assets/index.css'],
    ['http://localhost:3244/src/main.js:7', 'http://localhost:3244/src/main.js'],
    ['https://pay.google.com/gp/p/js/pay.js', 'https://pay.google.com/gp/p/js/pay.js'],
    [null, ''],
  ])('reads the source %s as %s', (source, file) => {
    expect(sourceFile(source)).toBe(file);
  });

  it('counts the same thing once, whichever build, line or moment it came from', () => {
    const tally = new CspTally();
    tally.add(violation({ source: 'https://spinhobby.com/assets/index-aaaaaaaa.js:1' }), noon);
    const later = new Date(noon.getTime() + 60_000);
    tally.add(violation({ source: 'https://spinhobby.com/assets/index-bbbbbbbb.js:9' }), later);
    expect(all(tally)).toEqual([
      {
        ...groupOf(violation({ source: 'https://spinhobby.com/assets/index.js' })),
        day: '2027-01-10',
        count: 2,
        firstSeen: noon,
        lastSeen: later,
      },
    ]);
    expect(tally.empty).toBe(true);
  });

  it("uses the shop's day, not the one in London", () => {
    const tally = new CspTally();
    tally.add(violation(), new Date('2027-01-11T05:59:00Z'));
    tally.add(violation(), new Date('2027-01-11T06:00:00Z'));
    expect([...tally.take().keys()]).toEqual(['2027-01-10', '2027-01-11']);
  });

  it('caps the texts and replaces half characters', () => {
    const g = groupOf(
      violation({ blocked: `a\ud800${'b'.repeat(500)}`, page: `/${'c'.repeat(900)}` }),
    );
    expect(g.blocked).toHaveLength(300);
    expect(g.blocked.startsWith('a\ufffdb')).toBe(true);
    expect(g.page).toHaveLength(300);
  });
});

describe('the limit per day', () => {
  const many = (from: number, n: number, tally = new CspTally()) => {
    for (let i = from; i < from + n; i++)
      tally.add(violation({ blocked: `https://x${i}.example/` }), noon);
    return tally;
  };

  it('holds in memory, and still counts what it already knows', () => {
    const tally = many(0, 1000);
    tally.add(violation({ blocked: 'https://x5.example/' }), noon);
    const rows = all(tally);
    expect(rows).toHaveLength(MAX_ROWS_PER_DAY + 1);
    expect(rows.find(isOther)?.count).toBe(700);
    expect(rows.find((r) => r.blocked === 'https://x5.example/')?.count).toBe(2);
  });

  it('holds across writes: new kinds only take the rows the day has left', () => {
    const first = all(many(0, 298));
    const existing = new Set(first.map(groupKey));
    const fitted = fitDay(all(many(297, 10)), existing);
    expect(fitted.map((r) => [r.blocked, r.count])).toEqual([
      ['https://x297.example/', 1], // the day has it already
      ['https://x298.example/', 1],
      ['https://x299.example/', 1],
      ['', 7],
    ]);
  });

  it("does not take a made-up directive 'other' for the row of the rest", () => {
    expect(isOther(groupOf(violation({ directive: 'other' })))).toBe(false);
  });

  it('takes back counts that could not be written', () => {
    const tally = many(0, 400);
    const rows = all(tally);
    for (const row of rows) tally.put(row);
    expect(all(tally)).toEqual(rows);
  });
});

describe('expected reports', () => {
  const python = 'https://cdn.jsdelivr.net/pyodide/v0.28.0/full/pyodide.js';
  it.each([
    [python, '/admin/products', true],
    ['https://cdn.jsdelivr.net/', '/admin', true],
    [python, '/checkout', false],
    [python, '/administrator', false],
    ['https://cdn.jsdelivr.net/npm/evil/x.js', '/admin', false],
    ['https://cdn.jsdelivr.net.evil.example/pyodide/x.js', '/admin', false],
    ['http://cdn.jsdelivr.net/pyodide/x.js', '/admin', false],
    ['inline', '/admin', false],
  ])('%s on %s: %s', (blocked, page, known) => {
    expect(isKnown({ blocked, page })).toBe(known);
  });
});

describe('the verdict', () => {
  const week = {
    days: 7,
    from: '2027-01-04',
    to: '2027-01-10',
    countingFrom: '2027-01-01',
    visitDays: [4, 5, 6, 7, 8, 9].map((d) => `2027-01-0${d}`),
  };
  const python = groupOf(
    violation({ blocked: 'https://cdn.jsdelivr.net/pyodide/v1/a.js', page: '/admin' }),
  );

  it('is clean for a full, visited week with nothing, or only what is expected', () => {
    expect(cspVerdict({ ...week, groups: [] })).toEqual({
      kind: 'nothing',
      reason: 'Clean: nothing was reported in the last 7 days.',
      clean: true,
    });
    expect(cspVerdict({ ...week, groups: [python] })).toEqual({
      kind: 'known',
      reason: "Clean: only the photo editor's Python was reported (expected) in the last 7 days.",
      clean: true,
    });
  });

  it('asks to look at anything else', () => {
    const verdict = cspVerdict({ ...week, groups: [python, groupOf(violation())] });
    expect(verdict).toEqual({
      kind: 'look',
      reason: 'Not clean: 1 kind of report in the last 7 days is not on the expected list.',
      clean: false,
    });
  });

  it.each(['2027-01-04', '2027-01-10', null])(
    'does not call the week clean when counting began on %s',
    (countingFrom) => {
      const verdict = cspVerdict({ ...week, countingFrom, groups: [] });
      expect(verdict).toMatchObject({ kind: 'nothing', clean: false });
      expect(verdict.reason).toContain(`only counted since ${countingFrom ?? 'today'}`);
    },
  );

  it('does not call it clean when a finished day had no visit, even with a visit today', () => {
    const visitDays = [...week.visitDays.slice(1), week.to];
    expect(cspVerdict({ ...week, visitDays, groups: [] })).toEqual({
      kind: 'nothing',
      reason:
        'Nothing was reported in the last 7 days, but no visit was counted on 1 of those days, so it proves little.',
      clean: false,
    });
  });
});
