import { describe, expect, it } from 'vitest';
import {
  buildCharacterHealth,
  characterKey,
  weekStarts,
  type HealthRow,
} from './character-health.js';

const row = (o: Partial<HealthRow> = {}): HealthRow => ({
  character: null,
  series: null,
  buyable: true,
  firstPhotoHasFocus: false,
  weekStart: '2026-12-07',
  createdMinute: '2026-12-08T10:00',
  ...o,
});

describe('characterKey', () => {
  it('trims, lower-cases and collapses spaces; empty is null', () => {
    expect(characterKey('  Frieren ')).toBe('frieren');
    expect(characterKey('Hatsune   Miku')).toBe('hatsune miku');
    expect(characterKey('   ')).toBeNull();
    expect(characterKey(null)).toBeNull();
  });
});

describe('weekStarts', () => {
  it('gives eight Mondays, oldest first, ending this week', () => {
    const w = weekStarts('2026-12-07');
    expect(w).toHaveLength(8);
    expect(w[0]).toBe('2026-10-19');
    expect(w[7]).toBe('2026-12-07');
  });
});

describe('buildCharacterHealth', () => {
  it('counts only buyable products in the totals', () => {
    const r = buildCharacterHealth(
      [
        row({ character: 'Miku', series: 'Vocaloid' }),
        row({ character: 'Miku', buyable: false }),
        row({ series: 'Vocaloid' }),
        row(),
      ],
      '2026-12-07',
    );
    expect(r.totalBuyable).toBe(3);
    expect(r.withCharacter).toBe(1);
    expect(r.withSeries).toBe(2);
  });

  it('groups spellings of one character and reports them', () => {
    const r = buildCharacterHealth(
      [
        row({ character: 'Hatsune Miku', series: 'Vocaloid' }),
        row({ character: 'hatsune miku ', series: 'Vocaloid' }),
        row({ character: 'Hatsune Miku', series: 'Other' }),
      ],
      '2026-12-07',
    );
    expect(r.characters).toHaveLength(1);
    expect(r.characters[0]).toMatchObject({
      name: 'Hatsune Miku',
      key: 'hatsune miku',
      series: 'Vocaloid',
      inStock: 3,
      total: 3,
      spellings: ['Hatsune Miku', 'hatsune miku'],
    });
    expect(r.characterSuggestions).toEqual(['Hatsune Miku', 'hatsune miku']);
  });

  it('leaves spellings out when there is one, and series null when none is set', () => {
    const c = buildCharacterHealth([row({ character: 'Rem' })], '2026-12-07').characters[0];
    expect(c.spellings).toBeUndefined();
    expect(c.series).toBeNull();
  });

  it('orders by in-stock pieces and counts ready characters (2+ in stock and a face point on an in-stock piece)', () => {
    const r = buildCharacterHealth(
      [
        row({ character: 'A', firstPhotoHasFocus: true }),
        row({ character: 'A' }),
        row({ character: 'B', firstPhotoHasFocus: true }),
        row({ character: 'C' }),
        row({ character: 'C' }),
        row({ character: 'C' }),
        row({ character: 'D', buyable: false, firstPhotoHasFocus: true }),
        row({ character: 'D', buyable: false, firstPhotoHasFocus: true }),
      ],
      '2026-12-07',
    );
    expect(r.characters.map((c) => c.key)).toEqual(['c', 'a', 'b', 'd']);
    expect(r.characters.find((c) => c.key === 'd')).toMatchObject({
      inStock: 0,
      total: 2,
      hasFacePoint: false,
    });
    expect(r.charactersReady).toBe(1);
  });

  it('caps the character list at 200 but counts ready over all of them', () => {
    const rows: HealthRow[] = [];
    for (let i = 0; i < 250; i += 1)
      for (let j = 0; j < 2; j += 1)
        rows.push(row({ character: `char ${i}`, firstPhotoHasFocus: true }));
    const r = buildCharacterHealth(rows, '2026-12-07');
    expect(r.characters).toHaveLength(200);
    expect(r.charactersReady).toBe(250);
  });

  it('counts items added per week and the biggest same-minute batch, ignoring older weeks and unbuyable items', () => {
    const r = buildCharacterHealth(
      [
        row({ weekStart: '2026-12-07', createdMinute: 'm1' }),
        row({ weekStart: '2026-12-07', createdMinute: 'm1' }),
        row({ weekStart: '2026-12-07', createdMinute: 'm1' }),
        row({ weekStart: '2026-12-07', createdMinute: 'm2' }),
        row({ weekStart: '2026-12-07', createdMinute: 'm3', buyable: false }),
        row({ weekStart: '2026-11-30', createdMinute: 'm4' }),
        row({ weekStart: '2025-01-06', createdMinute: 'm5' }),
      ],
      '2026-12-07',
    );
    expect(r.addedPerWeek).toHaveLength(8);
    expect(r.addedPerWeek[7]).toEqual({
      weekStart: '2026-12-07',
      count: 4,
      largestSameMinuteBatch: 3,
    });
    expect(r.addedPerWeek[6]).toEqual({
      weekStart: '2026-11-30',
      count: 1,
      largestSameMinuteBatch: 1,
    });
    expect(r.addedPerWeek[0]).toEqual({
      weekStart: '2026-10-19',
      count: 0,
      largestSameMinuteBatch: 0,
    });
  });
});
