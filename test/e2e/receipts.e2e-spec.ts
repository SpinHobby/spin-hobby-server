import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mockFetch, signUp } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
const { http, owner, staff, shopper, pglite } = shop;
const accountant = await signUp(pglite, 'books@example.com', 'accountant');
const as = (user: { auth: string }) => ({ Authorization: user.auth });
const R = '/admin/audit/receipts';

/** A pretend private bucket. */
const stored = new Map<string, { bytes: Buffer; headers: Headers }>();
const outside = mockFetch({
  'https://proj.supabase.co/storage/v1/object/': async (init, url) => {
    if (init?.method === 'POST') {
      const chunks: Uint8Array[] = [];
      for await (const c of init.body as unknown as AsyncIterable<Uint8Array>) chunks.push(c);
      stored.set(url.split('/object/')[1], {
        bytes: Buffer.concat(chunks),
        headers: new Headers(init.headers),
      });
      return {};
    }
    const found = stored.get(url.split('/object/authenticated/')[1]);
    return found
      ? new Response(new Uint8Array(found.bytes))
      : new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
  },
});
afterAll(async () => {
  outside.restore();
  await shop.close();
});

const pdf = (text: string) => Buffer.from(`%PDF-1.4\n${text}\n%%EOF`);
const upload = (user: { auth: string }, bytes: Buffer, name: string) =>
  http.post(R).set(as(user)).field('fileName', name).attach('file', bytes, 'x.bin');
const add = async (text: string, name = `${text}.pdf`) =>
  (await upload(owner, pdf(text), name).expect(200)).body.receipt.id as string;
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
    await upload(staff, pdf('no'), 'no.pdf').expect(403);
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

    await upload(accountant, pdf('nope'), 'nope.pdf').expect(403);
    await http
      .patch(`${R}/${id}`)
      .set(as(accountant))
      .send({ version: 1, vendor: 'X' })
      .expect(403);
    for (const action of ['confirm', 'exclude', 'reopen', 'read-again', 'not-duplicate', 'another'])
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
    const res = await upload(staff, pdf('by staff'), 'staff.pdf').expect(200);
    expect(res.body.duplicate).toBe(false);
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

describe('adding files', () => {
  it('keeps the original unchanged, in the private bucket, and gives it back the same', async () => {
    const bytes = pdf('the original');
    const res = await upload(owner, bytes, 'Émile – reçu.pdf').expect(200);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const file = stored.get(`receipts/${sha.slice(0, 2)}/${sha}.pdf`)!;
    expect(file.bytes.equals(bytes)).toBe(true);
    expect(file.headers.get('content-length')).toBe(String(bytes.length));
    expect([...stored.keys()].every((k) => k.startsWith('receipts/'))).toBe(true);

    const back = await buffered(
      http.get(`${R}/${res.body.receipt.id}/file`).set(as(owner)).expect(200),
    );
    expect((back.body as Buffer).equals(bytes)).toBe(true);
    expect(back.headers['content-type']).toBe('application/pdf');
    expect(back.headers['cache-control']).toBe('private, no-store');
    expect((await entry(res.body.receipt.id)).file.name).toBe('Émile – reçu.pdf');
    const { rows } = await pglite.query<{ public: boolean }>(
      "select public from storage.buckets where id = 'receipts'",
    );
    expect(rows).toEqual([{ public: false }]);
  });

  it('adds the same file only once, whatever its name', async () => {
    const first = await upload(owner, pdf('twice'), 'a.pdf').expect(200);
    const again = await upload(owner, pdf('twice'), 'b.pdf').expect(200);
    expect(again.body).toMatchObject({ duplicate: true, receipt: first.body.receipt });
  });

  it('goes by what the file is, not what it is called', async () => {
    const wrong = await upload(owner, Buffer.from('<html>hello there</html>'), 'bill.pdf');
    expect(wrong.status).toBe(415);
    await upload(owner, Buffer.alloc(0), 'empty.pdf').expect(400);
    await http.post(R).set(as(owner)).field('fileName', 'x').expect(400);
  });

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
      'uploaded',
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

  it('says so when a file is missing from storage', async () => {
    const sha = createHash('sha256').update(pdf('export 2')).digest('hex');
    stored.delete(`receipts/${sha.slice(0, 2)}/${sha}.pdf`);
    const res = await buffered(http.get(`${R}/export.zip?year=2022`).set(as(owner)).expect(200));
    expect(
      unzip(res.body as Buffer)
        .get('MISSING FILES.txt')!
        .toString(),
    ).toContain('Noodle Bar');
  });
});
