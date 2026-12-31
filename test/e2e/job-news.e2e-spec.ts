import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { JobKind } from '../../src/modules/admin/job-news/job-news.js';
import { SquarePhotosService } from '../../src/modules/admin/products/square-photos.service.js';
import { createApp, createDatabase, mockFetch, signUp } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
const storage = mockFetch({
  'https://proj.supabase.co/storage/v1/object/product-images': () => [],
});
afterAll(() => {
  storage.restore();
  return shop.close();
});
const { http, owner, staff, shopper } = shop;
const asStaff = { Authorization: staff.auth };
vi.spyOn(shop.app.get(SquarePhotosService), 'list').mockImplementation(async (id: string) => ({
  shown: [{ id: `IMG_${id}`, url: `https://sq.example/${id}.jpg` }],
  hidden: [],
}));

const news = async (kind: JobKind, query: Record<string, number> = {}) =>
  (
    await http
      .get('/admin/job-news')
      .query({ kind, ...query })
      .set(asStaff)
      .expect(200)
  ).body.version as number;
/** How far the version moved while `change` ran. */
async function moved(kind: JobKind, change: () => PromiseLike<unknown>) {
  const before = await news(kind);
  await change();
  return (await news(kind)) - before;
}

const code = (await http.post('/admin/imports/pairing').set({ Authorization: owner.auth })).body
  .code as string;
const { token } = (await http.post('/gleamshelf/pair').send({ code, label: 'Gaming PC' })).body;
/** The photo computer's calls about one kind of job ("jobs" are photos). */
const computer = (jobs: 'jobs' | 'describe-jobs' | 'listing-jobs', feature: string) => {
  const as = { Authorization: `Bearer ${token}` };
  const post = (path: string) => http.post(`/gleamshelf/${jobs}/${path}`).set(as);
  return {
    claim: async () =>
      (
        await post('claim')
          .send({ features: [feature] })
          .expect(200)
      ).body.job as { id: string },
    progress: (id: string) => post(`${id}/progress`).send({ percent: 40, step: 'Looking' }),
    fail: (id: string) => post(`${id}/fail`).send({ error: 'the model crashed' }),
    result: (id: string) => post(`${id}/result`),
  };
};
const photos = computer('jobs', 'photo');
const descriptions = computer('describe-jobs', 'describe');
const listings = computer('listing-jobs', 'listing');

describe('news of the photo computer’s jobs', () => {
  it('is for staff only, and only for the lists there are', async () => {
    await http.get('/admin/job-news?kind=photos').expect(401);
    await http.get('/admin/job-news?kind=photos').set({ Authorization: shopper.auth }).expect(403);
    const res = await http.get('/admin/job-news?kind=orders').set(asStaff).expect(400);
    expect(res.body.error).toBe('kind must be one of: photos, descriptions, listings.');
    await http.get('/admin/job-news?kind=photos&seconds=900').set(asStaff).expect(400);
  });

  it('moves when photos are queued, reported on, finished or handled by staff', async () => {
    const queue = () =>
      http
        .post('/admin/photo-batches')
        .set(asStaff)
        .send({ productIds: ['FIG1', 'PRZ1'] })
        .expect(200);
    expect(await moved('photos', queue)).toBe(1);
    const job = await photos.claim();
    expect(await moved('photos', () => photos.progress(job.id).expect(200))).toBe(1);
    const send = () =>
      photos
        .result(job.id)
        .field('details', '{}')
        .attach('photo', Buffer.from('jpegbytes'), {
          filename: 'p.jpg',
          contentType: 'image/jpeg',
        })
        .expect(200);
    // a finished photo is told at once, also to a screen that asked not to hear of progress for 200 seconds
    const since = await news('photos');
    const told = news('photos', { since, quiet: 200 });
    await send();
    expect(await told).toBe(since + 1);
    const reject = () =>
      http.post(`/admin/photo-batches/photos/${job.id}/reject`).set(asStaff).expect(200);
    expect(await moved('photos', reject)).toBe(1);
  });

  it('is not moved by looking, claiming, a refused report or the other kind of job', async () => {
    const quiet = async () => {
      await http.get('/admin/photo-batches').set(asStaff).expect(200);
      const job = await photos.claim();
      await photos.fail('00000000-0000-4000-8000-000000000000').expect((r) => {
        expect(r.status).toBeGreaterThanOrEqual(400);
      });
      expect(await moved('descriptions', () => photos.progress(job.id).expect(200))).toBe(0);
    };
    // the one step is the accepted progress report
    expect(await moved('photos', quiet)).toBe(1);
  });

  it('holds progress back from a waiting screen, and tells it at once when the job fails', async () => {
    await http
      .post('/admin/describe-jobs')
      .set(asStaff)
      .send({ ids: ['FIG1'] })
      .expect(200);
    const job = await descriptions.claim();
    const since = await news('descriptions');
    let answer: number | null = null;
    // quiet for longer than the test may take: only news told at once ends this wait in time
    const waiting = news('descriptions', { since, quiet: 200 }).then((v) => (answer = v));
    await descriptions.progress(job.id).expect(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(answer).toBeNull();
    await descriptions.fail(job.id).expect(200);
    await waiting;
    expect(answer).toBe(since + 2);
  });

  it('moves for photos sent to become drafts, tells a finished one at once, and hears what became of its draft', async () => {
    const upload = () =>
      http
        .post('/admin/listing-jobs')
        .set(asStaff)
        .attach('photos', Buffer.from('jpegbytes'), {
          filename: 'box.jpg',
          contentType: 'image/jpeg',
        })
        .expect(200);
    expect(await moved('listings', upload)).toBe(1);
    // looking and claiming are not news
    const claim = async () => {
      await http.get('/admin/listing-jobs').set(asStaff).expect(200);
      return listings.claim();
    };
    const before = await news('listings');
    const job = await claim();
    expect(await news('listings')).toBe(before);
    expect(await moved('photos', () => listings.progress(job.id).expect(200))).toBe(0);
    expect(await news('listings')).toBe(before + 1);

    const since = await news('listings');
    const told = news('listings', { since, quiet: 200 });
    const sent = await listings
      .result(job.id)
      .field('draft', JSON.stringify({ sourceKey: 'job-news-0001', title: 'Rem Figure' }))
      .attach('photo', Buffer.from('jpegbytes'), { filename: 'p.jpg', contentType: 'image/jpeg' })
      .expect(200);
    expect(await told).toBe(since + 1);

    const reject = () =>
      http
        .post(`/admin/imports/${sent.body.draftId}/reject`)
        .set(asStaff)
        .send({ reason: null })
        .expect(200);
    expect(await moved('listings', reject)).toBe(1);

    // one the photo computer could not do is told at once too
    await upload();
    const second = await listings.claim();
    const from = await news('listings');
    const failed = news('listings', { since: from, quiet: 200 });
    await listings.fail(second.id).expect(200);
    expect(await failed).toBe(from + 1);
    // staff's own buttons: cancelling the photo that went back in line
    const cancel = () =>
      http.post(`/admin/listing-jobs/${second.id}/cancel`).set(asStaff).expect(200);
    expect(await moved('listings', cancel)).toBe(1);
  });

  it('sees the same requests when the API runs under a path prefix', async () => {
    const { pglite, driver } = await createDatabase();
    vi.stubEnv('API_PREFIX', '/api');
    const app = await createApp(driver);
    try {
      const helper = await signUp(pglite, 'prefix-helper@spinhobby.com', 'staff');
      const as = { Authorization: helper.auth };
      const api = request(app.getHttpServer());
      const version = async () =>
        (await api.get('/api/admin/job-news?kind=descriptions').set(as).expect(200)).body
          .version as number;
      const before = await version();
      await api.post('/api/admin/describe-jobs/cancel-queued').set(as).expect(200);
      expect(await version()).toBe(before + 1);
    } finally {
      vi.unstubAllEnvs();
      await app.close();
      await pglite.close();
    }
  });
});
