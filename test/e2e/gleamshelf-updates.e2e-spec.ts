import { afterAll, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const PUBLISH = 'publish-key-for-the-tests-0123456789';
process.env.GLEAMSHELF_PUBLISH_KEY = PUBLISH;
const shop = await startShop();

/** Release storage (Supabase's private bucket) stands in: signed links, and the list of what was uploaded. */
const uploaded = new Map<string, number>();
const storage = mockFetch({
  'https://proj.supabase.co/storage/v1/object/upload/sign/gleamshelf-releases/': (_init, url) => ({
    url: `/object/upload/sign/gleamshelf-releases/${url.split('gleamshelf-releases/')[1]}?token=up`,
  }),
  'https://proj.supabase.co/storage/v1/object/sign/gleamshelf-releases/': (_init, url) => ({
    signedURL: `/object/sign/gleamshelf-releases/${url.split('gleamshelf-releases/')[1]}?token=down`,
  }),
  'https://proj.supabase.co/storage/v1/object/list/gleamshelf-releases': (init) => {
    const prefix = JSON.parse(String(init?.body)).prefix as string;
    return [...uploaded]
      .filter(([path]) => path.startsWith(prefix))
      .map(([path, size]) => ({ name: path.slice(prefix.length), metadata: { size } }));
  },
});
afterAll(() => {
  storage.restore();
  return shop.close();
});
const { http } = shop;
const asUs = { 'x-gleamshelf-publish-key': PUBLISH };

const TAG = '2026.12.01.1803-1b63871';
const NEWER = '2026.12.02.0900-abcdef1';
const hex = (c: string) => c.repeat(64);
const release = (tag = TAG) => ({
  tag,
  sha256: hex('a'),
  size: 300,
  parts: [
    { sha256: hex('b'), size: 200 },
    { sha256: hex('c'), size: 100 },
  ],
  notes: 'Soft backgrounds and the photo checker.',
});

let key = '';

describe('Gleamshelf updates', () => {
  it('keeps publishing and keys to the publish key', async () => {
    await http.post('/gleamshelf/updates/keys').send({ shop: 'Spin Hobby' }).expect(401);
    await http
      .post('/gleamshelf/updates/keys')
      .set({ 'x-gleamshelf-publish-key': `${PUBLISH}x` })
      .send({ shop: 'Spin Hobby' })
      .expect(401);
    await http.post('/gleamshelf/updates/releases').send(release()).expect(401);
  });

  it('gives a shop a key once and keeps only its hash', async () => {
    const res = await http
      .post('/gleamshelf/updates/keys')
      .set(asUs)
      .send({ shop: 'Spin Hobby' })
      .expect(201);
    key = res.body.key;
    expect(key).toMatch(/^gsu_[\w-]{32}$/);
    const list = await http.get('/gleamshelf/updates/keys').set(asUs).expect(200);
    expect(list.body).toEqual([expect.objectContaining({ shop: 'Spin Hobby', revokedAt: null })]);
    expect(JSON.stringify(list.body)).not.toContain(key);
  });

  it('answers an app only with a real key, and with nothing before a release is published', async () => {
    await http.get('/gleamshelf/updates/latest').expect(401);
    await http
      .get('/gleamshelf/updates/latest')
      .set({ Authorization: 'Bearer gsu_wrong' })
      .expect(401);
    const res = await http
      .get('/gleamshelf/updates/latest')
      .set({ Authorization: `Bearer ${key}` })
      .expect(200);
    expect(res.body).toEqual({ tag: null });
  });

  it('refuses a release whose parts do not add up, or a part over the storage limit', async () => {
    await http
      .post('/gleamshelf/updates/releases')
      .set(asUs)
      .send({ ...release(), size: 301 })
      .expect(400);
    await http
      .post('/gleamshelf/updates/releases')
      .set(asUs)
      .send({
        ...release(),
        size: 60 * 1024 * 1024,
        parts: [{ sha256: hex('b'), size: 60 * 1024 * 1024 }],
      })
      .expect(400);
    await http
      .post('/gleamshelf/updates/releases')
      .set(asUs)
      .send({ ...release(), tag: 'latest' })
      .expect(400);
  });

  it('publishes a release only once every part is uploaded whole, then offers it with links', async () => {
    const start = await http
      .post('/gleamshelf/updates/releases')
      .set(asUs)
      .send(release())
      .expect(201);
    expect(start.body.uploads.map((u: { path: string }) => u.path)).toEqual([
      `${TAG}/part-1`,
      `${TAG}/part-2`,
    ]);
    expect(start.body.uploads[0].url).toBe(
      `https://proj.supabase.co/storage/v1/object/upload/sign/gleamshelf-releases/${TAG}/part-1?token=up`,
    );

    uploaded.set(`${TAG}/part-1`, 200);
    uploaded.set(`${TAG}/part-2`, 99); // cut short
    const early = await http
      .post(`/gleamshelf/updates/releases/${TAG}/publish`)
      .set(asUs)
      .expect(400);
    expect(early.body.message ?? early.text).toContain(`${TAG}/part-2`);
    let latest = await http
      .get('/gleamshelf/updates/latest')
      .set({ Authorization: `Bearer ${key}` });
    expect(latest.body).toEqual({ tag: null });

    uploaded.set(`${TAG}/part-2`, 100);
    await http.post(`/gleamshelf/updates/releases/${TAG}/publish`).set(asUs).expect(200);
    latest = await http
      .get('/gleamshelf/updates/latest')
      .set({ Authorization: `Bearer ${key}` })
      .expect(200);
    expect(latest.body).toEqual({
      tag: TAG,
      sha256: hex('a'),
      size: 300,
      notes: 'Soft backgrounds and the photo checker.',
      parts: [
        {
          url: `https://proj.supabase.co/storage/v1/object/sign/gleamshelf-releases/${TAG}/part-1?token=down`,
          sha256: hex('b'),
          size: 200,
        },
        {
          url: `https://proj.supabase.co/storage/v1/object/sign/gleamshelf-releases/${TAG}/part-2?token=down`,
          sha256: hex('c'),
          size: 100,
        },
      ],
    });
    // a published release is not replaced: a new build has a new tag
    await http.post('/gleamshelf/updates/releases').set(asUs).send(release()).expect(409);
  });

  it('offers the newest release, and the one before when the newest is withdrawn', async () => {
    await http.post('/gleamshelf/updates/releases').set(asUs).send(release(NEWER)).expect(201);
    uploaded.set(`${NEWER}/part-1`, 200);
    uploaded.set(`${NEWER}/part-2`, 100);
    await http.post(`/gleamshelf/updates/releases/${NEWER}/publish`).set(asUs).expect(200);
    const auth = { Authorization: `Bearer ${key}` };
    expect((await http.get('/gleamshelf/updates/latest').set(auth)).body.tag).toBe(NEWER);
    await http.post(`/gleamshelf/updates/releases/${NEWER}/withdraw`).set(asUs).expect(200);
    expect((await http.get('/gleamshelf/updates/latest').set(auth)).body.tag).toBe(TAG);
  });

  it('stops answering a revoked key', async () => {
    const [{ id }] = (await http.get('/gleamshelf/updates/keys').set(asUs)).body;
    await http.delete(`/gleamshelf/updates/keys/${id}`).set(asUs).expect(200);
    await http
      .get('/gleamshelf/updates/latest')
      .set({ Authorization: `Bearer ${key}` })
      .expect(401);
  });
});
