import { describe, expect, it } from 'vitest';
import { parseSource, safeTag } from './source.js';

describe('parseSource', () => {
  it('keeps a known source with its medium, campaign and landing page', () => {
    expect(
      parseSource({
        source: 'Instagram',
        medium: 'social',
        campaign: 'Otakuthon 2026',
        landing: 'product',
      }),
    ).toEqual({
      source: 'instagram',
      medium: 'social',
      campaign: 'otakuthon-2026',
      landing: 'product',
    });
  });

  it('files an unknown source and landing page under "other"', () => {
    expect(parseSource({ source: 'myspace', landing: 'checkout' })).toEqual({
      source: 'other',
      medium: '',
      campaign: '',
      landing: 'other',
    });
  });

  it.each([undefined, null, 'instagram', [], {}, { source: 5 }])(
    'is null for %j (an older website)',
    (v) => {
      expect(parseSource(v)).toBeNull();
    },
  );
});

describe('safeTag', () => {
  it('cuts a long value', () => {
    expect(safeTag('a'.repeat(100), 60)).toBe('a'.repeat(60));
  });

  it.each(['hana@example.com', '<script>', 'a/b', 'café', '-lead', '', '   '])(
    'refuses %j',
    (v) => {
      expect(safeTag(v, 60)).toBe('');
    },
  );
});
