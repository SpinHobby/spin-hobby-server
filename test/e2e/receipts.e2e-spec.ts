import ExcelJS from 'exceljs';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GoogleDriveClient } from '../../src/integrations/google-drive/google-drive.client.js';
import { ReceiptDrive } from '../../src/modules/admin/receipts/receipt-drive.service.js';
import { FakeDrive } from '../support/fake-drive.js';
import { mockFetch, signUp } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
const { http, owner, staff, shopper, pglite } = shop;
const accountant = await signUp(pglite, 'books@example.com', 'accountant');
const as = (user: { auth: string }) => ({ Authorization: user.auth });
const R = '/admin/audit/receipts';

const drive = new FakeDrive();
const outside = mockFetch(drive.handlers());
process.env.GOOGLE_SERVICE_ACCOUNT_JSON = await FakeDrive.account();
process.env.RECEIPTS_DRIVE_FOLDER_ID = drive.root;
afterAll(async () => {
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  delete process.env.RECEIPTS_DRIVE_FOLDER_ID;
  outside.restore();
  await shop.close();
});

const pdf = (text: string) => Buffer.from(`%PDF-1.4\n${text}\n%%EOF`);
const look = (user: { auth: string } = owner) => http.post(`${R}/look`).set(as(user));
/** Puts a file in the folder and lets the server find it. */
const add = async (text: string, name = `${text}.pdf`) => {
  drive.put(name, pdf(text));
  const { added } = (await look().expect(200)).body;
  expect(added).toHaveLength(1);
  return added[0].id as string;
};
/** The Drive file an entry is linked to. */
const driveId = async (id: string) =>
  (
    await pglite.query<{ drive_id: string }>(
      'select drive_id from public.receipt_files f join public.receipts r on r.file_id = f.id where r.id = $1',
      [id],
    )
  ).rows[0].drive_id;
const entry = async (id: string) =>
  (await http.get(`${R}/${id}`).set(as(owner)).expect(200)).body.receipt;
const edit = async (id: string, values: object, version?: number) =>
  http
    .patch(`${R}/${id}`)
    .set(as(owner))
    .send({ version: version ?? (await entry(id)).version, ...values });
const act = async (id: string, action: string, body: object = {}, user = owner) =>
  http
    .post(`${R}/${id}/${action}`)
    .set(as(user))
    .send({ version: (await entry(id)).version, ...body });
const complete = {
  vendor: 'Staples',
  receiptDate: '2026-03-04',
  currency: 'CAD',
  totalCents: 10500,
  gstCents: 500,
  category: 'office',
};
const confirmed = async (text: string, values: object = {}) => {
  const id = await add(text);
  expect((await edit(id, { ...complete, ...values })).status).toBe(200);
  expect((await act(id, 'confirm')).status).toBe(200);
  return id;
};
const buffered = (req: ReturnType<typeof http.get>) =>
  req.buffer(true).parse((res, done) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });

describe('who may do what', () => {
  let id: string;
  beforeAll(async () => {
    id = await add('access');
  });

  it('keeps receipts from customers, strangers and staff who are not allowed', async () => {
    for (const path of ['', '/setup', `/${id}`, `/${id}/file`, '/export.xlsx', '/export.zip']) {
      await http.get(R + path).expect(401);
      await http
        .get(R + path)
        .set(as(shopper))
        .expect(403);
      await http
        .get(R + path)
        .set(as(staff))
        .expect(403);
    }
    await look(staff).expect(403);
    await http.post(`${R}/look`).expect(401);
  });

  it('lets an accountant look and download, but change nothing', async () => {
    for (const path of ['', '/setup', `/${id}`, `/${id}/file`, '/export.xlsx'])
      await http
        .get(R + path)
        .set(as(accountant))
        .expect(200);
    await http
      .get('/admin/audit/sales?from=2026-01-01&to=2026-01-31')
      .set(as(accountant))
      .expect(200);

    await look(accountant).expect(403);
    await http
      .patch(`${R}/${id}`)
      .set(as(accountant))
      .send({ version: 1, vendor: 'X' })
      .expect(403);
    for (const action of [
      'confirm',
      'exclude',
      'reopen',
      'read-again',
      'not-duplicate',
      'another',
      'accept-file',
    ])
      expect((await act(id, action, {}, accountant)).status, action).toBe(403);
    await http.put(`${R}/settings`).set(as(accountant)).send({}).expect(403);
    await http.post(`${R}/readers/code`).set(as(accountant)).expect(403);
  });

  it('keeps an accountant out of the rest of the admin, and away from customers', async () => {
    for (const path of ['/admin/dashboard', '/admin/orders', '/admin/accounts', '/admin/settings'])
      await http.get(path).set(as(accountant)).expect(403);
  });

  it('lets allowed staff change receipts, but not the settings', async () => {
    const access = (canAudit: boolean) =>
      http.put(`/admin/audit/access/${staff.id}`).set(as(owner)).send({ canAudit }).expect(200);
    await access(true);
    drive.put('staff.pdf', pdf('by staff'));
    expect((await look(staff).expect(200)).body.added).toHaveLength(1);
    await http
      .put(`${R}/settings`)
      .set(as(staff))
      .send({ registered: true, method: 'quick' })
      .expect(403);
    await access(false);
  });

  it('gives the accountant role from Accounts', async () => {
    const person = await signUp(pglite, 'new-books@example.com');
    await http.get(R).set(as(person)).expect(403);
    await http
      .put(`/admin/accounts/${person.id}/role`)
      .set(as(owner))
      .send({ role: 'accountant' })
      .expect(200);
    await http.get(R).set(as(person)).expect(200);
    const { accounts } = (await http.get('/admin/audit/access').set(as(owner)).expect(200)).body;
    expect(accounts).toContainEqual(
      expect.objectContaining({ email: 'new-books@example.com', can_audit: true }),
    );
  });
});

describe('the Drive folder', () => {
  const state = async (id: string) => (await entry(id)).file.state;

  it('takes in new files from the folder and the folders in it, and gives back the original', async () => {
    const year = drive.folder('2026');
    const bytes = pdf('the original');
    const file = drive.put('Émile – reçu.pdf', bytes, { parent: year });
    const { added, left } = (await look().expect(200)).body;
    expect(left).toBe(0);
    expect(added).toHaveLength(1);
    const back = await buffered(http.get(`${R}/${added[0].id}/file`).set(as(owner)).expect(200));
    expect((back.body as Buffer).equals(bytes)).toBe(true);
    expect(back.headers['content-type']).toBe('application/pdf');
    expect(back.headers['cache-control']).toBe('private, no-store');
    expect((await entry(added[0].id)).file).toMatchObject({
      name: 'Émile – reçu.pdf',
      state: 'ok',
      driveUrl: `https://drive.google.com/file/d/${file}/view`,
    });
    const setup = (await http.get(`${R}/setup`).set(as(owner)).expect(200)).body;
    expect(setup.drive).toMatchObject({
      connected: true,
      folderUrl: 'https://drive.google.com/drive/folders/RECEIPTS',
      checkedAt: expect.any(String),
    });
  });

  it('only reads: it never sends Google anything but its sign-in', () => {
    const urls = outside.calls.map((c) => c.url);
    expect(
      urls.every(
        (u) =>
          u.startsWith('https://www.googleapis.com/drive/v3/files') ||
          u === 'https://oauth2.googleapis.com/token',
      ),
    ).toBe(true);
    const writes = outside.calls.filter((c) => c.body !== undefined && !c.url.includes('/token'));
    expect(writes).toEqual([]);
  });

  it('adds the same content only once, whatever its name, and reads known files only once', async () => {
    await add('twice', 'a.pdf');
    drive.downloads = [];
    drive.put('b.pdf', pdf('twice'));
    // Drive did not give a checksum: the server finds out by reading it
    drive.put('c.pdf', pdf('twice'), { noChecksum: true });
    const res = (await look().expect(200)).body;
    expect(res.added).toEqual([]);
    expect(res.copies.map((c: any) => c.name)).toEqual(['b.pdf', 'c.pdf']);
    expect(res.copies[0].label).toMatch(/^R-\d{4}$/);
    expect(drive.downloads).toHaveLength(1);
    for (const f of [...drive.files.values()])
      if (['b.pdf', 'c.pdf'].includes(f.name)) drive.files.delete(f.id);
  });

  it('goes by what a file is, not what it is called, and one bad file does not stop the others', async () => {
    const bad = [
      drive.put('bill.pdf', Buffer.from('<html>hello there, this is no receipt</html>')),
      drive.put('empty.pdf', Buffer.alloc(0)),
      drive.put('note', undefined, { mimeType: 'application/vnd.google-apps.document' }),
      drive.put('link', undefined, { mimeType: 'application/vnd.google-apps.shortcut' }),
      drive.put('huge.pdf', Buffer.concat([pdf('huge'), Buffer.alloc(20 * 1024 * 1024)])),
    ];
    drive.put('good.pdf', pdf('good one'));
    const res = (await look().expect(200)).body;
    expect(res.refused.map((r: any) => r.name)).toEqual([
      'bill.pdf',
      'empty.pdf',
      'note',
      'link',
      'huge.pdf',
    ]);
    expect(res.added).toHaveLength(1);
    bad.forEach((id) => drive.files.delete(id));
  });

  it('notices a file that is gone, in the bin or back again', async () => {
    const id = await confirmed('may vanish');
    const file = drive.files.get(await driveId(id))!;
    file.trashed = true;
    // opening it notices it at once, before the next look
    const res = await http.get(`${R}/${id}/file`).set(as(owner)).expect(404);
    expect(res.body.code).toBe('file_missing');
    const e = await entry(id);
    expect(e.file.state).toBe('missing');
    expect(e.warnings).toContain('file_missing');
    const problems = (await http.get(`${R}?view=file_problem`).set(as(owner)).expect(200)).body;
    expect(problems.ids).toEqual([id]);
    const attention = (await http.get(`${R}?view=attention`).set(as(owner)).expect(200)).body;
    expect(attention.ids).toContain(id);

    file.trashed = false;
    await look().expect(200);
    expect(await state(id)).toBe('ok');
    // deleted for good, and the same file put in the folder again: linked to the new one, not added twice
    drive.files.delete(file.id);
    await look().expect(200);
    expect(await state(id)).toBe('missing');
    const again = drive.put('again.pdf', pdf('may vanish'));
    expect((await look().expect(200)).body).toMatchObject({ added: [], copies: [] });
    expect(await state(id)).toBe('ok');
    expect(await driveId(id)).toBe(again);
  });

  it('never shows changed content as the receipt, until a person accepts it', async () => {
    const id = await confirmed('before');
    const file = await driveId(id);
    drive.replace(file, pdf('after'));
    const res = await http.get(`${R}/${id}/file`).set(as(owner)).expect(409);
    expect(res.body.code).toBe('file_changed');
    expect((await look().expect(200)).body.added).toEqual([]);
    expect(await entry(id)).toMatchObject({ status: 'confirmed', file: { state: 'changed' } });

    const old = (await entry(id)).version - 1;
    await http.post(`${R}/${id}/accept-file`).set(as(owner)).send({ version: old }).expect(409);
    const { receipt } = (await act(id, 'accept-file')).body;
    expect(receipt).toMatchObject({
      status: 'to_review', // it has to be checked again
      vendor: 'Staples',
      readStatus: 'waiting',
      file: { state: 'ok' },
    });
    expect(receipt.history[0]).toMatchObject({
      action: 'file_accepted',
      changes: { fingerprint: { from: expect.any(String), to: expect.any(String) } },
    });
    const back = await buffered(http.get(`${R}/${id}/file`).set(as(owner)).expect(200));
    expect((back.body as Buffer).equals(pdf('after'))).toBe(true);
    expect((await act(id, 'accept-file')).status).toBe(409);
  });

  it('notices a change by version and size when Drive gives no checksum', async () => {
    const file = drive.put('plain.pdf', pdf('aaaa'), { noChecksum: true });
    const id = (await look().expect(200)).body.added[0].id;
    await look().expect(200);
    expect(await state(id)).toBe('ok');
    drive.replace(file, pdf('bbbb'));
    await look().expect(200);
    expect(await state(id)).toBe('changed');
    drive.files.get(file)!.noChecksum = false;
    drive.replace(file, pdf('aaaa'));
    await look().expect(200);
    expect(await state(id)).toBe('ok');
  });

  it('forgets what was read from the old file when the new one is accepted, but not what a person typed', async () => {
    const id = await add('old amounts');
    await edit(id, { vendor: 'Typed by a person' });
    // as the computer would have filled it in
    await pglite.query('update public.receipts set total_cents = 10500 where id = $1', [id]);
    drive.replace(await driveId(id), pdf('new amounts'));
    await look().expect(200);
    const { receipt } = (await act(id, 'accept-file')).body;
    expect(receipt).toMatchObject({ vendor: 'Typed by a person', totalCents: null });
    expect(receipt.history[0].changes.totalCents).toEqual({ from: 10500, to: null });
  });

  it('goes on with the others when a download is cut off, and tries that one again later', async () => {
    const cut = drive.put('cut.pdf', pdf('cut off'));
    drive.put('after.pdf', pdf('comes after'));
    drive.cuts.set(cut, 1);
    const first = (await look().expect(200)).body;
    expect(first.added).toHaveLength(1);
    expect(first.refused).toMatchObject([{ name: 'cut.pdf' }]);
    expect((await look().expect(200)).body).toMatchObject({ refused: [], added: [{}] });
  });

  it('opens a file of the wrong kind only once, and one that is clearly something else not at all', async () => {
    const wrong = drive.put(
      'page.pdf',
      Buffer.from('<html>no receipt, only a page of text</html>'),
    );
    const film = drive.put('film.mov', pdf('film'), { mimeType: 'video/quicktime' });
    drive.downloads = [];
    for (let i = 0; i < 2; i++)
      expect((await look().expect(200)).body.refused.map((r: any) => r.name)).toEqual([
        'page.pdf',
        'film.mov',
      ]);
    expect(drive.downloads).toEqual([wrong]);
    // another version of it is looked at again
    drive.replace(wrong, pdf('a receipt after all'));
    expect((await look().expect(200)).body.added).toHaveLength(1);
    drive.files.delete(film);
  });

  it('says what to do when Google refuses: who to share with, or which switch is off', async () => {
    drive.shared = false;
    expect((await look().expect(502)).body.error).toContain('receipts@shop.iam');
    drive.shared = true;
    const file = drive.put('refused.pdf', pdf('refused'));
    const answers: [string, RegExp][] = [
      ['{"error":{"errors":[{"reason":"accessNotConfigured"}]}}', /API is not turned on/],
      ['{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}', /couldn't be reached/],
    ];
    const usual = drive.refusal;
    for (const [answer, text] of answers) {
      drive.refuses.set(file, 1);
      drive.refusal = () => new Response(answer, { status: 403 });
      expect((await look().expect(200)).body.refused[0].reason).toMatch(text);
    }
    drive.refusal = usual;
    await look().expect(200);
  });

  it("takes the folder's whole address as well as its id", async () => {
    process.env.RECEIPTS_DRIVE_FOLDER_ID =
      ' https://drive.google.com/drive/u/0/folders/RECEIPTS?usp=sharing ';
    await look().expect(200);
    process.env.RECEIPTS_DRIVE_FOLDER_ID = 'RECEIPTS?usp=drive_link';
    await look().expect(200);
    process.env.RECEIPTS_DRIVE_FOLDER_ID = drive.root;
  });

  it('keeps running when a download is opened and never read', async () => {
    const id = drive.put('unread.pdf', pdf('unread'));
    drive.cuts.set(id, 1);
    const body = await shop.app.get(GoogleDriveClient).open(drive.files.get(id) as never);
    // the test run itself fails on an error nobody listens for
    body.destroy(new Error('timed out'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(body.destroyed).toBe(true);
    drive.files.delete(id);
  });

  it('marks nothing as missing when the folder is not shared any more, or Google is down', async () => {
    const id = await add('still there');
    for (const trouble of ['shared', 'down'] as const) {
      drive[trouble] = !drive[trouble];
      await look().expect(502);
      drive[trouble] = !drive[trouble];
      expect(await state(id), trouble).toBe('ok');
    }
    drive.down = true;
    await http.get(`${R}/${id}/file`).set(as(owner)).expect(502);
    drive.down = false;
    expect(await state(id)).toBe('ok');
  });

  it('works without a folder: the page opens and says it is not connected', async () => {
    delete process.env.RECEIPTS_DRIVE_FOLDER_ID;
    try {
      const { drive: d } = (await http.get(`${R}/setup`).set(as(owner)).expect(200)).body;
      expect(d).toMatchObject({ connected: false, folderUrl: null });
      await http.get(R).set(as(owner)).expect(200);
      await look().expect(503);
    } finally {
      process.env.RECEIPTS_DRIVE_FOLDER_ID = drive.root;
    }
  });
});

describe('several receipts on one file', () => {
  it('takes a second receipt from the same scan', async () => {
    const id = await add('two on one page');
    const made = (await act(id, 'another')).body.receipt;
    expect(made.id).not.toBe(id);
    const second = await entry(made.id);
    expect(second).toMatchObject({ readStatus: 'off', vendor: null });
    expect(second.sameFile.map((s: any) => s.id)).toEqual([id]);
  });
});

describe('checking an entry', () => {
  it('starts empty, and cannot be confirmed until everything is there', async () => {
    const id = await add('empty');
    const e = await entry(id);
    expect(e).toMatchObject({ status: 'to_review', vendor: null, totalCents: null, claim: null });
    const res = await act(id, 'confirm');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'incomplete' });
    expect(res.body.missing).toEqual(
      expect.arrayContaining(['vendor', 'receiptDate', 'totalCents', 'gstCents', 'category']),
    );
  });

  it('works out the cost without the GST, and keeps who changed what', async () => {
    const id = await confirmed('history');
    await act(id, 'reopen');
    await edit(id, { totalCents: 21000, gstCents: 1000, businessPercent: 50 });
    const e = await entry(id);
    expect(e.claim).toEqual({
      totalCents: 21000,
      gstCents: 1000,
      gstCountedCents: 500,
      amountCents: 10000,
    });
    expect(e.history.map((h: any) => h.action)).toEqual([
      'edited',
      'reopened',
      'confirmed',
      'edited',
      'added',
    ]);
    expect(e.history[0]).toMatchObject({
      actor: 'boss@spinhobby.com',
      changes: { totalCents: { from: 10500, to: 21000 } },
    });
  });

  it('refuses a change made on an old view, and any change to a confirmed entry', async () => {
    const id = await add('versions');
    const { version } = await entry(id);
    expect((await edit(id, { vendor: 'First' }, version)).status).toBe(200);
    const late = await edit(id, { vendor: 'Second' }, version);
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('changed');
    await edit(id, complete);
    await act(id, 'confirm');
    expect((await edit(id, { vendor: 'Other' })).status).toBe(409);
  });

  it('refuses values that make no sense', async () => {
    const id = await add('bad values');
    for (const bad of [
      { totalCents: 10.5 },
      { totalCents: -1 },
      { receiptDate: '2026-02-30' },
      { currency: 'dollars' },
      { category: 'fun' },
      { businessPercent: 0 },
      { status: 'confirmed' },
      { version_: 1 },
    ])
      expect((await edit(id, bad)).status, JSON.stringify(bad)).toBe(400);
  });

  it('sets an entry aside with a reason, never deleting it', async () => {
    const id = await add('private dinner');
    expect((await act(id, 'exclude', {})).status).toBe(400);
    expect((await act(id, 'exclude', { reason: 'Private' })).body.receipt).toMatchObject({
      status: 'excluded',
      excludeReason: 'Private',
    });
    await http.delete(`${R}/${id}`).set(as(owner)).expect(404);
    expect((await act(id, 'reopen')).body.receipt).toMatchObject({
      status: 'to_review',
      excludeReason: null,
    });
  });

  it('points at an e-transfer that pays an invoice already entered', async () => {
    const values = { vendor: 'Landlord', totalCents: 150000, category: 'rent' };
    const invoice = await confirmed('invoice', values);
    const transfer = await add('transfer');
    await edit(transfer, { ...complete, ...values, receiptDate: '2026-03-05' });
    expect((await entry(invoice)).duplicates.map((d: any) => d.id)).toEqual([transfer]);
    const res = await act(transfer, 'not-duplicate', { otherId: invoice });
    expect(res.body.receipt.duplicates).toEqual([]);
    expect((await entry(invoice)).duplicates).toEqual([]);
  });
});

describe('the list', () => {
  it('filters by year, view, category and words, with sums of confirmed entries only', async () => {
    const id = await confirmed('old year', {
      vendor: 'Canada Post',
      receiptDate: '2023-05-06',
      category: 'delivery',
    });
    const waiting = await add('old year waiting');
    await edit(waiting, { ...complete, receiptDate: '2023-07-01', totalCents: 9900 });
    const list = async (q: string) => (await http.get(`${R}?${q}`).set(as(owner)).expect(200)).body;

    const year = await list('year=2023');
    expect(year.counts).toMatchObject({ all: 2, confirmed: 1, attention: 1 });
    expect(year.summary).toMatchObject({ costsCents: 10000, gstBackCents: 500, toReview: 1 });
    expect(year.undated).toBeGreaterThan(0);
    expect((await list('year=2023&view=attention')).ids).toEqual([waiting]);
    expect((await list('year=2023&category=delivery')).ids).toEqual([id]);
    expect((await list('year=all&q=canada+105.00')).ids).toEqual([id]);
    expect((await list('year=undated')).receipts[0].receiptDate).toBeNull();
    await http.get(`${R}?year=banana`).set(as(owner)).expect(400);
  });

  it('changes the sums with the GST method', async () => {
    const put = (body: object) => http.put(`${R}/settings`).set(as(owner)).send(body);
    const sums = async () =>
      (await http.get(`${R}?year=2023`).set(as(owner)).expect(200)).body.summary;
    await put({ registered: true, from: null, method: 'quick' }).expect(200);
    expect(await sums()).toMatchObject({ costsCents: 10500, gstBackCents: 0 });
    await put({ registered: true, from: '2024-01-01', method: 'regular' }).expect(200);
    expect(await sums()).toMatchObject({ costsCents: 10500, gstBackCents: 0 });
    await put({ registered: true, from: null, method: 'regular' }).expect(200);
    expect(await sums()).toMatchObject({ costsCents: 10000, gstBackCents: 500 });
  });
});

describe("the shop's computer that reads receipts", () => {
  let token: string;
  const reader = () => ({ Authorization: `Bearer ${token}` });
  const claim = async () =>
    (await http.post('/receipt-reader/claim').set(reader()).expect(200)).body.job;

  it('connects with a code that works once', async () => {
    const { code } = (await http.post(`${R}/readers/code`).set(as(owner)).expect(200)).body;
    expect(code).toMatch(/^\d{4}-\d{4}$/);
    await http.post('/receipt-reader/pair').send({ code: '0000-0000' }).expect(401);
    const res = await http.post('/receipt-reader/pair').send({ code, label: 'PC' }).expect(200);
    token = res.body.token;
    await http.post('/receipt-reader/pair').send({ code }).expect(401);
    const { rows } = await pglite.query<{ token_hash: string }>(
      'select token_hash from public.receipt_readers',
    );
    expect(rows[0].token_hash).not.toContain(token);
    // it opens nothing else, and a person's sign-in is not a computer
    await http.get(R).set(reader()).expect(401);
    await http.post('/receipt-reader/claim').set(as(owner)).expect(401);
    await http.post('/receipt-reader/claim').expect(401);
  });

  it('reads one, fills in what is sure, and leaves the rest blank with a note', async () => {
    await pglite.query("update public.receipts set read_status = 'off'");
    const id = await add('to read');
    await edit(id, { vendor: 'Typed by a person' });
    const job = await claim();
    expect(job).toMatchObject({ id, mimeType: 'application/pdf' });
    expect(await claim()).toBeNull();
    const file = await buffered(
      http.get(`/receipt-reader/jobs/${id}/file`).set(reader()).expect(200),
    );
    expect((file.body as Buffer).equals(pdf('to read'))).toBe(true);
    const other = await add('not this one');
    await http.get(`/receipt-reader/jobs/${other}/file`).set(reader()).expect(409);

    await http
      .post(`/receipt-reader/jobs/${id}/result`)
      .set(reader())
      .send({
        model: 'test',
        pages: 1,
        textLayer: true,
        transcript: 'STAPLES\n2026-03-04\nSubtotal 40.00\nGST 2.00\nTotal 42.00\nVISA',
        values: {
          docType: 'receipt',
          vendor: 'Staples',
          date: '2026-03-04',
          total: '42.00',
          gst: '2.00',
          otherTax: '7.77',
          currency: 'CAD',
          paymentMethod: 'credit',
          category: 'office',
        },
      })
      .expect(200);
    const e = await entry(id);
    expect(e).toMatchObject({
      status: 'to_review', // a person still has to confirm it
      readStatus: 'read',
      vendor: 'Typed by a person',
      totalCents: 4200,
      gstCents: 200,
      otherTaxCents: null, // it was not on the paper
      paymentMethod: 'credit',
    });
    expect(e.reading.fields.otherTaxCents).toMatchObject({ value: null, level: 'low' });
    expect(e.history[0]).toMatchObject({ actor: 'The shop computer', action: 'read' });
    await http.post(`/receipt-reader/jobs/${id}/result`).set(reader()).send({}).expect(409);
  });

  it('gives up after three tries, and can be asked again', async () => {
    const id = (await claim()).id as string;
    const fail = () =>
      http.post(`/receipt-reader/jobs/${id}/fail`).set(reader()).send({ error: 'Too dark' });
    await fail().expect(200);
    for (let i = 0; i < 2; i++) {
      expect((await claim()).id).toBe(id);
      await fail().expect(200);
    }
    expect(await claim()).toBeNull();
    expect(await entry(id)).toMatchObject({ readStatus: 'failed', readError: 'Too dark' });
    expect((await act(id, 'read-again')).status).toBe(200);
    expect((await claim()).id).toBe(id);
    // the computer was switched off: the job is free again after its time
    await pglite.query("update public.receipts set lease_until = now() - interval '1 minute'");
    expect((await claim()).id).toBe(id);
    await fail();
  });

  it('uses up no tries when Google Drive is in trouble, and lets the others go first', async () => {
    await pglite.query("update public.receipts set read_status = 'off'");
    const [first, second] = [await add('trouble'), await add('no trouble')];
    const waiting = async () => (await http.get(R).set(as(owner)).expect(200)).body.reading;
    expect(await waiting()).toBe(2);
    expect((await claim()).id).toBe(first);
    drive.down = true;
    await http.get(`/receipt-reader/jobs/${first}/file`).set(reader()).expect(502);
    drive.down = false;
    expect(await entry(first)).toMatchObject({ readStatus: 'waiting' });
    expect((await claim()).id).toBe(second);
    expect((await claim()).id).toBe(first);

    // a file that is gone is not handed out, and one a person has set aside is not counted as waiting
    drive.files.get(await driveId(first))!.trashed = true;
    await http.get(`/receipt-reader/jobs/${first}/file`).set(reader()).expect(404);
    expect(await claim()).toBeNull();
    await act(first, 'exclude', { reason: 'Test' });
    expect(await waiting()).toBe(1);
  });

  it('is shut out as soon as it is disconnected', async () => {
    const { readers } = (await http.get(`${R}/setup`).set(as(owner)).expect(200)).body;
    expect(readers).toMatchObject([{ label: 'PC', online: true }]);
    await http.delete(`${R}/readers/${readers[0].id}`).set(as(owner)).expect(200);
    await http.post('/receipt-reader/claim').set(reader()).expect(401);
  });
});

describe('what the accountant gets', () => {
  /** Reads a .zip the plain way: its directory at the end, then each file. */
  const unzip = (zip: Buffer) => {
    const files = new Map<string, Buffer>();
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    let at = zip.readUInt32LE(end + 16);
    for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
      const name = zip.toString('utf8', at + 46, at + 46 + zip.readUInt16LE(at + 28));
      const from = zip.readUInt32LE(at + 42);
      const start = from + 30 + zip.readUInt16LE(from + 26) + zip.readUInt16LE(from + 28);
      const body = zip.subarray(start, start + zip.readUInt32LE(at + 20));
      files.set(name, zip.readUInt16LE(at + 10) === 8 ? inflateRawSync(body) : body);
      at += 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    }
    return files;
  };
  const open = async (bytes: Buffer) => {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(bytes as unknown as Parameters<typeof book.xlsx.load>[0]);
    return book;
  };
  const cells = (sheet: ExcelJS.Worksheet) => {
    const out: string[] = [];
    sheet.eachRow((row) => row.eachCell((c) => out.push(c.text)));
    return out;
  };

  beforeAll(async () => {
    await confirmed('export 1', { receiptDate: '2022-02-03', vendor: 'A/B: "Shop"' });
    await confirmed('export 2', {
      receiptDate: '2022-02-04',
      category: 'meals',
      vendor: 'Noodle Bar',
      totalCents: 2100,
      gstCents: 100,
    });
    const aside = await add('export 3');
    await edit(aside, { ...complete, receiptDate: '2022-02-05', totalCents: 777 });
    await act(aside, 'exclude', { reason: 'Private' });
  });

  it('is a workbook by line of the form, that opens', async () => {
    const res = await buffered(
      http.get(`${R}/export.xlsx?year=2022`).set(as(accountant)).expect(200),
    );
    expect(res.headers['content-disposition']).toContain('Receipts 2022.xlsx');
    const book = await open(res.body as Buffer);
    expect(book.worksheets.map((s) => s.name)).toEqual([
      'Summary',
      'Costs',
      'Money in',
      'Still to check',
      'Not counted',
    ]);
    const summary = book.getWorksheet('Summary')!;
    let total: ExcelJS.Row | undefined;
    summary.eachRow((row) => {
      if (row.getCell(2).text === 'Total') total ??= row;
    });
    // 100.00 of office costs, and half of 20.00 of meals
    expect(total!.getCell(6).result).toBe(110);
    expect(total!.getCell(5).result).toBe(5.5);
    expect(cells(summary).join('\n')).toMatch(/accountant should check/i);
    expect(cells(book.getWorksheet('Costs')!)).toContain('Noodle Bar');
    expect(cells(book.getWorksheet('Not counted')!)).toContain('Private');
  });

  it('is a .zip with the workbook and every counted receipt, linked', async () => {
    const res = await buffered(
      http.get(`${R}/export.zip?year=2022`).set(as(accountant)).expect(200),
    );
    const files = unzip(res.body as Buffer);
    const names = [...files.keys()];
    const first = names.find((n) => n.includes('2022-02-03'))!;
    expect(first).toMatch(/^receipts\/R-\d{4} 2022-02-03 A B Shop 105\.00\.pdf$/);
    expect(files.get(first)!.equals(pdf('export 1'))).toBe(true);
    expect(names.some((n) => n.includes('2022-02-05'))).toBe(false); // set aside
    const book = await open(files.get('Receipts 2022.xlsx')!);
    const links: string[] = [];
    book
      .getWorksheet('Costs')!
      .eachRow((row) => row.eachCell((c) => c.hyperlink && links.push(decodeURI(c.hyperlink))));
    expect(links).toContain(first);
    const { rows } = await pglite.query<{ n: number }>(
      "select count(*)::int as n from public.admin_logs where action = 'receipts.exported'",
    );
    expect(rows[0].n).toBeGreaterThan(1);
  });

  it('says so, in the .zip and in the workbook, when a file is missing from Drive', async () => {
    const [file] = [...drive.files.values()].filter((f) => f.name === 'export 2.pdf');
    file.trashed = true;
    const res = await buffered(http.get(`${R}/export.zip?year=2022`).set(as(owner)).expect(200));
    const files = unzip(res.body as Buffer);
    expect(files.get('MISSING FILES.txt')!.toString()).toContain('Noodle Bar');
    expect([...files.keys()].filter((n) => n.includes('Noodle Bar'))).toEqual([]);
    const book = await open(files.get('Receipts 2022.xlsx')!);
    expect(cells(book.getWorksheet('Costs')!)).toContain('MISSING in Google Drive: export 2.pdf');
    expect(cells(book.getWorksheet('Summary')!).join()).toMatch(/1 without a good original file/);
  });

  it('tries a file again for the package, and says so when Google does not give it', async () => {
    shop.app.get(ReceiptDrive).waits = [0, 0];
    const [good] = [...drive.files.values()].filter((f) => f.name === 'export 1.pdf');
    drive.refuses.set(good.id, 1);
    drive.cuts.set(good.id, 1);
    const zip = async () =>
      unzip(
        (await buffered(http.get(`${R}/export.zip?year=2022`).set(as(owner)).expect(200)))
          .body as Buffer,
      );
    expect([...(await zip()).values()].some((b) => b.equals(good.bytes!))).toBe(true);
    drive.refuses.set(good.id, 3);
    const files = await zip();
    expect([...files.values()].some((b) => b.equals(good.bytes!))).toBe(false);
    expect(files.get('MISSING FILES.txt')!.toString()).toMatch(/did not give it this time/);
  });

  it('breaks the download off, instead of ending it as if complete, when Google stops answering', async () => {
    for (const f of drive.files.values()) drive.refuses.set(f.id, 3);
    await expect(buffered(http.get(`${R}/export.zip?year=2022`).set(as(owner)))).rejects.toThrow();
    drive.refuses.clear();
  });

  it('still makes the workbook when Google is down, and says the files were not checked', async () => {
    drive.down = true;
    try {
      const res = await buffered(
        http.get(`${R}/export.xlsx?year=2022`).set(as(accountant)).expect(200),
      );
      const book = await open(res.body as Buffer);
      expect(cells(book.getWorksheet('Summary')!).join()).toMatch(/could not be reached/);
      await http.get(`${R}/export.zip?year=2022`).set(as(owner)).expect(502);
    } finally {
      drive.down = false;
    }
  });
});
