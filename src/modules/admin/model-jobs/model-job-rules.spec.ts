import { describe, expect, it } from 'vitest';
import {
  claimedAs,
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
    { id: 'single', name: 'One photo', photos: 1, ready: true, why: null },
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
    expect(made).toMatchObject({ engine: 'single', seconds: 82, heightMm: null, bytes: 2048 });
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
});

describe('what staff ask to make', () => {
  it('takes 2 to 6 usable photos, a ready engine and a height', () => {
    expect(
      parseRequest({ photoIds: [id(1), id(2), id(3)], engine: 'multi', heightMm: 180 }, sources()),
    ).toEqual({
      photoIds: [id(1), id(2), id(3)],
      engine: 'multi',
      heightMm: 180,
    });
    expect(
      parseRequest({ photoIds: [id(1), id(2)], engine: 'multi' }, sources()).heightMm,
    ).toBeNull();
  });

  it('takes exactly 1 photo for a one-photo engine', () => {
    expect(
      parseRequest({ photoIds: [id(1)], engine: 'single', heightMm: null }, sources()).photoIds,
    ).toEqual([id(1)]);
    expect(() => parseRequest({ photoIds: [id(1), id(2)], engine: 'single' }, sources())).toThrow(
      /exactly 1 photo/,
    );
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
