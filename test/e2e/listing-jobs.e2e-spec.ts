import { afterAll, describe, expect, it, vi } from 'vitest';
import { Db } from '../../src/database/db.service.js';
import { QuickAddService } from '../../src/modules/admin/products/quick-add.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
/** Our photo storage (Supabase) stands in: uploads and deletes succeed. */
const storage = mockFetch({
  'https://proj.supabase.co/storage/v1/object/product-images': () => [],
});
afterAll(() => {
  storage.restore();
  return shop.close();
});
const { http, owner, staff, shopper, pglite } = shop;
const asStaff = { Authorization: staff.auth };

const PHOTO = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);
const draft = (over: Record<string, unknown> = {}) => ({
  sourceKey: 'listing-source-0001',
  title: 'Murasame Kai Ni Figure (Kantai Collection)',
  description: 'A prize figure.',
  category: 'Bishoujo Figures',
  series: 'Kantai Collection',
  flags: [],
  sources: [],
  ...over,
});

/** A connected photo computer. */
async function worker(label = 'Gaming PC') {
  const code = (await http.post('/admin/imports/pairing').set({ Authorization: owner.auth })).body
    .code as string;
  const token = (await http.post('/gleamshelf/pair').send({ code, label })).body.token as string;
  const as = { Authorization: `Bearer ${token}` };
  return {
    as,
    /** What the worker asks first every round: the photo queue, which also hands over "Try search now". */
    claimPhoto: async (features: string[] = ['photo'], note?: string) =>
      (await http.post('/gleamshelf/jobs/claim').set(as).send({ features, note }).expect(200))
        .body as { success: boolean; job: unknown; retrySearch: boolean },
    claim: async (features: string[] = ['photo', 'listing'], note?: string) =>
      (
        await http
          .post('/gleamshelf/listing-jobs/claim')
          .set(as)
          .send({ features, note })
          .expect(200)
      ).body.job as {
        id: string;
        sourceUrl: string;
        fileName: string;
        options: Record<string, unknown>;
      } | null,
    submit: (
      id: string,
      d: unknown = draft(),
      details: unknown = { flags: [], seconds: 30 },
      clean = false,
    ) => {
      const r = http
        .post(`/gleamshelf/listing-jobs/${id}/result`)
        .set(as)
        .field('draft', JSON.stringify(d))
        .field('details', JSON.stringify(details))
        .attach('photo', PHOTO, { filename: 'p.jpg', contentType: 'image/jpeg' });
      return clean ? r.attach('clean', PHOTO, { filename: 'c.jpg', contentType: 'image/jpeg' }) : r;
    },
    fail: (id: string, error = 'the model crashed') =>
      http.post(`/gleamshelf/listing-jobs/${id}/fail`).set(as).send({ error }),
    progress: (id: string, percent: number, step?: string) =>
      http.post(`/gleamshelf/listing-jobs/${id}/progress`).set(as).send({ percent, step }),
  };
}

const upload = (names: string[], options?: unknown, type = 'image/jpeg') => {
  const r = http.post('/admin/listing-jobs').set(asStaff);
  if (options !== undefined) r.field('options', JSON.stringify(options));
  for (const n of names) r.attach('photos', PHOTO, { filename: n, contentType: type });
  return r;
};
const list = async () =>
  (await http.get('/admin/listing-jobs').set(asStaff).expect(200)).body as {
    jobs: {
      id: string;
      fileName: string;
      status: string;
      draftId: string | null;
      draftTitle: string | null;
      error: string | null;
      progress: number | null;
      step: string | null;
      startedAt: string | null;
      heardAt: string | null;
    }[];
    counts: Record<string, number>;
    workers: {
      label: string;
      online: boolean;
      canCreateListings: boolean;
      canCleanPhotos?: boolean;
      note: string | null;
      searchRetryRequestedAt: string | null;
      searchRetryChecking: boolean;
    }[];
  };

describe('uploading photos', () => {
  it('queues one job per photo, for staff only', async () => {
    await http.get('/admin/listing-jobs').expect(401);
    await http.get('/admin/listing-jobs').set({ Authorization: shopper.auth }).expect(403);
    const res = await upload(['IMG_1.jpg', 'IMG_2.jpg']).expect(200);
    expect(res.body).toMatchObject({ success: true, queued: 2 });
    const l = await list();
    expect(l.jobs.map((j) => j.fileName).sort()).toEqual(['IMG_1.jpg', 'IMG_2.jpg']);
    expect(l.jobs.every((j) => j.status === 'queued')).toBe(true);
    expect(l.counts.queued).toBe(2);
  });

  it('refuses no photos, a file that is not a photo, and unreadable options, queueing nothing', async () => {
    const before = (await list()).jobs.length;
    await http.post('/admin/listing-jobs').set(asStaff).expect(400);
    const heic = await upload(['IMG_3.heic'], undefined, 'image/heic').expect(400);
    expect(heic.body.error).toMatch(/IMG_3\.heic.*JPEG/);
    await upload(['IMG_4.jpg'], { mode: 'sideways' }).expect(400);
    expect((await list()).jobs.length).toBe(before);
  });
});

describe('a photo computer', () => {
  it('takes the photos one at a time, oldest first, and only if it can write listings', async () => {
    const w = await worker('Listing PC');
    expect(await w.claim(['photo'])).toBeNull();
    const first = await w.claim();
    expect(first).toMatchObject({ options: { mode: 'product', stickers: true } });
    expect(first!.sourceUrl).toMatch(/^http/);
    const second = await w.claim();
    expect(second!.id).not.toBe(first!.id);
    const l = await list();
    expect(l.jobs.filter((j) => j.status === 'running')).toHaveLength(2);
    expect(l.workers.find((x) => x.label === 'Listing PC')).toMatchObject({
      online: true,
      canCreateListings: true,
    });
  });

  it('asks for a clean product photo and the official photos unless turned off, and offers the clean photo first', async () => {
    const w = await worker('Clean PC');
    await upload(['clean.jpg']).expect(200);
    await upload(['plain.jpg'], { clean: false, official: false }).expect(200);
    const jobs: Record<string, { id: string; options: Record<string, unknown> }> = {};
    for (let job = await w.claim(); job; job = await w.claim()) jobs[job.fileName] = job;
    expect(jobs['clean.jpg'].options).toMatchObject({ clean: true, official: true });
    expect(jobs['plain.jpg'].options).toMatchObject({ clean: false, official: false });
    await w.submit(jobs['clean.jpg'].id, draft(), { flags: [], seconds: 30 }, true).expect(200);
    const done = (await list()).jobs.find((j) => j.id === jobs['clean.jpg'].id)!;
    const inbox = (await http.get('/admin/imports').set(asStaff).expect(200)).body.imports as {
      id: string;
      photos: { key: string }[];
    }[];
    expect(inbox.find((d) => d.id === done.draftId)!.photos.map((p) => p.key)[0]).toBe('clean');
    // the photo computer says whether it can make clean photos
    await w.claim(['photo', 'listing', 'clean']);
    expect((await list()).workers.find((x) => x.label === 'Clean PC')).toMatchObject({
      canCleanPhotos: true,
    });
  });

  it("keeps where a listing job's clean photo came from, so the admin labels a real photo as real", async () => {
    const w = await worker('Source PC');
    const names = ['own.jpg', 'maker-shot.jpg', 'base.jpg', 'odd.jpg', 'older.jpg'];
    await upload(names).expect(200);
    const jobs: Record<string, { id: string }> = {};
    for (let job = await w.claim(); job; job = await w.claim()) jobs[job.fileName] = job;
    const sent: Record<string, unknown> = {
      'own.jpg': 'own',
      'maker-shot.jpg': 'maker',
      'base.jpg': 'base',
      'odd.jpg': 'real', // not a value the shop knows: dropped, so it is shown as not known
      'older.jpg': undefined, // an app from before listing jobs said it
    };
    const ids: Record<string, string> = {};
    for (const [i, name] of names.entries()) {
      await w
        .submit(
          jobs[name].id,
          draft({ sourceKey: `listing-source-clean-${i}`, cleanFrom: sent[name] }),
          { flags: [], seconds: 30 },
          true,
        )
        .expect(200);
      ids[name] = (await list()).jobs.find((j) => j.id === jobs[name].id)!.draftId!;
    }
    const inbox = (await http.get('/admin/imports').set(asStaff).expect(200)).body.imports as {
      id: string;
      details: { cleanFrom: string | null };
    }[];
    const from = (name: string) => inbox.find((d) => d.id === ids[name])!.details.cleanFrom;
    expect(from('own.jpg')).toBe('own');
    expect(from('maker-shot.jpg')).toBe('maker');
    expect(from('base.jpg')).toBe('base');
    expect(from('odd.jpg')).toBeNull();
    expect(from('older.jpg')).toBeNull();
  });

  it('sends back a draft, which lands in the Imports inbox, and the job is done', async () => {
    const w = await worker('Result PC');
    await upload(['finished.jpg']).expect(200);
    let job = await w.claim();
    while (job && job.fileName !== 'finished.jpg') job = await w.claim();
    expect(job).not.toBeNull();
    const sent = await w.submit(job!.id).expect(200);
    expect(sent.body).toMatchObject({ success: true });
    const done = (await list()).jobs.find((j) => j.id === job!.id)!;
    expect(done).toMatchObject({
      status: 'done',
      draftTitle: 'Murasame Kai Ni Figure (Kantai Collection)',
    });
    const inbox = (await http.get('/admin/imports').set(asStaff).expect(200)).body.imports as {
      id: string;
      title: string;
    }[];
    expect(inbox.find((d) => d.id === done.draftId)?.title).toBe(
      'Murasame Kai Ni Figure (Kantai Collection)',
    );
    // it cannot be answered twice
    await w.submit(job!.id).expect(409);
  });

  it('flags a finished photo of a product the shop already has, reading only what the list shows of its draft', async () => {
    await seedProduct(shop.pglite, {
      id: 'REM_LJ',
      name: 'Rem Animal Parade Figure',
      category: 'Bishoujo Figures',
      priceCents: 4500,
      stock: 2,
    });
    await pglite.query(
      "update public.product_metadata set character = 'レム' where square_item_id = 'REM_LJ'",
    );
    const w = await worker('Twice in the shop PC');
    await upload(['again.jpg']).expect(200);
    let job = await w.claim();
    while (job && job.fileName !== 'again.jpg') job = await w.claim();
    const sent = draft({
      sourceKey: 'listing-source-again',
      // the name alone is not close enough: what the web lookup read settles it
      title: 'Rem Boxed Figure',
      series: null,
      highlights: ['about 20 cm'],
      lookup: { state: 'found', read: 'レム / Re:ゼロ', detail: '' },
    });
    await w.submit(job!.id, sent, { flags: ['check the box'], notes: ['n'], seconds: 31 });
    const read = vi.spyOn(shop.app.get(Db), 'many');
    try {
      const row = async () => (await list()).jobs.find((j) => j.id === job!.id);
      expect(await row()).toMatchObject({
        status: 'done',
        draftStatus: 'draft',
        draftTitle: 'Rem Boxed Figure',
        alreadyInShop: 'Rem Animal Parade Figure',
        flags: ['check the box'],
        seconds: 31,
      });
      const [jobs] = (await Promise.all(read.mock.results.map((r) => r.value))) as object[][];
      expect(jobs.length).toBeGreaterThan(0);
      for (const unread of ['details', 'draft_details', 'options', 'source_url'])
        expect(jobs[0]).not.toHaveProperty(unread);
    } finally {
      read.mockRestore();
    }
  });

  it('cannot answer a job it does not hold', async () => {
    const mine = await worker('Mine');
    const other = await worker('Other');
    await upload(['not-yours.jpg']).expect(200);
    let job = await mine.claim();
    while (job && job.fileName !== 'not-yours.jpg') job = await mine.claim();
    await other.submit(job!.id).expect(409);
    await other.fail(job!.id).expect(409);
  });

  it('puts a failed photo back until it has failed three times, then shows the reason and lets staff retry', async () => {
    const w = await worker('Failing PC');
    await upload(['broken.jpg']).expect(200);
    const claimBroken = async () => {
      let j = await w.claim();
      while (j && j.fileName !== 'broken.jpg') j = await w.claim();
      return j!;
    };
    for (let i = 0; i < 3; i++) {
      const j = await claimBroken();
      await w.fail(j.id, `try ${i + 1} failed`).expect(200);
    }
    const failed = (await list()).jobs.find((j) => j.fileName === 'broken.jpg')!;
    expect(failed).toMatchObject({ status: 'failed', error: 'try 3 failed' });
    await http.post(`/admin/listing-jobs/${failed.id}/retry`).set(asStaff).expect(200);
    expect((await list()).jobs.find((j) => j.id === failed.id)!.status).toBe('queued');
    await http.post(`/admin/listing-jobs/${failed.id}/retry`).set(asStaff).expect(409);
  });
});

describe('a photo uploaded again after its draft was handled', () => {
  const KEY = 'listing_source_handled';
  const inbox = async () =>
    (await http.get('/admin/imports').set(asStaff).expect(200)).body.imports as {
      id: string;
      title: string;
      photos: { key: string; url: string }[];
    }[];
  const statusOf = async (id: string) =>
    (await http.get(`/admin/imports/${id}`).set(asStaff).expect(200)).body.draft.status as string;
  const claimNamed = async (w: Awaited<ReturnType<typeof worker>>, name: string) => {
    let job = await w.claim();
    while (job && job.fileName !== name) job = await w.claim();
    return job!;
  };
  /** Uploads the photo and lets the photo computer finish it: the draft its job points at. */
  const made = async (w: Awaited<ReturnType<typeof worker>>, name: string, title = 'Made') => {
    await upload([name]).expect(200);
    const job = await claimNamed(w, name);
    const { draftId } = (await w.submit(job.id, draft({ sourceKey: KEY, title })).expect(200)).body;
    expect((await list()).jobs.find((j) => j.id === job.id)).toMatchObject({
      status: 'done',
      draftId,
    });
    return { id: draftId as string, sourceUrl: job.sourceUrl };
  };
  const reject = (id: string) =>
    http.post(`/admin/imports/${id}/reject`).set(asStaff).send({}).expect(200);

  it('gives a new draft to review, and the handled one stays as it is', async () => {
    const w = await worker('Uploaded again PC');
    const first = await made(w, 'handled-1.jpg');
    await reject(first.id);
    const second = await made(w, 'handled-2.jpg', 'Made again');
    expect(second.id).not.toBe(first.id);
    const card = (await inbox()).find((d) => d.id === second.id)!;
    expect(card.title).toBe('Made again');
    expect(card.photos.find((p) => p.key === 'original')!.url).toBe(second.sourceUrl);
    const photo = second.sourceUrl.split('/').at(-1)!;
    expect(
      storage.calls.filter((c) => JSON.stringify(c.body?.prefixes ?? []).includes(photo)),
    ).toEqual([]);
    expect(await statusOf(first.id)).toBe('rejected');

    // that draft made again from its card: the same draft, not a third one
    const again = () =>
      http
        .post(`/admin/listing-jobs/drafts/${second.id}`)
        .set(asStaff)
        .send({ fullDraft: true })
        .expect(200);
    await again();
    const job = await claimNamed(w, 'handled-2.jpg');
    const remade = await w.submit(job.id, draft({ sourceKey: KEY, title: 'Remade' })).expect(200);
    expect(remade.body.draftId).toBe(second.id);
    // and so does uploading the photo once more while that draft waits
    expect((await made(w, 'handled-3.jpg', 'Third upload')).id).toBe(second.id);
    expect((await inbox()).filter((d) => d.id === second.id).map((d) => d.title)).toEqual([
      'Third upload',
    ]);

    // a draft rejected while it was being made again does not come back: nobody uploaded it anew
    await again();
    const late = await claimNamed(w, 'handled-3.jpg');
    await reject(second.id);
    const before = (await inbox()).length;
    const handled = await w.submit(late.id, draft({ sourceKey: KEY })).expect(200);
    expect(await inbox()).toHaveLength(before);
    // and its job points at the draft that was being made again, not at the first one of that photo
    expect(handled.body.draftId).toBe(second.id);
  });

  it('gives a new draft after the first was added too, but not when the app sends a folder again', async () => {
    await pglite.query(
      "insert into public.product_imports (source_key, title, status) values ($1, 'Added before', 'added')",
      ['listing_source_added'],
    );
    const w = await worker('Added before PC');
    await upload(['added-before.jpg']).expect(200);
    const sent = draft({ sourceKey: 'listing_source_added', title: 'Uploaded anew' });
    const pushed = await http
      .post('/gleamshelf/imports')
      .set(w.as)
      .field('draft', JSON.stringify(sent))
      .attach('photo', PHOTO, { filename: 'p.jpg', contentType: 'image/jpeg' })
      .expect(200);
    expect(pushed.body).toMatchObject({ created: false, status: 'added' });
    expect((await inbox()).some((d) => d.title === 'Uploaded anew')).toBe(false);
    const job = await claimNamed(w, 'added-before.jpg');
    const { draftId } = (await w.submit(job.id, sent).expect(200)).body;
    expect((await inbox()).find((d) => d.id === draftId)?.title).toBe('Uploaded anew');
    // a key as long as a key may be still makes one that fits
    const long = 'k'.repeat(128);
    await pglite.query(
      "insert into public.product_imports (source_key, title, status) values ($1, 'Long', 'rejected')",
      [long],
    );
    await upload(['long-key.jpg']).expect(200);
    const last = await claimNamed(w, 'long-key.jpg');
    const res = await w.submit(last.id, draft({ sourceKey: long })).expect(200);
    expect(await statusOf(res.body.draftId)).toBe('draft');
  });
});

describe('the photo size', () => {
  /** Uploads one photo with these options and hands the job to the photo computer. */
  const claimed = async (w: Awaited<ReturnType<typeof worker>>, name: string, options: unknown) => {
    await upload([name], options).expect(200);
    let job = await w.claim();
    while (job && job.fileName !== name) job = await w.claim();
    return job!;
  };
  /** Sends the job's draft back, and gives the draft as the admin lists it. */
  const drafted = async (w: Awaited<ReturnType<typeof worker>>, id: string, d: unknown) => {
    const { draftId } = (await w.submit(id, d).expect(200)).body;
    const inbox = (await http.get('/admin/imports').set(asStaff).expect(200)).body.imports as {
      id: string;
      details: { photoSide?: number };
    }[];
    return inbox.find((x) => x.id === draftId)!;
  };
  const add = vi.spyOn(shop.app.get(QuickAddService), 'add');
  /** The size the product's photos are sent to Square at, as asked by adding the draft. */
  const addedAt = async (draftId: string) => {
    add.mockClear().mockResolvedValue({ id: 'SQ_SIZE', name: 'x', photos: 1 });
    await http
      .post(`/admin/imports/${draftId}/add`)
      .set(asStaff)
      .send({ name: 'Rem Figure', priceCents: 4500, stockCount: 1 })
      .expect(200);
    return add.mock.calls[0][2];
  };

  it('chosen for the photos goes to the photo computer, and to Square when the draft is added', async () => {
    const w = await worker('Size PC');
    const job = await claimed(w, 'big.jpg', { photoSide: 4096 });
    expect(job.options).toMatchObject({ mode: 'product', photoSide: 4096 });
    const made = await drafted(w, job.id, draft({ sourceKey: 'listing-size-0001' }));
    expect(made.details.photoSide).toBe(4096);
    expect(await addedAt(made.id)).toBe(4096);
  });

  it('is left out everywhere when none was chosen, whatever the app says: the shop’s setting holds', async () => {
    const w = await worker('Plain size PC');
    const job = await claimed(w, 'usual.jpg', { enlarge: true });
    expect(job.options).not.toHaveProperty('photoSide');
    const made = await drafted(
      w,
      job.id,
      draft({ sourceKey: 'listing-size-0002', photoSide: 4096 }),
    );
    expect(made.details).not.toHaveProperty('photoSide');
    expect(await addedAt(made.id)).toBeUndefined();
  });

  it('stays with a draft that is made again with base photos', async () => {
    const w = await worker('Again size PC');
    const job = await claimed(w, 'window-box.jpg', { photoSide: 2048 });
    const sent = draft({ sourceKey: 'listing-size-0003' });
    const made = await drafted(w, job.id, sent);
    await http
      .post(`/admin/listing-jobs/drafts/${made.id}`)
      .set(asStaff)
      .attach('photos', PHOTO, { filename: 'base.jpg', contentType: 'image/jpeg' })
      .expect(200);
    const again = (await w.claim())!;
    expect(again.options).toMatchObject({ photoSide: 2048, references: [expect.any(String)] });
    expect((await drafted(w, again.id, sent)).details.photoSide).toBe(2048);
  });

  it('stays with a draft the app sends again by itself, until its photo is sent with another choice', async () => {
    const w = await worker('Resend size PC');
    const sent = draft({ sourceKey: 'listing-size-0004' });
    const job = await claimed(w, 'resent.jpg', { photoSide: 4096 });
    const made = await drafted(w, job.id, sent);
    const resent = await http
      .post('/gleamshelf/imports')
      .set(w.as)
      .field('draft', JSON.stringify({ ...sent, title: 'Sent again' }))
      .attach('photo', PHOTO, { filename: 'p.jpg', contentType: 'image/jpeg' })
      .expect(200);
    expect(resent.body).toMatchObject({ id: made.id, created: false });
    const inbox = (await http.get('/admin/imports').set(asStaff).expect(200)).body.imports;
    expect(inbox.find((x: { id: string }) => x.id === made.id)).toMatchObject({
      title: 'Sent again',
      details: { photoSide: 4096 },
    });
    // the same photo uploaded again with no size chosen: the shop's setting, not the size chosen before
    const plain = await claimed(w, 'resent-plain.jpg', {});
    const last = await drafted(w, plain.id, sent);
    expect(last.id).toBe(made.id);
    expect(last.details).not.toHaveProperty('photoSide');
  });

  it('must be one of the three there are', async () => {
    const before = (await list()).jobs.length;
    const res = await upload(['odd.jpg'], { photoSide: 9000 }).expect(400);
    expect(res.body.error).toBe('photoSide must be 2048, 3072 or 4096.');
    expect((await list()).jobs.length).toBe(before);
  });
});

describe('progress', () => {
  it('shows how far the photo computer has got, never going backwards, and only from the computer that holds the job', async () => {
    const w = await worker('Progress PC');
    const other = await worker('Other PC');
    await upload(['progress.jpg']).expect(200);
    let job = await w.claim();
    while (job && job.fileName !== 'progress.jpg') job = await w.claim();
    let row = (await list()).jobs.find((j) => j.id === job!.id)!;
    expect(row).toMatchObject({ status: 'running', progress: 0, step: null });
    expect(row.startedAt).toBeTruthy();
    // when the photo computer last spoke about this photo: just now
    expect(Math.abs(Date.parse(row.heardAt!) - Date.now())).toBeLessThan(60_000);
    await w.progress(job!.id, 40, 'reading the box').expect(200);
    await w.progress(job!.id, 20, 'a late report').expect(200);
    row = (await list()).jobs.find((j) => j.id === job!.id)!;
    expect(row).toMatchObject({ progress: 40, step: 'a late report' });
    await other.progress(job!.id, 90).expect(409);
    await w.progress(job!.id, 140).expect(400);
    // going back to the queue clears it
    await w.fail(job!.id, 'stopped').expect(200);
    row = (await list()).jobs.find((j) => j.id === job!.id)!;
    expect(row).toMatchObject({ status: 'queued', progress: null, step: null, startedAt: null });
  });
});

describe('why photos wait', () => {
  it("shows a connected photo computer's own reason for not writing drafts, and clears it when it can again", async () => {
    const w = await worker('Note PC');
    await w.claim(['photo'], 'web search is not answering, so it cannot look products up');
    let me = (await list()).workers.find((x) => x.label === 'Note PC')!;
    expect(me).toMatchObject({
      online: true,
      canCreateListings: false,
      note: 'web search is not answering, so it cannot look products up',
    });
    await w.claim();
    me = (await list()).workers.find((x) => x.label === 'Note PC')!;
    expect(me).toMatchObject({ canCreateListings: true, note: null });
  });
});

describe('which photo computers are connected', () => {
  it('can be asked without the jobs, for staff only, and says the same as the list', async () => {
    const w = await worker('Asked PC');
    await w.claim(['photo', 'listing', 'clean'], 'resting');
    await http.get('/admin/listing-jobs/workers').expect(401);
    await http.get('/admin/listing-jobs/workers').set({ Authorization: shopper.auth }).expect(403);
    const { body } = await http.get('/admin/listing-jobs/workers').set(asStaff).expect(200);
    expect(Object.keys(body).sort()).toEqual(['success', 'workers']);
    expect(body.workers.find((x: { label: string }) => x.label === 'Asked PC')).toMatchObject({
      online: true,
      canCreateListings: true,
      canCleanPhotos: true,
      note: 'resting',
    });
    expect(body.workers).toEqual((await list()).workers);
  });
});

describe('Try search now', () => {
  const SEARCH_NOTE = 'web search is not answering, so it cannot look products up';

  it('is for staff only', async () => {
    await http.post('/admin/listing-jobs/retry-search').expect(401);
    await http
      .post('/admin/listing-jobs/retry-search')
      .set({ Authorization: shopper.auth })
      .expect(403);
  });

  it('wakes a waiting photo computer, which is told once to try web search again', async () => {
    const w = await worker('Search PC');
    expect(await w.claimPhoto(['photo'], SEARCH_NOTE)).toMatchObject({
      success: true,
      job: null,
      retrySearch: false,
    });
    expect((await list()).workers.find((x) => x.label === 'Search PC')).toMatchObject({
      note: SEARCH_NOTE,
      searchRetryRequestedAt: null,
      searchRetryChecking: false,
    });
    const answered = http
      .get('/gleamshelf/wait?seconds=20')
      .set(w.as)
      .then((r) => r.body as { work: boolean });
    await new Promise((r) => setTimeout(r, 300));
    const res = await http.post('/admin/listing-jobs/retry-search').set(asStaff).expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.asked).toBeGreaterThanOrEqual(1);
    expect((await answered).work).toBe(true);
    const asked = (await list()).workers.find((x) => x.label === 'Search PC')!;
    expect(Date.parse(asked.searchRetryRequestedAt!)).toBeGreaterThan(Date.now() - 60_000);
    // the next claim hands it over and clears it; the one after does not repeat it
    expect(asked.searchRetryChecking).toBe(false);
    expect((await w.claimPhoto(['photo'], SEARCH_NOTE)).retrySearch).toBe(true);
    // it is testing search now: the note is still the one from before
    expect((await list()).workers.find((x) => x.label === 'Search PC')).toMatchObject({
      note: SEARCH_NOTE,
      searchRetryRequestedAt: null,
      searchRetryChecking: true,
    });
    expect((await w.claimPhoto(['photo'], SEARCH_NOTE)).retrySearch).toBe(false);
    expect((await list()).workers.find((x) => x.label === 'Search PC')).toMatchObject({
      note: SEARCH_NOTE,
      searchRetryRequestedAt: null,
      searchRetryChecking: false,
    });
    const logged = await pglite.query<{ data: { asked: number } }>(
      "select data from public.admin_logs where action = 'listings.search_retry_requested'",
    );
    expect(logged.rows.at(-1)?.data.asked).toBe(res.body.asked);
  });

  it('is only handed over by the first ask of a round, and pressing twice is still one request', async () => {
    const w = await worker('Twice PC');
    await w.claimPhoto(['photo'], SEARCH_NOTE);
    await http.post('/admin/listing-jobs/retry-search').set(asStaff).expect(200);
    await http.post('/admin/listing-jobs/retry-search').set(asStaff).expect(200);
    // asking for a photo to list does not take it: the app only reads it from the photo queue's answer
    await w.claim(['photo'], SEARCH_NOTE);
    expect((await w.claimPhoto(['photo'], SEARCH_NOTE)).retrySearch).toBe(true);
    expect((await w.claimPhoto(['photo'], SEARCH_NOTE)).retrySearch).toBe(false);
  });

  it('does not ask a photo computer whose connection was removed', async () => {
    const w = await worker('Removed PC');
    await w.claimPhoto();
    const t = await pglite.query<{ id: string }>(
      "select id from public.import_tokens where label = 'Removed PC'",
    );
    await http
      .delete(`/admin/imports/connections/${t.rows[0].id}`)
      .set({ Authorization: owner.auth })
      .expect(200);
    await http.post('/admin/listing-jobs/retry-search').set(asStaff).expect(200);
    const row = await pglite.query<{ search_retry_requested_at: string | null }>(
      'select search_retry_requested_at from public.import_tokens where id = $1',
      [t.rows[0].id],
    );
    expect(row.rows[0].search_retry_requested_at).toBeNull();
  });
});

describe('cancelling', () => {
  it('takes a queued photo out of the queue, and only a queued one', async () => {
    const w = await worker('Cancel PC');
    await upload(['cancel-me.jpg']).expect(200);
    const queued = (await list()).jobs.find((j) => j.fileName === 'cancel-me.jpg')!;
    const deleted = () => storage.calls.filter((c) => c.body?.prefixes?.length).length;
    const before = deleted();
    await http.post(`/admin/listing-jobs/${queued.id}/cancel`).set(asStaff).expect(200);
    expect((await list()).jobs.find((j) => j.id === queued.id)!.status).toBe('cancelled');
    // no draft has its photo, so that goes too
    expect(deleted()).toBe(before + 1);
    await http.post(`/admin/listing-jobs/${queued.id}/cancel`).set(asStaff).expect(409);
    // nothing the worker can claim is the cancelled photo
    let job = await w.claim();
    while (job) {
      expect(job.fileName).not.toBe('cancel-me.jpg');
      job = await w.claim();
    }
    await http
      .post('/admin/listing-jobs/00000000-0000-4000-8000-000000000000/cancel')
      .set(asStaff)
      .expect(404);
  });
});

describe('a product the shop already lists', () => {
  const JAN = '4573102675828';
  const UPC = '036000291452'; // 12 digits: the EAN-13 0036000291452
  const ask = async (w: Awaited<ReturnType<typeof worker>>, body: object) =>
    (await http.post('/gleamshelf/already-listed').set(w.as).send(body).expect(200)).body
      .alreadyListed as { by: string; products: Record<string, unknown>[] } | null;
  const identity = {
    maker: 'SEGA',
    line: 'Luminasta',
    character: 'Emilia',
    version: 'Snow Dress',
    series: 'Re:Zero',
    title: null,
  };
  const seed = async (id: string, name: string, over: object = {}) =>
    seedProduct(pglite, { id, name, category: 'Figures', priceCents: 3500, stock: 2, ...over });
  const draftsNow = async () =>
    (await http.get('/admin/imports').set(asStaff).expect(200)).body.imports as {
      id: string;
      title: string;
      beingMade: boolean;
      waitingJobId: string | null;
      matches: { id: string }[];
      details: { alreadyListed: { by: string; productIds: string[] } | null };
    }[];
  const claimNamed = async (w: Awaited<ReturnType<typeof worker>>, name: string) => {
    let job = await w.claim();
    while (job && job.fileName !== name) job = await w.claim();
    return job!;
  };

  it('is found by its barcode however that was saved, hidden or not, and only by the app', async () => {
    await http.post('/gleamshelf/already-listed').send({ barcode: JAN }).expect(401);
    const w = await worker('Barcode PC');
    await seed('BC_JAN', 'Emilia Coreful Figure', { jan: JAN });
    expect(await ask(w, { barcode: JAN })).toEqual({
      by: 'barcode',
      products: [
        {
          id: 'BC_JAN',
          name: 'Emilia Coreful Figure',
          series: null,
          character: null,
          stockCount: 2,
          imageUrl: null,
          hidden: false,
        },
      ],
    });
    await pglite.query(
      "update public.catalog_products set is_visible = false where square_item_id = 'BC_JAN'",
    );
    expect((await ask(w, { barcode: JAN }))!.products[0]).toMatchObject({ hidden: true });
    // Square's barcode, as 12 digits with a space, asked for as 13
    await seed('BC_UPC', 'Upc Figure');
    await pglite.query(
      "update public.catalog_variations set upc = '0360002 91452' where square_item_id = 'BC_UPC'",
    );
    for (const barcode of [UPC, `0${UPC}`])
      expect((await ask(w, { barcode }))!.products.map((p) => p.id)).toEqual(['BC_UPC']);
    // a wrong check digit, another code, nothing readable
    for (const barcode of ['4573102675829', '4902370540734', '', null, 7])
      expect(await ask(w, { barcode })).toBeNull();
  });

  it('names both products that share a barcode, and none that is archived, used, or has it on another variation', async () => {
    const w = await worker('Shared PC');
    const code = '4983164189001';
    await seed('SH_A', 'Shared A Figure', { jan: code });
    await seed('SH_B', 'Shared B Figure');
    const upc = (id: string) =>
      pglite.query('update public.catalog_variations set upc = $2 where square_item_id = $1', [
        id,
        code,
      ]);
    await upc('SH_B');
    await seed('SH_USED', 'Shared Used Figure');
    await upc('SH_USED');
    await pglite.query(
      "update public.product_metadata set condition = 'used' where square_item_id = 'SH_USED'",
    );
    await seed('SH_GONE', 'Shared Gone Figure');
    await upc('SH_GONE');
    await pglite.query(
      "update public.catalog_products set is_active = false where square_item_id = 'SH_GONE'",
    );
    await seed('SH_VAR', 'Shared Variation Figure');
    await pglite.query(
      "insert into public.catalog_variations (square_variation_id, square_item_id, name, price_cents, upc) values ('SH_VAR_2', 'SH_VAR', 'Large', 100, $1)",
      [code],
    );
    expect((await ask(w, { barcode: code }))!.products.map((p) => p.id)).toEqual(['SH_A', 'SH_B']);
  });

  it('is found by what the box says, but never as another version, nor against its own barcode', async () => {
    const w = await worker('Identity PC');
    await seed('ID_SNOW', 'Emilia Luminasta Snow Dress Figure (Re:Zero)', { series: 'Re:Zero' });
    expect(await ask(w, { identity })).toMatchObject({
      by: 'identity',
      products: [{ id: 'ID_SNOW' }],
    });
    expect(await ask(w, { identity: { ...identity, version: 'Swimsuit' } })).toBeNull();
    expect(await ask(w, { identity: { ...identity, character: 'Ram' } })).toBeNull();
    // no version read off the box: not even the shop's plain listing
    await seed('ID_PLAIN', 'Echidna Luminasta Figure (Re:Zero)', { series: 'Re:Zero' });
    const unread = { ...identity, character: 'Echidna', version: null };
    expect(await ask(w, { identity: unread })).toBeNull();
    // nor when what was read as the version only says the series again
    expect(await ask(w, { identity: { ...unread, version: 'Re:Zero' } })).toBeNull();
    // a listing with no details, whose series or maker is only in its title
    await seed('ID_BARE', 'Felt Luminasta Figure (Re:Zero)');
    await seed('ID_FRONT', 'Re:Zero Puck Luminasta Figure');
    await seed('ID_MAKER', 'SEGA Roswaal Luminasta Figure');
    const bare = { ...identity, maker: null, series: null };
    for (const box of [
      { character: 'Felt', version: 'Re:Zero', series: 'Re:ゼロから始める異世界生活' },
      // the series is known from another product, which has another barcode than the box
      { character: 'Puck', version: 'Re:Zero' },
      { character: 'Roswaal', version: 'SEGA' },
      { character: 'Roswaal', version: 'SEGA', maker: 'セガ' },
    ])
      for (const barcode of [null, '4902370540734'])
        expect(await ask(w, { barcode, identity: { ...bare, ...box } })).toBeNull();
    expect(await ask(w, { identity: 'Emilia' })).toBeNull();
    // the box's barcode is on no listing: it may be one nobody typed in yet
    expect(await ask(w, { barcode: '4902370540734', identity })).toMatchObject({ by: 'identity' });
    await pglite.query(
      "update public.product_metadata set jan_code = '4901234567894' where square_item_id = 'ID_SNOW'",
    );
    expect(await ask(w, { barcode: '4902370540734', identity })).toBeNull();
    expect(await ask(w, { identity })).toMatchObject({ by: 'identity' });
  });

  it('comes back as a marked draft with that listing first, and as the full draft when staff ask for it', async () => {
    const w = await worker('Marked PC');
    await seed('MK_1', 'Beatrice Relax Time Figure');
    await upload(['listed.jpg'], { photoSide: 3072, clean: false }).expect(200);
    const job = await claimNamed(w, 'listed.jpg');
    expect(job.options).not.toHaveProperty('fullDraft');
    const marked = draft({
      sourceKey: 'listing-source-marked',
      title: 'Something else entirely',
      alreadyListed: { by: 'barcode', productIds: ['NOT_OURS', 'MK_1'] },
    });
    const { draftId } = (await w.submit(job.id, marked).expect(200)).body;
    const now = async () => (await draftsNow()).find((d) => d.id === draftId)!;
    expect(await now()).toMatchObject({
      beingMade: false,
      details: { alreadyListed: { by: 'barcode', productIds: ['MK_1'] } },
    });
    expect((await now()).matches[0].id).toBe('MK_1');
    expect((await list()).jobs.find((j) => j.id === job.id)).toMatchObject({
      alreadyInShop: 'Beatrice Relax Time Figure',
    });

    const again = (body: object) =>
      http.post(`/admin/listing-jobs/drafts/${draftId}`).set(asStaff).send(body);
    await again({}).expect(400);
    await http
      .post(`/admin/listing-jobs/drafts/${draftId}`)
      .set({ Authorization: shopper.auth })
      .send({ fullDraft: true })
      .expect(403);
    await again({ fullDraft: true }).expect(200);
    await again({ fullDraft: true }).expect(409);
    expect((await now()).beingMade).toBe(true);
    const full = await claimNamed(w, 'listed.jpg');
    // the choices of the upload, and nothing it did not ask for
    expect(full.options).toMatchObject({ fullDraft: true, photoSide: 3072, clean: false });
    expect(full.options).not.toHaveProperty('references');
    await w.submit(full.id, draft({ sourceKey: 'listing-source-marked' })).expect(200);
    expect(await now()).toMatchObject({
      title: 'Murasame Kai Ni Figure (Kantai Collection)',
      beingMade: false,
      details: { alreadyListed: null },
    });
  });

  it('keeps its photo when the full draft is cancelled, so it can be asked for again', async () => {
    const w = await worker('Keep PC');
    await seed('KP_1', 'Petra Relax Time Figure');
    await upload(['keep.jpg']).expect(200);
    const job = await claimNamed(w, 'keep.jpg');
    const mark = { by: 'barcode', productIds: ['KP_1'] };
    const { draftId } = (
      await w
        .submit(job.id, draft({ sourceKey: 'listing-source-keep', alreadyListed: mark }))
        .expect(200)
    ).body;
    const now = async () => (await draftsNow()).find((d) => d.id === draftId)!;
    const version = async () =>
      (await http.get('/admin/imports/changes').set(asStaff).expect(200)).body.version as number;
    const again = () =>
      http
        .post(`/admin/listing-jobs/drafts/${draftId}`)
        .set(asStaff)
        .send({ fullDraft: true })
        .expect(200);
    const photo = job.sourceUrl.split('/').at(-1)!;
    const deletes = () =>
      storage.calls.filter((c) => JSON.stringify(c.body?.prefixes ?? []).includes(photo));

    await again();
    const { waitingJobId } = await now();
    let before = await version();
    await http.post(`/admin/listing-jobs/${waitingJobId}/cancel`).set(asStaff).expect(200);
    // an open Imports page hears of it
    expect(await version()).toBeGreaterThan(before);
    expect(deletes()).toEqual([]);
    expect(await now()).toMatchObject({ beingMade: false, waitingJobId: null });

    await again();
    before = await version();
    const full = await claimNamed(w, 'keep.jpg');
    expect(full.sourceUrl).toBe(job.sourceUrl);
    // taken: the page hears of that too, and it can no longer be cancelled
    expect(await version()).toBeGreaterThan(before);
    expect(await now()).toMatchObject({ beingMade: true, waitingJobId: null });
    await http.post(`/admin/listing-jobs/${full.id}/cancel`).set(asStaff).expect(409);
    await w.submit(full.id, draft({ sourceKey: 'listing-source-keep' })).expect(200);
    expect(await now()).toMatchObject({ beingMade: false, details: { alreadyListed: null } });
  });

  it('tells open pages when the full draft fails because the photo computer vanished three times', async () => {
    const w = await worker('Vanishing PC');
    await seed('VN_1', 'Ryuzu Relax Time Figure');
    await upload(['vanish.jpg']).expect(200);
    const first = await claimNamed(w, 'vanish.jpg');
    const mark = { by: 'barcode', productIds: ['VN_1'] };
    const { draftId } = (
      await w
        .submit(first.id, draft({ sourceKey: 'listing-source-vanish', alreadyListed: mark }))
        .expect(200)
    ).body;
    const now = async () => (await draftsNow()).find((d) => d.id === draftId)!;
    const drafts = async () =>
      (await http.get('/admin/imports/changes').set(asStaff).expect(200)).body.version as number;
    const jobs = async (query = {}) =>
      (
        await http
          .get('/admin/job-news')
          .query({ kind: 'listings', ...query })
          .set(asStaff)
          .expect(200)
      ).body.version as number;
    const vanish = (id: string) =>
      pglite.query(
        "update public.listing_jobs set lease_until = now() - interval '1 minute' where id = $1",
        [id],
      );
    await http
      .post(`/admin/listing-jobs/drafts/${draftId}`)
      .set(asStaff)
      .send({ fullDraft: true })
      .expect(200);
    for (let i = 0; i < 3; i++) await vanish((await claimNamed(w, 'vanish.jpg')).id);
    expect((await now()).beingMade).toBe(true);

    const seen = await drafts();
    const since = await jobs();
    // held back for longer than the test may take, unless it is told as a finished job
    const told = jobs({ since, quiet: 200 });
    expect(await w.claim()).toBeNull();
    expect(await drafts()).toBeGreaterThan(seen);
    expect(await told).toBe(since + 1);
    expect(await now()).toMatchObject({ beingMade: false, waitingJobId: null });
    expect((await list()).jobs.find((j) => j.fileName === 'vanish.jpg')).toMatchObject({
      status: 'failed',
      error: 'The photo computer stopped answering three times.',
    });
    // a claim with nothing to give up on is no news
    const after = [await drafts(), await jobs()];
    expect(await w.claim()).toBeNull();
    expect([await drafts(), await jobs()]).toEqual(after);
  });

  it('adds to the stock of a product kept only in our database', async () => {
    const w = await worker('Restock PC');
    const code = '4580590123458';
    await seed('OWN_1', 'Our Own Figure', { jan: code });
    await pglite.query(
      "update public.catalog_products set source = 'manual' where square_item_id = 'OWN_1'",
    );
    await upload(['own-stock.jpg']).expect(200);
    const job = await claimNamed(w, 'own-stock.jpg');
    const mark = { by: 'barcode', productIds: ['OWN_1'] };
    const { draftId } = (
      await w
        .submit(job.id, draft({ sourceKey: 'listing-source-own', alreadyListed: mark }))
        .expect(200)
    ).body;
    const done = await http
      .post(`/admin/imports/${draftId}/restock`)
      .set(asStaff)
      .send({ productId: 'OWN_1', quantity: 1 })
      .expect(200);
    expect(done.body).toMatchObject({ productId: 'OWN_1', stockCount: 3 });
    expect((await ask(w, { barcode: code }))?.products[0] ?? null).toMatchObject({ stockCount: 3 });
  });
});
