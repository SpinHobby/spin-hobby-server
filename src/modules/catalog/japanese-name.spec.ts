import { describe, expect, it } from 'vitest';
import { japaneseName } from './japanese-name.js';

describe('japaneseName', () => {
  it('takes the first alternate name written in Japanese, whatever comes before it', () => {
    expect(japaneseName('Frieren', ['Sousou no Frieren', '葬送のフリーレン', 'フリーレン'])).toBe(
      '葬送のフリーレン',
    );
    expect(japaneseName('Jujutsu Kaisen', ['JJK', '呪術廻戦'])).toBe('呪術廻戦'); // kanji only
    expect(japaneseName('Re:Zero', [' Re:ゼロ '])).toBe('Re:ゼロ');
  });

  it('gives nothing when there is none', () => {
    expect(japaneseName('Vocaloid', null)).toBeNull();
    expect(japaneseName('Vocaloid', [])).toBeNull();
    expect(japaneseName('Pokémon', ['Pocket Monsters', '포켓몬'])).toBeNull();
  });

  it('gives nothing when the name already has it', () => {
    expect(japaneseName('Uma Musume (ウマ娘)', ['ウマ娘'])).toBeNull();
  });
});
