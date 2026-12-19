import { describe, expect, it } from 'vitest';
import {
  claimedAs,
  PAGE_REFUSED,
  PAGE_WHILE_WORKING,
  parsePage,
  parseProgress,
  parseRequest,
  parseResult,
  parseSources,
  parseUpload,
  requeuedAs,
  retriedAs,
  type ModelSources,
} from './model-job-rules.js';
import { modelPath, MODEL_PATH } from './model-files.js';

const id = (n: number) => n.toString(16).padStart(16, '0');
const thumbs = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [id(n), `https://t/${n}.jpg`]));
const photo = (n: number, over: Record<string, unknown> = {}) => ({
  id: id(n),
  thumbUrl: `https://t/${n}.jpg`,
  address: `https://maker.example/p/${n}.jpg`,
  site: 'maker.example',
  from: 'maker',
  several: false,
  side: n === 1 ? 'front' : n === 2 ? 'back' : null,
  scene: false,
  cutOff: false,
  samePose: true,
  sure: true,
  usable: true,
  why: null,
  ...over,
});
const body = (over: Record<string, unknown> = {}) => ({
  photos: [1, 2, 3, 4, 5]
    .map((n) => photo(n))
    .concat([photo(6, { usable: false, why: 'a scene, not a plain backdrop' })]),
  ready: true,
  chosen: [id(1), id(2), id(3), id(4)],
  missing: [],
  notes: ['1 of 7 photos could not be fetched'],
  wouldSay: 'Made by AI, guided by 4 photos from maker.example. No part of it is a photograph.',
  engines: [
    { id: 'multi', name: 'Multi-view', photos: 4, ready: true, why: null },
    {
      id: 'single',
      name: 'One photo',
      photos: 1,
      ready: true,
      why: null,
      wouldSay:
        'Shape made by AI from 1 photo from maker.example. The front and the back are that site’s photos laid over the shape; the sides are the AI’s guess. It is not a 3D scan.',
    },
    {
      id: 'big',
      name: 'Big engine',
      photos: 6,
      ready: false,
      why: 'needs 24 GB of graphics memory',
    },
  ],
  heightMm: 180,
  heightFrom: '全高約180mm',
  ...over,
});
const sources = (over: Record<string, unknown> = {}): ModelSources =>
  parseSources(body(over), thumbs);

describe('a 3D model job moves through its states', () => {
  it('is claimed to find, then to make', () => {
    expect(claimedAs('queued')).toEqual({ status: 'finding', phase: 'find' });
    expect(claimedAs('make_queued')).toEqual({ status: 'making', phase: 'make' });
    expect(claimedAs('found')).toBeNull();
    expect(claimedAs('made')).toBeNull();
  });

  it('goes back to the queue of the phase it was in', () => {
    expect(requeuedAs('finding')).toBe('queued');
    expect(requeuedAs('making')).toBe('make_queued');
  });

  it('is retried in the phase it failed in: making again only when staff had asked to make it', () => {
    expect(retriedAs(null)).toBe('queued');
    expect(retriedAs({ photoIds: [id(1)], engine: 'single', heightMm: null })).toBe('make_queued');
  });
});

describe('what the photo computer sends', () => {
  it('reports progress as a whole percentage from 0 to 100 and a short step', () => {
    expect(parseProgress({ progress: 42.4, step: '  Reading   photo 3 of 7 ' })).toEqual({
      progress: 42,
      step: 'Reading photo 3 of 7',
    });
    expect(parseProgress({ progress: 140 }).progress).toBe(100);
    expect(parseProgress({ progress: -3, step: '' })).toEqual({ progress: 0, step: null });
    expect(() => parseProgress({ step: 'x' })).toThrow(/progress/);
    expect(() => parseProgress({ progress: 'lots' })).toThrow(/progress/);
  });

  it('takes the photos it found with the small copies it sent for this job', () => {
    const s = sources();
    expect(s.photos).toHaveLength(6);
    expect(s.photos[5]).toMatchObject({ usable: false, why: 'a scene, not a plain backdrop' });
    expect(s.chosen).toEqual([id(1), id(2), id(3), id(4)]);
    expect(s.engines.map((e) => e.id)).toEqual(['multi', 'single', 'big']);
    expect(s.heightMm).toBe(180);
    expect(s.heightFrom).toBe('全高約180mm');
  });

  it('refuses a photo without a small copy from this job, or with another one', () => {
    const t = { ...thumbs };
    delete t[id(3)];
    expect(() => parseSources(body(), t)).toThrow(/thumb route/);
    expect(() =>
      parseSources(
        body({ photos: [photo(1, { thumbUrl: 'https://elsewhere/1.jpg' })], chosen: [] }),
        thumbs,
      ),
    ).toThrow(/thumb route/);
  });

  it('refuses more than 14 photos, a photo twice, bad ids and unknown origins', () => {
    const many = Array.from({ length: 15 }, (_, n) => photo(n + 1));
    expect(() => parseSources(body({ photos: many, chosen: [] }), thumbs)).toThrow(/at most 14/);
    expect(() => sources({ photos: [photo(1), photo(1)], chosen: [] })).toThrow(/twice/);
    expect(() => sources({ photos: [photo(1, { id: 'ABC' })], chosen: [] })).toThrow(/sha256/);
    expect(() => sources({ photos: [photo(1, { from: 'forum' })], chosen: [] })).toThrow(
      /maker, web or shop/,
    );
    expect(() => sources({ photos: [photo(1, { side: 'left' })], chosen: [] })).toThrow(
      /front, back/,
    );
    expect(() => sources({ photos: [photo(1, { usable: 'yes' })], chosen: [] })).toThrow(/usable/);
    expect(() => sources({ photos: [photo(1, { address: 'ftp://x/1.jpg' })], chosen: [] })).toThrow(
      /web address/,
    );
  });

  it('refuses a chosen photo that is not in the list, and engines that cannot be read', () => {
    expect(() => sources({ chosen: [id(7)] })).toThrow(/not one of the photos/);
    expect(() => sources({ engines: [{ id: 'x y', photos: 1, ready: true }] })).toThrow(
      /engine needs an id/,
    );
    expect(() => sources({ engines: [{ id: 'x', photos: 0, ready: true }] })).toThrow(
      /whole number/,
    );
  });

  it('takes each engine’s own sentence and the words staff must agree to, at most 400 characters (A2, A3)', () => {
    const s = sources({
      confirm:
        'These photos are from a shop’s page (ninoma.com), matched by its title. Tick to say they show this exact product.',
    });
    expect(s.confirm).toMatch(/^These photos are from a shop’s page \(ninoma\.com\)/);
    expect(s.engines.find((e) => e.id === 'single')!.wouldSay).toMatch(/^Shape made by AI/);
    expect(s.engines.find((e) => e.id === 'multi')!.wouldSay).toBeNull();
    expect(sources().confirm).toBeNull();
    expect(sources({ confirm: '   ' }).confirm).toBeNull();
    expect(sources({ confirm: 'x'.repeat(400) }).confirm).toHaveLength(400);
    expect(() => sources({ confirm: 'x'.repeat(401) })).toThrow(/"confirm" must be at most 400/);
    expect(() => sources({ confirm: true })).toThrow(/"confirm" must be a sentence/);
    expect(() =>
      sources({ engines: [{ id: 'single', photos: 1, ready: true, wouldSay: 'y'.repeat(401) }] }),
    ).toThrow(/engines\.single\.wouldSay" must be at most 400/);
  });

  it('drops a height it misread rather than losing the search', () => {
    expect(sources({ heightMm: 9000 })).toMatchObject({ heightMm: null, heightFrom: null });
    expect(sources({ heightMm: null })).toMatchObject({ heightMm: null, heightFrom: null });
  });

  it('takes a GLB upload of at most 30 MB with its sha256', () => {
    const sha = 'ab'.repeat(32);
    expect(parseUpload({ bytes: 1234, sha256: sha })).toEqual({ bytes: 1234, sha256: sha });
    expect(() => parseUpload({ bytes: 30 * 1024 * 1024 + 1, sha256: sha })).toThrow(/30 MB/);
    expect(() => parseUpload({ bytes: 0, sha256: sha })).toThrow(/bytes/);
    expect(() => parseUpload({ bytes: 1.5, sha256: sha })).toThrow(/bytes/);
    expect(() => parseUpload({ bytes: 10, sha256: 'AB'.repeat(32) })).toThrow(/sha256/);
  });

  it('names the file by its job and its sha256, and nothing else is a model file', () => {
    const path = modelPath('0b5f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b', 'cd'.repeat(32));
    expect(path).toBe('0b5f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/cdcdcdcdcdcdcdcd.glb');
    expect(MODEL_PATH.test(path)).toBe(true);
    expect(MODEL_PATH.test('../etc/passwd')).toBe(false);
    expect(MODEL_PATH.test('0b5f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/../x.glb')).toBe(false);
  });

  it('reports a made model with the sentence it carries, through the product model rules', () => {
    const made = parseResult({
      url: 'https://files.example/a.glb',
      label: 'Made by AI, guided by 1 photo. The back and sides are the AI’s guess.',
      engine: 'single',
      photoIds: [id(1)],
      heightMm: null,
      seconds: 81.6,
      bytes: 2048,
      sha256: 'ef'.repeat(32),
    });
    expect(made).toMatchObject({
      engine: 'single',
      seconds: 82,
      heightMm: null,
      bytes: 2048,
      laid: null,
    });
    expect(() =>
      parseResult({
        url: 'x',
        label: 'short',
        engine: 'a',
        photoIds: [],
        seconds: 1,
        bytes: 1,
        sha256: 'ef'.repeat(32),
      }),
    ).toThrow(/10 to 300/);
  });

  it('reports which real photos were laid over the shape, or null (A3)', () => {
    const report = (laid: unknown) =>
      parseResult({
        url: 'https://files.example/a.glb',
        label: 'Shape made by AI from 1 photo from maker.example. It is not a 3D scan.',
        engine: 'single',
        photoIds: [id(1), id(2)],
        heightMm: null,
        seconds: 60,
        bytes: 2048,
        sha256: 'ef'.repeat(32),
        laid,
      }).laid;
    expect(report({ front: true, back: true })).toEqual({ front: true, back: true });
    expect(report({ front: true, back: false, extra: 1 })).toEqual({ front: true, back: false });
    expect(report(null)).toBeNull();
    expect(report(undefined)).toBeNull();
    for (const bad of [{ front: true }, { front: 'yes', back: false }, [true, true], 'both'])
      expect(() => report(bad), JSON.stringify(bad)).toThrow(/"laid" must be/);
  });
});

describe('what staff ask to make', () => {
  it('takes 2 to 6 usable photos, a ready engine and a height', () => {
    expect(
      parseRequest({ photoIds: [id(1), id(2), id(3)], engine: 'multi', heightMm: 180 }, sources()),
    ).toEqual({
      photoIds: [id(1), id(2), id(3)],
      engine: 'multi',
      heightMm: 180,
      confirmed: false,
    });
    expect(
      parseRequest({ photoIds: [id(1), id(2)], engine: 'multi' }, sources()).heightMm,
    ).toBeNull();
  });

  it('takes a front alone, or a front then one back, for a one-photo engine (A3)', () => {
    // photo 1 is a front, photo 2 a back, photos 3 to 5 have no side
    const s = sources({
      photos: [...[1, 2, 3, 4, 5].map((n) => photo(n)), photo(7, { side: 'front' })],
    });
    const ask = (photoIds: string[]) => parseRequest({ photoIds, engine: 'single' }, s);
    expect(ask([id(1)]).photoIds).toEqual([id(1)]);
    expect(ask([id(1), id(2)]).photoIds).toEqual([id(1), id(2)]);
    expect(() => ask([id(2)])).toThrow(/choose a photo of the front first/);
    expect(() => ask([id(2), id(1)])).toThrow(/choose a photo of the front first/);
    expect(() => ask([id(3)])).toThrow(/choose a photo of the front first/);
    expect(() => ask([id(1), id(7)])).toThrow(
      /second photo for One photo must be a photo of the back/,
    );
    expect(() => ask([id(1), id(3)])).toThrow(/must be a photo of the back/);
    expect(() => ask([id(1), id(2), id(3)])).toThrow(
      /1 photo of the front; you may add 1 photo of the back/,
    );
    expect(() => ask([])).toThrow(/1 photo of the front/);
    expect(() => ask([id(1), id(1)])).toThrow(/only once/);
    // a back that cannot be used is refused like any other unusable photo
    const unusableBack = sources({
      photos: [photo(1), photo(2, { usable: false, why: 'the item is cut off' })],
      chosen: [id(1)],
    });
    expect(() =>
      parseRequest({ photoIds: [id(1), id(2)], engine: 'single' }, unusableBack),
    ).toThrow(/cannot be used: the item is cut off/);
  });

  it('needs staff’s tick when the photos need a person’s word, and keeps it (A2)', () => {
    const s = sources({
      confirm:
        'These photos are from a shop’s page (ninoma.com), matched by its title. Tick to say they show this exact product.',
    });
    const ask = (over: Record<string, unknown>) =>
      parseRequest({ photoIds: [id(1), id(2)], engine: 'multi', ...over }, s);
    expect(() => ask({})).toThrow(
      /Tick the box to say these photos show this exact product.*ninoma\.com/,
    );
    expect(() => ask({ confirmed: false })).toThrow(/Tick the box/);
    expect(() => ask({ confirmed: null })).toThrow(/Tick the box/);
    expect(() => ask({ confirmed: 'yes' })).toThrow(/"confirmed" must be true or false/);
    expect(ask({ confirmed: true }).confirmed).toBe(true);
    // no sentence to agree to: Generate needs no tick, and keeps what was sent
    expect(parseRequest({ photoIds: [id(1), id(2)], engine: 'multi' }, sources()).confirmed).toBe(
      false,
    );
    expect(
      parseRequest({ photoIds: [id(1), id(2)], engine: 'multi', confirmed: true }, sources())
        .confirmed,
    ).toBe(true);
  });

  it('refuses when there are not enough photos', () => {
    expect(() =>
      parseRequest({ photoIds: [id(1), id(2)], engine: 'multi' }, sources({ ready: false })),
    ).toThrow(/not enough photos/);
    expect(() => parseRequest({ photoIds: [id(1), id(2)], engine: 'multi' }, null)).toThrow(
      /not enough photos/,
    );
  });

  it('refuses an engine not offered, or not ready, saying why', () => {
    expect(() => parseRequest({ photoIds: [id(1), id(2)], engine: 'magic' }, sources())).toThrow(
      /multi, single, big/,
    );
    expect(() => parseRequest({ photoIds: [id(1), id(2)], engine: 'big' }, sources())).toThrow(
      /Big engine is not ready.*24 GB/,
    );
  });

  it('refuses too few or too many photos, one twice, one not found and one not usable', () => {
    const s = sources({ photos: [1, 2, 3, 4, 5, 6, 7].map((n) => photo(n)) });
    expect(() => parseRequest({ photoIds: [id(1)], engine: 'multi' }, s)).toThrow(/2 to 6/);
    expect(() =>
      parseRequest({ photoIds: [1, 2, 3, 4, 5, 6, 7].map(id), engine: 'multi' }, s),
    ).toThrow(/2 to 6/);
    expect(() => parseRequest({ photoIds: [id(1), id(1)], engine: 'multi' }, s)).toThrow(
      /only once/,
    );
    expect(() => parseRequest({ photoIds: [id(1), id(9)], engine: 'multi' }, sources())).toThrow(
      /not one of the photos/,
    );
    expect(() => parseRequest({ photoIds: [id(1), id(6)], engine: 'multi' }, sources())).toThrow(
      /cannot be used: a scene, not a plain backdrop/,
    );
    expect(() => parseRequest({ photoIds: 'all', engine: 'multi' }, sources())).toThrow(
      /Choose the photos/,
    );
  });

  it('takes a height of 5 to 3000 mm, or null', () => {
    const ids = [id(1), id(2)];
    expect(() => parseRequest({ photoIds: ids, engine: 'multi', heightMm: 4 }, sources())).toThrow(
      /5 to 3000/,
    );
    expect(() =>
      parseRequest({ photoIds: ids, engine: 'multi', heightMm: 3001 }, sources()),
    ).toThrow(/5 to 3000/);
    expect(() =>
      parseRequest({ photoIds: ids, engine: 'multi', heightMm: 12.5 }, sources()),
    ).toThrow(/whole number/);
  });
});

describe('the product’s page staff give (A4)', () => {
  it('is null when no page is given', () => {
    for (const body of [undefined, null, {}, { page: undefined }, { page: null }])
      expect(parsePage(body)).toBeNull();
  });

  it('keeps a public https address as parsed, trimmed and without its fragment', () => {
    expect(
      parsePage({ page: '  https://www.goodsmile.com/en/product/12345/Item.html#spec  ' }),
    ).toBe('https://www.goodsmile.com/en/product/12345/Item.html');
    expect(parsePage({ page: 'https://SEGAPLAZA.jp:443/prize/item?id=9' })).toBe(
      'https://segaplaza.jp/prize/item?id=9',
    );
    expect(parsePage({ page: 'https://p-bandai.jp/item/item-1000000000/' })).toBe(
      'https://p-bandai.jp/item/item-1000000000/',
    );
    // a host written with its trailing dot is still a public host name
    expect(parsePage({ page: 'https://example.com./a' })).toBe('https://example.com./a');
    // characters outside plain ASCII are kept in their %XX form
    expect(parsePage({ page: 'https://example.jp/商品' })).toBe(
      'https://example.jp/%E5%95%86%E5%93%81',
    );
  });

  it('refuses everything else with the same plain words', () => {
    const refused: unknown[] = [
      '',
      '   ',
      42,
      true,
      ['https://example.com/'],
      { href: 'https://example.com/' },
      'example.com/item',
      'www.example.com',
      'http://example.com/item',
      'ftp://example.com/item',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:secret@example.com/',
      'https://user@example.com/',
      'https://:secret@example.com/',
      'https://example.com:8443/',
      'https://example.com:80/',
      'https://intranet/',
      'https://localhost/',
      'https://localhost./',
      'https://shop.localhost/',
      'https://LOCALHOST/',
      'https://printer.local/',
      'https://db.internal/',
      'https://127.0.0.1/',
      'https://10.0.0.5/',
      'https://192.168.1.1/',
      'https://0x7f.1/',
      'https://2130706433/',
      'https://[::1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://not a url/',
      `https://example.com/${'a'.repeat(500)}`,
    ];
    for (const page of refused)
      expect(() => parsePage({ page }), String(page)).toThrow(PAGE_REFUSED);
  });

  it('counts the 500 characters after trimming', () => {
    const base = 'https://example.com/';
    const exactly = base + 'a'.repeat(500 - base.length);
    expect(parsePage({ page: `   ${exactly}   ` })).toBe(exactly);
    expect(() => parsePage({ page: exactly + 'a' })).toThrow(PAGE_REFUSED);
  });

  it('refuses an address that grows past the stored limit once its characters are written as %XX', () => {
    // 490 characters given, each written as 9 once parsed
    expect(() => parsePage({ page: `https://example.jp/${'商'.repeat(470)}` })).toThrow(
      PAGE_REFUSED,
    );
  });

  it('says the words staff read, word for word', () => {
    expect(PAGE_REFUSED).toBe(
      "Give the full address of the product's page, starting with https://.",
    );
    expect(PAGE_WHILE_WORKING).toBe(
      'A 3D job is already running for this product. Cancel it first, then give the page.',
    );
  });
});
