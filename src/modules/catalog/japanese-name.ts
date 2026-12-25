const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;

/**
 * A series' Japanese title, for its page and search engines: the first of its alternate names with kana or kanji in
 * it. Null without one, or when the series' own name already has it.
 */
export function japaneseName(name: string | null, aliases: string[] | null): string | null {
  const japanese = aliases?.find((alias) => JAPANESE.test(alias))?.trim();
  return japanese && !name?.includes(japanese) ? japanese : null;
}
