import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ModelFiles } from '../../src/modules/admin/model-jobs/model-files.js';
import { seedProduct } from '../support/harness.js';
import { ORIGIN, startShop } from '../support/shop.js';

/**
 * 3D model jobs, both sides: staff (start, read, generate, cancel, retry) and a fake photo computer (claim, progress, thumbs, sources,
 * upload, result, fail). The shop runs as on a developer's computer without Supabase: small copies and the model file land in a local
 * upload folder, and the model file goes up through the local signed upload address, as `npm run worker` against a local shop would.
 */
const uploads = mkdtempSync(join(tmpdir(), 'model-jobs-'));
process.env.LOCAL_UPLOAD_DIR = uploads;
const shop = await startShop();
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
afterAll(async () => {
  await shop.close();
  rmSync(uploads, { recursive: true, force: true });
});
const { http, owner, staff, shopper, pglite } = shop;
const asStaff = { Authorization: staff.auth };

const pid = (n: number) => n.toString(16).padStart(16, '0');
const jpeg = (px: number) =>
  sharp({ create: { width: px, height: px, channels: 3, background: { r: 200, g: 200, b: 200 } } })
    .jpeg({ quality: 70 })
    .toBuffer();
const GLB = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(2044, 7)]);
const GLB_SHA = createHash('sha256').update(GLB).digest('hex');
const LABEL =
  'Made by AI, guided by 1 photo from maker.example (the front). The back and sides are the AI’s guess. No part of it is a photograph.';

type Job = {
  id: string;
  productId: string;
  status: string;
  progress: number | null;
  step: string | null;
  error: string | null;
  sources: {
    photos: { id: string; thumbUrl: string }[];
    ready: boolean;
    confirm: string | null;
    engines: { id: string; wouldSay: string | null }[];
  } | null;
  request: { photoIds: string[]; engine: string; confirmed: boolean } | null;
  model: {
    url: string;
    label: string;
    bytes: number;
    laid: { front: boolean; back: boolean } | null;
    onProduct: boolean;
  } | null;
};
type Claimed = {
  id: string;
  phase: 'find' | 'make';
  product: Record<string, unknown> & { photoUrls: string[] };
  make: {
    photoIds: string[];
    engine: string;
    heightMm: number | null;
    confirmed: boolean;
    photos: { id: string; address: string | null; from: string }[];
  } | null;
};

const start = (id = 'FIG1') => http.post(`/admin/products/${id}/model-job`).set(asStaff);
const read = async (id = 'FIG1') =>
  (await http.get(`/admin/products/${id}/model-job`).set(asStaff).expect(200)).body
    .job as Job | null;
const generate = (jobId: string, body: unknown) =>
  http
    .post(`/admin/model-jobs/${jobId}/generate`)
    .set(asStaff)
    .send(body as object);

/** A paired photo computer. */
async function photoComputer(label = 'Studio Mac') {
  const code = (await http.post('/admin/imports/pairing').set({ Authorization: owner.auth })).body
    .code as string;
  const token = (await http.post('/gleamshelf/pair').send({ code, label })).body.token as string;
  const as = { Authorization: `Bearer ${token}` };
  const at = (id: string, what: string) => `/gleamshelf/model-jobs/${id}/${what}`;
  return {
    as,
    claim: async (features = ['photo', 'model3d']) =>
      (await http.post('/gleamshelf/model-jobs/claim').set(as).send({ features }).expect(200)).body
        .job as Claimed | null,
    progress: (id: string, progress: number, step = 'Reading photo 1 of 2') =>
      http.post(at(id, 'progress')).set(as).send({ progress, step }),
    thumb: async (id: string, photoId: string, px = 256, type = 'image/jpeg') =>
      http
        .post(at(id, 'thumb'))
        .set(as)
        .field('photoId', photoId)
        .attach('thumb', await jpeg(px), { filename: 't.jpg', contentType: type }),
    thumbOk: async (id: string, photoId: string) => {
      const res = await http
        .post(at(id, 'thumb'))
        .set(as)
        .field('photoId', photoId)
        .attach('thumb', await jpeg(256), { filename: 't.jpg', contentType: 'image/jpeg' });
      expect(res.status, res.body.error).toBe(200);
      return res.body.thumbUrl as string;
    },
    sources: (id: string, body: unknown) =>
      http
        .post(at(id, 'sources'))
        .set(as)
        .send(body as object),
    upload: (id: string, bytes = GLB.length, sha256 = GLB_SHA) =>
      http.post(at(id, 'upload')).set(as).send({ bytes, sha256 }),
    result: (id: string, over: Record<string, unknown> = {}) =>
      http
        .post(at(id, 'result'))
        .set(as)
        .send({
          label: LABEL,
          engine: 'single',
          photoIds: [pid(1)],
          heightMm: 180,
          seconds: 95,
          bytes: GLB.length,
          sha256: GLB_SHA,
          ...over,
        }),
    fail: (id: string, error = 'The 3D engine ran out of memory.') =>
      http.post(at(id, 'fail')).set(as).send({ error }),
  };
}
type PhotoComputer = Awaited<ReturnType<typeof photoComputer>>;

const photo = (n: number, thumbUrl: string, over: Record<string, unknown> = {}) => ({
  id: pid(n),
  thumbUrl,
  address: `https://maker.example/items/${n}.jpg`,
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
const found = (thumbs: string[], over: Record<string, unknown> = {}) => ({
  photos: [
    photo(1, thumbs[0]),
    photo(2, thumbs[1]),
    photo(3, thumbs[2], {
      from: 'web',
      site: 'blog.example',
      address: 'https://blog.example/3.jpg',
      usable: false,
      why: 'a scene, not a plain backdrop',
    }),
  ],
  ready: true,
  chosen: [pid(1), pid(2)],
  missing: [],
  notes: ['1 of 4 photos could not be fetched'],
  wouldSay:
    'Made by AI, guided by 2 photos from maker.example (1 of the front side, 1 of the back). No part of it is a photograph.',
  engines: [
    { id: 'single', name: 'One photo', photos: 1, ready: true, why: null },
    {
      id: 'multi',
      name: 'Several photos',
      photos: 4,
      ready: false,
      why: 'needs a bigger graphics card',
    },
  ],
  heightMm: 180,
  heightFrom: '全高約180mm',
  ...over,
});

/** Takes a queued job through finding: progress, three small copies, then what it found (`over` may be worked out from the copies). */
async function find(
  pc: PhotoComputer,
  over: Record<string, unknown> | ((thumbs: string[]) => Record<string, unknown>) = {},
) {
  const job = (await pc.claim())!;
  expect(job.phase).toBe('find');
  await pc.progress(job.id, 30).expect(200);
  const thumbs: string[] = [];
  for (const n of [1, 2, 3]) thumbs.push(await pc.thumbOk(job.id, pid(n)));
  await pc
    .sources(job.id, found(thumbs, typeof over === 'function' ? over(thumbs) : over))
    .expect(200);
  return { job, thumbs };
}

/** Puts the file where the upload answer says, through the local signed address. */
function put(uploadUrl: string, bytes = GLB) {
  const u = new URL(uploadUrl);
  return http
    .put(u.pathname + u.search)
    .set('Content-Type', 'model/gltf-binary')
    .send(bytes);
}

const onPage = async (id = 'FIG1') =>
  (await http.get(`/square/catalog/${id}`).expect(200)).body.item as { model?: unknown };

let pc: PhotoComputer;

describe('3D model jobs', () => {
  it('refuses to start without a photo computer paired, in plain words', async () => {
    const res = await start().expect(409);
    expect(res.body.error).toMatch(/No photo computer is paired/);
    expect(await read()).toBeNull();
  });

  it('keeps every route to staff and the paired photo computer', async () => {
    pc = await photoComputer();
    const id = '00000000-0000-4000-8000-000000000000';
    await http.post('/admin/products/FIG1/model-job').expect(401);
    await http
      .post('/admin/products/FIG1/model-job')
      .set({ Authorization: shopper.auth })
      .expect(403);
    await http
      .get('/admin/products/FIG1/model-job')
      .set({ Authorization: shopper.auth })
      .expect(403);
    for (const what of ['generate', 'cancel', 'retry', 'use']) {
      await http.post(`/admin/model-jobs/${id}/${what}`).expect(401);
      await http
        .post(`/admin/model-jobs/${id}/${what}`)
        .set({ Authorization: shopper.auth })
        .expect(403);
    }
    const wrong = { Authorization: 'Bearer gs_not-a-token' };
    await http
      .post('/gleamshelf/model-jobs/claim')
      .send({ features: ['model3d'] })
      .expect(401);
    await http
      .post('/gleamshelf/model-jobs/claim')
      .set(wrong)
      .send({ features: ['model3d'] })
      .expect(401);
    await http
      .post('/gleamshelf/model-jobs/claim')
      .set({ Authorization: shopper.auth })
      .send({ features: ['model3d'] })
      .expect(401);
    for (const what of ['progress', 'thumb', 'sources', 'upload', 'result', 'fail'])
      await http.post(`/gleamshelf/model-jobs/${id}/${what}`).set(wrong).send({}).expect(401);
  });

  it('queues a job, and Start again returns the same working job', async () => {
    const first = await start().expect(200);
    expect(first.body).toMatchObject({
      success: true,
      job: { productId: 'FIG1', status: 'queued', sources: null, model: null },
    });
    const again = await start().expect(200);
    expect(again.body.job.id).toBe(first.body.job.id);
    await start('NOPE').expect(404);
  });

  it('gives no job to a photo computer that cannot make models', async () => {
    expect(await pc.claim(['photo', 'listing'])).toBeNull();
  });

  it('finds photos: the claimed job carries the product from the catalog, main photo first', async () => {
    const job = (await pc.claim())!;
    expect(job).toMatchObject({
      phase: 'find',
      make: null,
      product: {
        id: 'FIG1',
        name: 'Rem 1/7 Scale Figure',
        jan: '4580000000001',
        series: 'Re:Zero',
        photoUrls: ['https://img/fig1.jpg'],
      },
    });
    expect(job.product).toHaveProperty('character');
    expect(job.product).toHaveProperty('maker');
    expect(job.product).toHaveProperty('productLine');
    expect(job.product).toHaveProperty('productType');
    // no second photo computer gets the same job
    expect(await pc.claim()).toBeNull();

    await pc.progress(job.id, 20, 'Looking on the maker’s page').expect(200);
    expect(await read()).toMatchObject({
      status: 'finding',
      progress: 20,
      step: 'Looking on the maker’s page',
    });
    await pc.progress(job.id, 120).expect(200);
    expect((await read())!.progress).toBe(100);

    // small copies: JPEG, at most 512 px and 300 KB
    const big = await pc.thumb(job.id, pid(1), 600);
    expect(big.status).toBe(400);
    expect(big.body.error).toMatch(/512 px/);
    const png = await pc.thumb(job.id, pid(1), 256, 'image/png');
    expect(png.body.error).toMatch(/JPEG/);
    const badId = await pc.thumb(job.id, 'not-an-id');
    expect(badId.body.error).toMatch(/sha256/);
    const thumbs: string[] = [];
    for (const n of [1, 2, 3, 4]) {
      const url = await pc.thumbOk(job.id, pid(n));
      expect(url).toMatch(/\/uploads\/model-jobs\//);
      thumbs.push(url);
    }
    await http.get(new URL(thumbs[0]).pathname).expect(200);

    // a photo with no small copy of this job is refused
    const stray = await pc.sources(
      job.id,
      found([thumbs[0], thumbs[1], 'https://elsewhere/3.jpg']),
    );
    expect(stray.status).toBe(400);
    expect(stray.body.error).toMatch(/thumb route/);

    await pc.sources(job.id, found(thumbs)).expect(200);
    const seen = (await read())!;
    expect(seen).toMatchObject({ status: 'found', progress: null, step: null, request: null });
    expect(seen.sources).toMatchObject({ ready: true, heightMm: 180, heightFrom: '全高約180mm' });
    expect(seen.sources!.photos.map((p) => p.id)).toEqual([pid(1), pid(2), pid(3)]);
    // the fourth small copy, left out of the list, is gone
    await http.get(new URL(thumbs[3]).pathname).expect(404);
    // the job is no longer this photo computer's
    await pc.progress(job.id, 50).expect(409);
  });

  it('refuses a Generate that does not fit what was found', async () => {
    const job = (await read())!;
    const cases: [unknown, RegExp][] = [
      [{ photoIds: [pid(1)], engine: 'magic' }, /single, multi/],
      [{ photoIds: [pid(1), pid(2)], engine: 'multi' }, /not ready.*bigger graphics card/],
      [{ photoIds: [pid(2), pid(1)], engine: 'single' }, /photo of the front first/],
      [{ photoIds: [pid(1), pid(2), pid(3)], engine: 'single' }, /1 photo of the back/],
      [{ photoIds: [pid(3)], engine: 'single' }, /cannot be used: a scene/],
      [{ photoIds: [pid(9)], engine: 'single' }, /not one of the photos/],
      [{ photoIds: [pid(1)], engine: 'single', heightMm: 4 }, /5 to 3000/],
      [{ photoIds: [pid(1)], engine: 'single', heightMm: 3001 }, /5 to 3000/],
    ];
    for (const [body, message] of cases) {
      const res = await generate(job.id, body).expect(400);
      expect(res.body.error).toMatch(message);
    }
    expect((await read())!.status).toBe('found');
  });

  it('makes the model: claim, upload through the signed address, result; the model is the product’s, hidden', async () => {
    const before = (await read())!;
    const res = await generate(before.id, {
      photoIds: [pid(1)],
      engine: 'single',
      heightMm: 180,
    }).expect(200);
    expect(res.body.job).toMatchObject({
      status: 'make_queued',
      request: { photoIds: [pid(1)], engine: 'single', heightMm: 180, confirmed: false },
    });
    await generate(before.id, { photoIds: [pid(1)], engine: 'single' }).expect(409);

    const job = (await pc.claim())!;
    expect(job).toMatchObject({
      id: before.id,
      phase: 'make',
      make: {
        photoIds: [pid(1)],
        engine: 'single',
        heightMm: 180,
        confirmed: false,
        photos: [{ id: pid(1), address: 'https://maker.example/items/1.jpg', from: 'maker' }],
      },
    });
    await pc.progress(job.id, 40, 'Making the shape').expect(200);
    expect(await read()).toMatchObject({ status: 'making', progress: 40 });

    // a result before any upload, and uploads that are too big or not described right
    expect(
      (await pc.result(job.id, { url: 'https://files.example/a.glb' }).expect(409)).body.error,
    ).toMatch(/upload address first/);
    expect((await pc.upload(job.id, 31 * 1024 * 1024).expect(413)).body.error).toMatch(/30 MB/);
    await pc.upload(job.id, GLB.length, 'nothex').expect(400);

    const up = (await pc.upload(job.id).expect(200)).body;
    expect(up).toMatchObject({
      success: true,
      method: 'PUT',
      headers: { 'Content-Type': 'model/gltf-binary' },
    });
    expect(up.url).toMatch(
      new RegExp(
        `^http://localhost:\\d+/uploads/product-models/${job.id}/${GLB_SHA.slice(0, 16)}\\.glb$`,
      ),
    );

    // the file is not there yet
    expect((await pc.result(job.id, { url: up.url }).expect(409)).body.error).toMatch(
      /not in storage/,
    );
    // a forged or changed address writes nothing
    const u = new URL(up.uploadUrl);
    await http
      .put(u.pathname + u.search.replace(/sig=[0-9a-f]+/, `sig=${'0'.repeat(64)}`))
      .send(GLB)
      .expect(404);
    // a file of the wrong size
    await put(up.uploadUrl, GLB.subarray(0, 1000)).expect(200);
    const wrong = await pc.result(job.id, { url: up.url }).expect(409);
    expect(wrong.body.error).toMatch(/1000 bytes, not the 2048/);
    // bytes of the right size that are not a GLB
    await put(up.uploadUrl, Buffer.alloc(GLB.length, 7)).expect(200);
    expect((await pc.result(job.id, { url: up.url }).expect(409)).body.error).toMatch(
      /not a GLB file/,
    );
    // the right file, then a result for another address or file
    await put(up.uploadUrl).expect(200);
    expect(
      (await pc.result(job.id, { url: 'https://files.example/x.glb' }).expect(400)).body.error,
    ).toMatch(/must be http/);
    expect((await pc.result(job.id, { url: up.url, bytes: 999 }).expect(409)).body.error).toMatch(
      /not the file/,
    );
    expect((await pc.result(job.id, { url: up.url, label: 'AI' }).expect(400)).body.error).toMatch(
      /10 to 300/,
    );

    await pc.result(job.id, { url: up.url }).expect(200);
    const made = (await read())!;
    expect(made).toMatchObject({
      status: 'made',
      progress: null,
      model: { url: up.url, label: LABEL, bytes: GLB.length, laid: null, onProduct: true },
    });
    // a website on this computer can load the file
    const file = await http.get(new URL(up.url).pathname).set('Origin', ORIGIN).expect(200);
    expect(file.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(Number(file.headers['content-length'])).toBe(GLB.length);

    const model = await http.get('/admin/products/FIG1/model').set(asStaff).expect(200);
    expect(model.body.model).toMatchObject({
      url: up.url,
      kind: 'ai',
      label: LABEL,
      heightMm: 180,
      hidden: true,
    });
    // not on the website until a person shows it
    expect((await onPage()).model).toBeUndefined();
    await http
      .put('/admin/products/FIG1/model')
      .set(asStaff)
      .send({ ...model.body.model, hidden: false })
      .expect(200);
    expect((await onPage()).model).toMatchObject({ url: up.url, kind: 'ai', label: LABEL });

    // a made job cannot be cancelled or retried; it is no longer the photo computer's
    await http.post(`/admin/model-jobs/${made.id}/cancel`).set(asStaff).expect(409);
    await http.post(`/admin/model-jobs/${made.id}/retry`).set(asStaff).expect(409);
    await pc.fail(job.id).expect(409);
  });

  it('starts again on a made product with a new job, keeping the shown model and deleting the old small copies', async () => {
    const old = (await read())!;
    const res = await start().expect(200);
    expect(res.body.job).toMatchObject({ status: 'queued', sources: null });
    expect(res.body.job.id).not.toBe(old.id);
    for (const p of old.sources!.photos) await http.get(new URL(p.thumbUrl).pathname).expect(404);
    expect((await onPage()).model).toMatchObject({ kind: 'ai' });
    // the file of the model the product shows is kept
    await http.get(new URL(old.model!.url).pathname).expect(200);
  });

  it('cancels: the photo computer’s later reports are refused; the small copies stay until Start replaces the job', async () => {
    const { job, thumbs } = await find(pc);
    const cancelled = await http
      .post(`/admin/model-jobs/${job.id}/cancel`)
      .set(asStaff)
      .expect(200);
    expect(cancelled.body.job.status).toBe('cancelled');
    // what was found can still be looked at
    const shown = cancelled.body.job.sources.photos as { thumbUrl: string }[];
    expect(shown).toHaveLength(3);
    for (const p of shown) await http.get(new URL(p.thumbUrl).pathname).expect(200);
    await http.post(`/admin/model-jobs/${job.id}/cancel`).set(asStaff).expect(409);
    await generate(job.id, { photoIds: [pid(1)], engine: 'single' }).expect(409);

    // cancelling a job the photo computer is making
    await start().expect(200);
    for (const t of thumbs) await http.get(new URL(t).pathname).expect(404);
    const again = await find(pc);
    await generate(again.job.id, { photoIds: [pid(1)], engine: 'single' }).expect(200);
    const making = (await pc.claim())!;
    await http.post(`/admin/model-jobs/${making.id}/cancel`).set(asStaff).expect(200);
    await pc.progress(making.id, 60).expect(409);
    await pc.upload(making.id).expect(409);
    expect(await pc.claim()).toBeNull();
  });

  it('retries a failure in the phase it failed in, and the third failure is final', async () => {
    await start().expect(200);
    // finding fails twice (back in the queue each time), then a third time: failed
    for (const n of [1, 2]) {
      const job = (await pc.claim())!;
      await pc.fail(job.id, `No photos found (try ${n}).`).expect(200);
      expect(await read()).toMatchObject({
        status: 'queued',
        error: `No photos found (try ${n}).`,
      });
    }
    const third = (await pc.claim())!;
    await pc.fail(third.id, 'The web search is down.').expect(200);
    expect(await read()).toMatchObject({ status: 'failed', error: 'The web search is down.' });
    expect(await pc.claim()).toBeNull();
    await generate(third.id, { photoIds: [pid(1)], engine: 'single' }).expect(409);

    // retry while finding: back to queued
    expect(
      (await http.post(`/admin/model-jobs/${third.id}/retry`).set(asStaff).expect(200)).body.job,
    ).toMatchObject({
      status: 'queued',
      error: null,
    });
    await http.post(`/admin/model-jobs/${third.id}/retry`).set(asStaff).expect(409);
    await find(pc);
    await generate(third.id, { photoIds: [pid(1)], engine: 'single' }).expect(200);
    for (let n = 0; n < 3; n++) {
      const job = (await pc.claim())!;
      expect(job.phase).toBe('make');
      await pc.fail(job.id).expect(200);
    }
    expect(await read()).toMatchObject({
      status: 'failed',
      error: 'The 3D engine ran out of memory.',
    });
    // retry after failing while making: making again, with the same request
    const retried = await http.post(`/admin/model-jobs/${third.id}/retry`).set(asStaff).expect(200);
    expect(retried.body.job).toMatchObject({
      status: 'make_queued',
      request: { engine: 'single' },
    });
    expect((await pc.claim())!.phase).toBe('make');
  });

  it('puts a job whose lease ran out back in the queue, and the third time fails it', async () => {
    const expire = () =>
      pglite.query(
        "update public.model_jobs set lease_until = now() - interval '1 minute' where square_item_id = 'FIG1'",
      );
    // the job is 'making' (claimed at the end of the last test, attempt 1)
    await expire();
    const second = (await pc.claim())!;
    expect(second.phase).toBe('make');
    await expire();
    const third = (await pc.claim())!;
    expect(third.phase).toBe('make');
    await expire();
    expect(await pc.claim()).toBeNull();
    expect(await read()).toMatchObject({
      status: 'failed',
      error: 'The photo computer stopped answering three times.',
    });
  });

  it('wakes a waiting photo computer when a job is queued', async () => {
    const answered = http
      .get('/gleamshelf/wait?seconds=20')
      .set(pc.as)
      .then((r) => ({ body: r.body as { work: boolean } }));
    await new Promise((r) => setTimeout(r, 300));
    await start('PRZ1').expect(200);
    expect((await answered).body.work).toBe(true);
  });

  it('refuses Generate and Retry once no photo computer is paired', async () => {
    const tokens = await pglite.query<{ id: string }>('select id from public.import_tokens');
    for (const t of tokens.rows)
      await http
        .delete(`/admin/imports/connections/${t.id}`)
        .set({ Authorization: owner.auth })
        .expect(200);
    const failed = (await read())!;
    const res = await http.post(`/admin/model-jobs/${failed.id}/retry`).set(asStaff).expect(409);
    expect(res.body.error).toMatch(/No photo computer is paired/);
    await start('CHB1').expect(409);
    // reading and cancelling still work
    expect((await read('PRZ1'))!.status).toBe('queued');
  });
});

describe('3D model jobs: races, files and limits', () => {
  let pc2: PhotoComputer;
  const cancel = (jobId: string) => http.post(`/admin/model-jobs/${jobId}/cancel`).set(asStaff);
  const staffModel = async (id: string) =>
    (await http.get(`/admin/products/${id}/model`).set(asStaff).expect(200)).body.model as {
      url: string;
    } | null;
  /** Start, find, Generate with one photo, and claim it to make. */
  async function toMaking(product: string) {
    await start(product).expect(200);
    const { job } = await find(pc2);
    await generate(job.id, { photoIds: [pid(1)], engine: 'single' }).expect(200);
    const making = (await pc2.claim())!;
    expect(making).toMatchObject({ id: job.id, phase: 'make' });
    return making;
  }

  it('leaves the product’s model alone when staff cancel while the result is being checked', async () => {
    pc2 = await photoComputer('Second Mac');
    // the job queued for PRZ1 by an earlier test is out of the way
    await cancel((await read('PRZ1'))!.id).expect(200);
    const job = await toMaking('OLD1');
    const up = (await pc2.upload(job.id).expect(200)).body;
    await put(up.uploadUrl).expect(200);
    const files = shop.app.get(ModelFiles);
    const size = files.size.bind(files);
    const spy = vi.spyOn(files, 'size').mockImplementationOnce(async (path: string) => {
      await cancel(job.id).expect(200);
      return size(path);
    });
    await pc2.result(job.id, { url: up.url }).expect(409);
    spy.mockRestore();
    expect((await read('OLD1'))!.status).toBe('cancelled');
    expect(await staffModel('OLD1')).toBeNull();
  });

  it('deletes model files nothing uses: a replaced upload, a cancelled make, a retried or replaced failure', async () => {
    const other = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(1020, 9)]);
    const otherSha = createHash('sha256').update(other).digest('hex');
    const gone = async (url: string) => http.get(new URL(url).pathname).expect(404);
    const kept = async (url: string) => http.get(new URL(url).pathname).expect(200);
    /** Fails the claimed make, and twice more after claiming it again: the job is failed. */
    const failMake = async (jobId: string) => {
      await pc2.fail(jobId).expect(200);
      for (const _ of [1, 2]) {
        expect((await pc2.claim())!.id).toBe(jobId);
        await pc2.fail(jobId).expect(200);
      }
      expect((await read('BDG1'))!.status).toBe('failed');
    };

    // a second upload address for another file: the first file is deleted, and its address takes nothing more
    const job = await toMaking('BDG1');
    const first = (await pc2.upload(job.id).expect(200)).body;
    await put(first.uploadUrl).expect(200);
    const second = (await pc2.upload(job.id, other.length, otherSha).expect(200)).body;
    await gone(first.url);
    await put(first.uploadUrl).expect(404);
    await put(second.uploadUrl, other).expect(200);
    await kept(second.url);

    // cancelled while making: the file is deleted, and its address takes nothing more
    await cancel(job.id).expect(200);
    await gone(second.url);
    await put(second.uploadUrl, other).expect(404);

    // a make that failed three times: Retry deletes its file
    const again = await toMaking('BDG1');
    const third = (await pc2.upload(again.id).expect(200)).body;
    await put(third.uploadUrl).expect(200);
    await failMake(again.id);
    await kept(third.url);
    await http.post(`/admin/model-jobs/${again.id}/retry`).set(asStaff).expect(200);
    await gone(third.url);

    // a failed make that Start replaces: its file is deleted
    expect((await pc2.claim())!.id).toBe(again.id);
    const fourth = (await pc2.upload(again.id, other.length, otherSha).expect(200)).body;
    await put(fourth.uploadUrl, other).expect(200);
    await failMake(again.id);
    await start('BDG1').expect(200);
    await gone(fourth.url);
    expect(await staffModel('BDG1')).toBeNull();
  });

  it('keeps at most 28 small copies for one job', async () => {
    // the job Start queued for BDG1 in the test above
    const job = (await pc2.claim())!;
    expect(job).toMatchObject({ phase: 'find' });
    for (let n = 1; n <= 28; n++) await pc2.thumbOk(job.id, pid(n));
    const more = await pc2.thumb(job.id, pid(29));
    expect(more.status).toBe(409);
    expect(more.body.error).toMatch(/at most 28 small copies/);
    // the same photo sent again still replaces its copy
    await pc2.thumbOk(job.id, pid(5));
    const kept = await pglite.query<{ n: number }>(
      'select count(*)::int as n from public.model_jobs, jsonb_object_keys(thumbs) where id = $1',
      [job.id],
    );
    expect(kept.rows[0].n).toBe(28);
  });
});

describe('3D model jobs: a shown model is kept, the tick, and the back photo (contract amendments A1 to A3)', () => {
  let pc3: PhotoComputer;
  const BOX = {
    url: 'https://files.example/box-model.glb',
    kind: 'box',
    label: 'Built from photos of the box’s faces.',
    heightMm: 200,
    posterUrl: null,
  };
  const ONE_SKIN =
    'Shape made by AI from 1 photo from maker.example. The front and the back are that site’s photos laid over the shape; the sides are the AI’s guess. It is not a 3D scan.';
  const CONFIRM =
    'These photos are from a shop’s page (ninoma.com), matched by its title. Tick to say they show this exact product.';
  const use = (jobId: string, body: unknown = {}) =>
    http
      .post(`/admin/model-jobs/${jobId}/use`)
      .set(asStaff)
      .send(body as object);
  const staffModel = async (id: string) =>
    (await http.get(`/admin/products/${id}/model`).set(asStaff).expect(200)).body.model as {
      url: string;
      kind: string;
      label: string;
      hidden: boolean;
    } | null;
  const setModel = (id: string, hidden: boolean) =>
    http
      .put(`/admin/products/${id}/model`)
      .set(asStaff)
      .send({ ...BOX, hidden })
      .expect(200);
  const fileThere = (url: string) => http.get(new URL(url).pathname);

  /** Start, find, Generate, claim, upload and report: a made job of the product, and the claimed job the photo computer was given. */
  async function make(
    product: string,
    o: {
      photoIds?: string[];
      laid?: unknown;
      generate?: Record<string, unknown>;
      sources?: Parameters<typeof find>[1];
    } = {},
  ) {
    const photoIds = o.photoIds ?? [pid(1)];
    await start(product).expect(200);
    const { job } = await find(pc3, o.sources ?? {});
    const asked = await generate(job.id, { photoIds, engine: 'single', ...o.generate });
    expect(asked.status, asked.body.error).toBe(200);
    const claimed = (await pc3.claim())!;
    expect(claimed).toMatchObject({ id: job.id, phase: 'make' });
    const up = (await pc3.upload(job.id).expect(200)).body as { uploadUrl: string; url: string };
    await put(up.uploadUrl).expect(200);
    await pc3
      .result(job.id, {
        url: up.url,
        photoIds,
        label: ONE_SKIN,
        ...(o.laid === undefined ? {} : { laid: o.laid }),
      })
      .expect(200);
    return { claimed, url: up.url, job: (await read(product))! };
  }

  it('keeps a shown box model at made; Use puts the new model on the product, shown unless asked hidden', async () => {
    pc3 = await photoComputer('Third Mac');
    for (const id of ['MDL1', 'MDL2', 'MDL3'])
      await seedProduct(pglite, {
        id,
        name: `Model test ${id}`,
        category: 'Keychains',
        priceCents: 1500,
      });
    await setModel('MDL1', false);

    const { job, url, claimed } = await make('MDL1', {
      photoIds: [pid(1), pid(2)],
      laid: { front: true, back: true },
    });
    // the photo computer was given the front then the back; no tick was needed
    expect(claimed.make).toMatchObject({ photoIds: [pid(1), pid(2)], confirmed: false });
    expect(job).toMatchObject({
      status: 'made',
      request: { photoIds: [pid(1), pid(2)], engine: 'single', confirmed: false },
      model: { url, label: ONE_SKIN, laid: { front: true, back: true }, onProduct: false },
    });
    // the box model shoppers see is exactly as it was
    expect(await staffModel('MDL1')).toMatchObject({ ...BOX, hidden: false });
    expect((await onPage('MDL1')).model).toMatchObject({ url: BOX.url, kind: 'box' });

    // refused: a hidden that is not true or false, a job that is not a job
    expect((await use(job.id, { hidden: 'no' }).expect(400)).body.error).toMatch(
      /"hidden" must be true or false/,
    );
    await use('00000000-0000-4000-8000-000000000000').expect(404);
    await use('not-a-uuid').expect(400);
    expect(await staffModel('MDL1')).toMatchObject({ url: BOX.url });

    // Use: the job's model replaces the box model and is shown
    const used = await use(job.id).expect(200);
    expect(used.body).toMatchObject({
      success: true,
      job: { id: job.id, status: 'made', model: { url, onProduct: true } },
    });
    expect(await staffModel('MDL1')).toMatchObject({
      url,
      kind: 'ai',
      label: ONE_SKIN,
      heightMm: 180,
      hidden: false,
    });
    expect((await onPage('MDL1')).model).toMatchObject({ url, kind: 'ai', label: ONE_SKIN });
    // Use with hidden: kept, not shown
    await use(job.id, { hidden: true }).expect(200);
    expect(await staffModel('MDL1')).toMatchObject({ url, hidden: true });
    expect((await onPage('MDL1')).model).toBeUndefined();
    await use(job.id, { hidden: false }).expect(200);
    expect((await read('MDL1'))!.model!.onProduct).toBe(true);
    // a model put back by hand is no longer this job's
    await setModel('MDL1', false);
    expect((await read('MDL1'))!.model!.onProduct).toBe(false);
    await use(job.id).expect(200);
  });

  it('writes the made model, hidden, when the product has no model or a hidden one', async () => {
    const none = await make('MDL2');
    expect(none.job.model).toMatchObject({ url: none.url, laid: null, onProduct: true });
    expect(await staffModel('MDL2')).toMatchObject({ url: none.url, kind: 'ai', hidden: true });

    await setModel('MDL3', true);
    const hidden = await make('MDL3', { laid: { front: true, back: false } });
    expect(hidden.job.model).toMatchObject({ laid: { front: true, back: false }, onProduct: true });
    expect(await staffModel('MDL3')).toMatchObject({
      url: hidden.url,
      kind: 'ai',
      label: ONE_SKIN,
      hidden: true,
    });
    expect((await onPage('MDL3')).model).toBeUndefined();
  });

  it('refuses Use for a job that is not made', async () => {
    await start('MDL2').expect(200);
    const queued = (await read('MDL2'))!;
    expect((await use(queued.id).expect(409)).body.error).toMatch(/Only a made model/);
    await find(pc3);
    await use(queued.id).expect(409); // found
    await generate(queued.id, { photoIds: [pid(1)], engine: 'single' }).expect(200);
    await use(queued.id).expect(409); // make_queued
    expect((await pc3.claim())!.id).toBe(queued.id);
    await use(queued.id).expect(409); // making
    await http.post(`/admin/model-jobs/${queued.id}/cancel`).set(asStaff).expect(200);
    await use(queued.id).expect(409); // cancelled
    // the made model of the replaced job is still the product's
    expect(await staffModel('MDL2')).toMatchObject({ kind: 'ai', hidden: true });
  });

  it('leaves the product unchanged when a cancel lands while the result is checked, and deletes that make’s file', async () => {
    const before = await staffModel('MDL3');
    await start('MDL3').expect(200);
    const { job } = await find(pc3);
    await generate(job.id, { photoIds: [pid(1)], engine: 'single' }).expect(200);
    expect((await pc3.claim())!.id).toBe(job.id);
    const up = (await pc3.upload(job.id).expect(200)).body as { uploadUrl: string; url: string };
    await put(up.uploadUrl).expect(200);
    const files = shop.app.get(ModelFiles);
    const size = files.size.bind(files);
    const spy = vi.spyOn(files, 'size').mockImplementationOnce(async (path: string) => {
      await http.post(`/admin/model-jobs/${job.id}/cancel`).set(asStaff).expect(200);
      return size(path);
    });
    await pc3.result(job.id, { url: up.url, label: ONE_SKIN }).expect(409);
    spy.mockRestore();
    expect((await read('MDL3'))!).toMatchObject({ status: 'cancelled', model: null });
    // the product's hidden model (which a made job would have replaced) is untouched
    expect(await staffModel('MDL3')).toEqual(before);
    await fileThere(up.url).expect(404);
  });

  it('deletes the file of a made model that is not on the product when Start replaces its job', async () => {
    // MDL1 shows the model of the job made in the first test
    const shown = (await read('MDL1'))!;
    expect(shown.model!.onProduct).toBe(true);
    const second = await make('MDL1');
    expect(second.job.model!.onProduct).toBe(false);
    expect(await staffModel('MDL1')).toMatchObject({ url: shown.model!.url, hidden: false });
    await fileThere(second.url).expect(200);
    await start('MDL1').expect(200);
    await fileThere(second.url).expect(404);
    // the shown model's file is kept
    await fileThere(shown.model!.url).expect(200);
    await http
      .post(`/admin/model-jobs/${(await read('MDL1'))!.id}/cancel`)
      .set(asStaff)
      .expect(200);
  });

  it('needs staff’s tick before Generate when the photos were matched by a shop page’s title, and passes it on', async () => {
    const engines = (found([]).engines as Record<string, unknown>[]).map((e) =>
      e.id === 'single' ? { ...e, wouldSay: ONE_SKIN } : e,
    );
    await start('MDL2').expect(200);
    const { job } = await find(pc3, { confirm: CONFIRM, engines });
    const seen = (await read('MDL2'))!;
    expect(seen.sources).toMatchObject({ ready: true, confirm: CONFIRM });
    expect(seen.sources!.engines).toEqual([
      expect.objectContaining({ id: 'single', wouldSay: ONE_SKIN }),
      expect.objectContaining({ id: 'multi', wouldSay: null }),
    ]);
    for (const confirmed of [undefined, false, null]) {
      const res = await generate(job.id, {
        photoIds: [pid(1)],
        engine: 'single',
        confirmed,
      }).expect(400);
      expect(res.body.error).toMatch(/Tick the box to say these photos show this exact product/);
    }
    expect((await read('MDL2'))!.status).toBe('found');
    const ok = await generate(job.id, {
      photoIds: [pid(1)],
      engine: 'single',
      confirmed: true,
    }).expect(200);
    expect(ok.body.job.request).toMatchObject({ confirmed: true });
    expect((await pc3.claim())!.make).toMatchObject({ photoIds: [pid(1)], confirmed: true });
    await http.post(`/admin/model-jobs/${job.id}/cancel`).set(asStaff).expect(200);
  });

  it('takes a front, or a front then one back, for a one-photo engine, and nothing else', async () => {
    await start('MDL2').expect(200);
    // photo 3 is a second, usable front
    const { job } = await find(pc3, (thumbs) => ({
      photos: [photo(1, thumbs[0]), photo(2, thumbs[1]), photo(3, thumbs[2], { side: 'front' })],
    }));
    const cases: [string[], RegExp][] = [
      [[pid(2)], /photo of the front first/],
      [[pid(2), pid(1)], /photo of the front first/],
      [[pid(1), pid(3)], /second photo for One photo must be a photo of the back/],
      [[pid(1), pid(2), pid(3)], /1 photo of the front; you may add 1 photo of the back/],
    ];
    for (const [photoIds, message] of cases) {
      const res = await generate(job.id, { photoIds, engine: 'single' }).expect(400);
      expect(res.body.error, photoIds.join(',')).toMatch(message);
    }
    await generate(job.id, { photoIds: [pid(3), pid(2)], engine: 'single' }).expect(200);
    expect((await read('MDL2'))!.request).toMatchObject({ photoIds: [pid(3), pid(2)] });
  });
});

describe('3D model jobs: the product’s page given by staff (contract amendment A4)', () => {
  let pc4: PhotoComputer;
  const REFUSED = "Give the full address of the product's page, starting with https://.";
  const RUNNING =
    'A 3D job is already running for this product. Cancel it first, then give the page.';
  const PAGE = 'https://www.goodsmile.com/en/product/12345/Item.html';
  const startWith = (id: string, body: unknown) =>
    http
      .post(`/admin/products/${id}/model-job`)
      .set(asStaff)
      .send(body as object);
  const claimed = async () => (await pc4.claim()) as (Claimed & { page: string | null }) | null;
  const pageOf = async (id: string) =>
    ((await read(id)) as (Job & { page: string | null }) | null)?.page;

  it('stores the page, returns it to staff and gives it to the photo computer', async () => {
    pc4 = await photoComputer('Fourth Mac');
    for (const id of ['PG1', 'PG2'])
      await seedProduct(pglite, {
        id,
        name: `Page test ${id}`,
        category: 'Keychains',
        priceCents: 1200,
      });
    // the jobs earlier tests left working would be claimed first
    await pglite.query(
      "update public.model_jobs set status = 'cancelled', lease_until = null, worker_id = null where status in ('queued', 'finding', 'make_queued', 'making')",
    );

    const res = await startWith('PG1', { page: `  ${PAGE}#details ` }).expect(200);
    expect(res.body.job).toMatchObject({ productId: 'PG1', status: 'queued', page: PAGE });
    expect(await pageOf('PG1')).toBe(PAGE);
    const job = (await claimed())!;
    expect(job).toMatchObject({ id: res.body.job.id, phase: 'find', page: PAGE });
    expect(job.product).toMatchObject({ id: 'PG1' });
  });

  it('refuses a page that is not a public https address, in plain words, and starts nothing', async () => {
    for (const page of [
      'http://www.goodsmile.com/item',
      'www.goodsmile.com/item',
      'https://localhost/item',
      'https://192.168.1.10/item',
      'https://shop.example:8443/item',
      'https://staff:secret@shop.example/item',
      '',
      42,
    ]) {
      const res = await startWith('PG2', { page }).expect(400);
      expect(res.body.error, String(page)).toBe(REFUSED);
    }
    expect(await read('PG2')).toBeNull();
    // a working job and a bad page: the page is what is wrong
    const res = await startWith('PG1', { page: 'not an address' }).expect(400);
    expect(res.body.error).toBe(REFUSED);
  });

  it('refuses a page while a job of the product is working; without a page, answers as before', async () => {
    const working = (await read('PG1'))!;
    expect(working.status).toBe('finding');
    for (const page of [PAGE, 'https://segaplaza.jp/prize/item/1']) {
      const res = await startWith('PG1', { page }).expect(409);
      expect(res.body.error).toBe(RUNNING);
    }
    for (const body of [{}, { page: null }]) {
      const again = await startWith('PG1', body).expect(200);
      expect(again.body.job).toMatchObject({ id: working.id, status: 'finding', page: PAGE });
    }
    // a queued job refuses a page too
    await start('PG2').expect(200);
    expect((await startWith('PG2', { page: PAGE }).expect(409)).body.error).toBe(RUNNING);
    expect(await pageOf('PG2')).toBeNull();
  });

  it('keeps the page through a retry, and in the make phase', async () => {
    const first = (await read('PG1'))!;
    await pc4.fail(first.id, 'The page could not be opened.').expect(200);
    for (let n = 0; n < 2; n++) {
      const job = (await claimed())!;
      // PG2's job (queued after PG1's) waits behind PG1's
      expect(job).toMatchObject({ id: first.id, page: PAGE });
      await pc4.fail(job.id, 'The page could not be opened.').expect(200);
    }
    expect(await read('PG1')).toMatchObject({ status: 'failed', page: PAGE });
    const retried = await http.post(`/admin/model-jobs/${first.id}/retry`).set(asStaff).expect(200);
    expect(retried.body.job).toMatchObject({ status: 'queued', page: PAGE });

    const { job } = await find(pc4);
    expect(job.id).toBe(first.id);
    expect((job as Claimed & { page: string | null }).page).toBe(PAGE);
    expect(await read('PG1')).toMatchObject({ status: 'found', page: PAGE });
    await generate(job.id, { photoIds: [pid(1)], engine: 'single' }).expect(200);
    const making = (await claimed())!;
    expect(making).toMatchObject({ id: job.id, phase: 'make', page: PAGE });
    await http.post(`/admin/model-jobs/${job.id}/cancel`).set(asStaff).expect(200);
  });

  it('starting again without a page clears it; with a page, the new job has the new page', async () => {
    const cancelled = (await read('PG1'))!;
    const plain = await start('PG1').expect(200);
    expect(plain.body.job.id).not.toBe(cancelled.id);
    expect(plain.body.job).toMatchObject({ status: 'queued', page: null });
    await http.post(`/admin/model-jobs/${plain.body.job.id}/cancel`).set(asStaff).expect(200);

    const other = 'https://segaplaza.jp/prize/item/1';
    const given = await startWith('PG1', { page: other }).expect(200);
    expect(given.body.job.id).not.toBe(plain.body.job.id);
    expect(given.body.job).toMatchObject({ status: 'queued', page: other });
    // PG2's job is first in the queue, and carries no page
    expect(await claimed()).toMatchObject({ product: { id: 'PG2' }, page: null });
    expect(await claimed()).toMatchObject({ product: { id: 'PG1' }, page: other });
  });
});
