import { describe, expect, it } from 'vitest';
import { parseDraft } from './draft.js';

const base = { sourceKey: 'abcdefgh1234', title: 'Rem Figure' };

describe('parseDraft cleanFrom', () => {
  it('keeps where the clean photo came from', () => {
    expect(parseDraft({ ...base, cleanFrom: 'maker' }).details.cleanFrom).toBe('maker');
    expect(parseDraft({ ...base, cleanFrom: 'shop' }).details.cleanFrom).toBe('shop');
    expect(parseDraft({ ...base, cleanFrom: 'redraw' }).details.cleanFrom).toBe('redraw');
    expect(parseDraft({ ...base, cleanFrom: 'own' }).details.cleanFrom).toBe('own');
    expect(parseDraft({ ...base, cleanFrom: 'base' }).details.cleanFrom).toBe('base');
  });

  it('drops anything else, so an unknown source is shown as not known', () => {
    expect(parseDraft(base).details.cleanFrom).toBeNull();
    expect(parseDraft({ ...base, cleanFrom: 'real' }).details.cleanFrom).toBeNull();
    expect(parseDraft({ ...base, cleanFrom: 1 }).details.cleanFrom).toBeNull();
  });
});

describe('parseDraft official', () => {
  const official = (host: string) =>
    parseDraft({
      ...base,
      official: { imageUrl: `https://img.${host}/a.jpg`, pageUrl: `https://${host}/item` },
    }).details.official;

  it("keeps a photo from each makers' site the app uses (gleamshelf apps/local/src/official.ts)", () => {
    for (const host of [
      '1kuji.com',
      'bsp-prize.jp',
      'bandaispirits.co.jp',
      'p-bandai.jp',
      'tamashiiweb.com',
      'goodsmile.com',
      'goodsmile.info',
      'goodsmileus.com',
      'furyu-hobby.com',
      'furyuprize.com',
      'charahiroba.com',
      'amakuni.info',
      'megahobby.jp',
      'union-creative.jp',
      'one-piece.com',
      'segaplaza.jp',
      'sega-prize.com',
      'taito.co.jp',
      'megahouse.co.jp',
      'kotobukiya.co.jp',
      'alter-web.jp',
      'maxfactory.jp',
    ])
      expect(official(host), host).toMatchObject({ site: host });
  });

  it('drops one from a site that only looks like a maker’s', () => {
    for (const host of [
      'furyuprize.com.evil.example',
      'notfuryuprize.com',
      'one-piece.com.example',
    ])
      expect(official(host), host).toBeNull();
  });
});

describe('parseDraft altText', () => {
  const alt = (altText?: unknown) => parseDraft({ ...base, altText }).details.altText;

  it('keeps the alt text the app sent', () => {
    expect(alt('Yukihana Lamy Prize Figure, from hololive')).toBe(
      'Yukihana Lamy Prize Figure, from hololive',
    );
    expect(alt('レム フィギュア')).toBe('レム フィギュア');
  });

  it('has none when it is missing, blank or not text, and still takes the draft', () => {
    for (const none of [undefined, null, '', ' \n\t ', 7, { a: 1 }, ['Rem']])
      expect(alt(none)).toBeNull();
    expect(parseDraft(base).details.altText).toBeNull();
  });

  it('cuts one that is too long, never through the middle of a character', () => {
    expect(alt('a'.repeat(400))).toBe('a'.repeat(125));
    expect(alt(`${'a'.repeat(124)}😀😀`)).toBe(`${'a'.repeat(124)}😀`);
    expect(alt(`${'a'.repeat(124)} tail`)).toBe('a'.repeat(124));
  });

  it('is one line without control, direction or broken characters', () => {
    expect(alt('  Rem\r\n Figure\u0000\u2028Re:Zero ')).toBe('Rem Figure Re:Zero');
    expect(alt('Rem\u202e Figure\ud800')).toBe('Rem Figure');
    expect(alt('Rem \u202e Figure \ud800 box')).toBe('Rem Figure box');
  });

  it('is plain text: markup is kept as the characters it is, for the page to escape', () => {
    expect(alt('Rem <b>"Figure"</b> & box')).toBe('Rem <b>"Figure"</b> & box');
  });
});

describe('parseDraft condition and boxCondition', () => {
  const condition = (value?: unknown) =>
    parseDraft({ ...base, condition: value }).details.condition;
  const box = (value?: unknown) =>
    parseDraft({ ...base, boxCondition: value }).details.boxCondition;

  it("stores the app's words as the shop's values where they mean the same", () => {
    expect(condition('New')).toBe('new');
    expect(condition('Used')).toBe('used');
    expect(box('Damaged')).toBe('damaged');
    expect(box('Damaged box')).toBe('damaged');
    expect(box('No box')).toBe('no_box');
  });

  it("takes the shop's own values", () => {
    for (const v of ['new', 'like_new', 'used', 'damaged']) expect(condition(v)).toBe(v);
    for (const v of ['sealed', 'opened', 'damaged', 'no_box']) expect(box(v)).toBe(v);
  });

  it('never guesses: a word the shop has no value for stays the word', () => {
    expect(condition('Opened')).toBe('Opened');
    expect(box('Good')).toBe('Good');
    expect(box(' minor wear ')).toBe('Minor wear');
  });

  it('drops anything else, and still takes the draft', () => {
    for (const odd of [undefined, null, '', 'Mint', 'No box', 'constructor', 7, ['New'], {}])
      expect(condition(odd)).toBeNull();
    for (const odd of [undefined, null, 'Mint', 'New', 7]) expect(box(odd)).toBeNull();
  });
});
