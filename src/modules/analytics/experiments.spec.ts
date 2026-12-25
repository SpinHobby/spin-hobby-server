import { describe, expect, it } from 'vitest';
import { parseTests } from './experiments.js';

describe('parseTests', () => {
  it('reads the version of each test the tab is in', () => {
    expect(parseTests({ banner_rotation: 'b', box_art: 'a' })).toEqual([
      { test: 'box_art', version: 'a' },
      { test: 'banner_rotation', version: 'b' },
    ]);
    expect(parseTests({ box_art: 'b' })).toEqual([{ test: 'box_art', version: 'b' }]);
  });

  it('leaves out a test or a version it does not know and keeps the rest', () => {
    expect(parseTests({ box_art: 'c', banner_rotation: 'a', font: 'a' })).toEqual([
      { test: 'banner_rotation', version: 'a' },
    ]);
    expect(parseTests({ box_art: 'A', banner_rotation: ['b'] })).toEqual([]);
  });

  it.each([[undefined], [null], ['box_art'], [7], [[]], [['a', 'b']], [{}]])(
    'finds none in %j',
    (value) => {
      expect(parseTests(value)).toEqual([]);
    },
  );
});
