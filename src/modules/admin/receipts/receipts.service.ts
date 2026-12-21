import { Injectable } from '@nestjs/common';
import { AppError, notFound } from '../../../common/errors.js';
import { shopDay } from '../../../common/shop-day.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import type { DriveFile } from '../../../integrations/google-drive/google-drive.client.js';
import type { AppUser } from '../../auth/auth.service.js';
import { AdminLog } from '../admin-log.service.js';
import { MAX_RECEIPT_BYTES } from './file-type.js';
import { READ_FIELDS, type Reading } from './reading.js';
import { CATEGORIES, categoryOf, DOC_TYPES, PAYMENT_METHODS } from './receipt-categories.js';
import {
  ReceiptDrive,
  type FileState,
  type Fingerprint,
  type KnownFile,
} from './receipt-drive.service.js';
import {
  claimOf,
  findDuplicates,
  missingFields,
  warningsOf,
  type GstSettings,
  type ReceiptValues,
} from './receipt-math.js';
import { API_NAME, FIELDS, parseChanges } from './receipt-values.js';

export interface ReceiptRow extends ReceiptValues, KnownFile {
  id: string;
  number: number;
  file_id: string;
  status: 'to_review' | 'confirmed' | 'excluded';
  exclude_reason: string | null;
  doc_type: string | null;
  payment_method: string | null;
  reference: string | null;
  note: string | null;
  edited_fields: string[];
  not_duplicate_of: string[];
  read_status: 'waiting' | 'reading' | 'read' | 'failed' | 'off';
  read_error: string | null;
  receipt_count: number | null;
  version: number;
  created_at: string;
  file_name: string;
  mime_type: string;
  file_state: FileState;
  crc32: number;
}

/** Every entry with its file; `reading` (large) is left out. */
const ROWS = `select r.id, r.number, r.file_id, r.status, r.exclude_reason, r.doc_type, r.vendor, r.receipt_date, r.currency, r.total_cents,
    r.gst_cents, r.other_tax_cents, r.cad_total_cents, r.payment_method, r.category, r.is_refund, r.business_percent, r.gst_number,
    r.reference, r.note, r.edited_fields, r.not_duplicate_of, r.read_status, r.read_error, (r.reading->>'receiptCount')::int as receipt_count,
    r.version, r.created_at, f.file_name, f.mime_type, f.bytes, f.crc32, f.sha256,
    f.drive_id, f.drive_revision, f.state as file_state
  from public.receipts r join public.receipt_files f on f.id = r.file_id`;

export const receiptLabel = (number: number) => `R-${String(number).padStart(4, '0')}`;
const VIEWS = [
  'all',
  'attention',
  'confirmed',
  'excluded',
  'duplicates',
  'gst_number',
  'file_problem',
] as const;
type View = (typeof VIEWS)[number];
const PAGE = 100;

/** One look takes in new files for this long, then answers; the page asks again until none are left. */
const LOOK_MS = 20_000;

interface FileRow extends KnownFile {
  id: string;
  state: FileState;
}

@Injectable()
export class ReceiptsService {
  constructor(
    private readonly db: Db,
    private readonly files: ReceiptDrive,
    private readonly log: AdminLog,
  ) {}

  // ---- looking ----------------------------------------------------------------------------------------------------------------------

  /** Everything the screen needs once: the choices, the GST settings, and the years there are receipts for. */
  async setup() {
    const [gst, years, drive] = await Promise.all([
      this.settings(),
      this.db.many<{ year: number }>(
        `select distinct extract(year from receipt_date)::int as year from public.receipts
          where receipt_date is not null order by year desc`,
      ),
      this.db.one<{ files: number; checked_at: string | null }>(
        `select (select count(*)::int from public.receipt_files) as files,
                (select folder_checked_at from public.receipt_settings where id) as checked_at`,
      ),
    ]);
    return {
      today: shopDay(),
      categories: CATEGORIES,
      paymentMethods: PAYMENT_METHODS,
      docTypes: DOC_TYPES,
      gst,
      years: years.map((y) => y.year),
      drive: {
        connected: this.files.isConnected(),
        folderUrl: this.files.folderUrl(),
        account: this.files.account(),
        files: drive?.files ?? 0,
        checkedAt: drive?.checked_at ?? null,
      },
      maxBytes: MAX_RECEIPT_BYTES,
    };
  }

  async settings(): Promise<GstSettings> {
    const row = await this.db.one<{
      gst_registered: boolean;
      gst_from: string | null;
      gst_method: 'regular' | 'quick';
    }>('select gst_registered, gst_from, gst_method from public.receipt_settings where id');
    return {
      registered: row?.gst_registered ?? true,
      from: row?.gst_from ?? null,
      method: row?.gst_method ?? 'regular',
    };
  }

  async saveSettings(owner: AppUser, gst: GstSettings) {
    await this.db.transaction(async (tx) => {
      await this.db.exec(
        `insert into public.receipt_settings (id, gst_registered, gst_from, gst_method) values (true, $1, $2, $3)
         on conflict (id) do update set gst_registered = excluded.gst_registered, gst_from = excluded.gst_from,
           gst_method = excluded.gst_method, updated_at = now()`,
        [gst.registered, gst.from, gst.method],
        tx,
      );
      await this.log.write(owner.id, 'receipts.gst_settings', 'receipts', { ...gst }, tx);
    });
    return this.settings();
  }

  /** Every entry, worked out. A few thousand small rows: the sums and the search for doubles need them together. */
  async all() {
    const [rows, gst] = await Promise.all([
      this.db.many<ReceiptRow>(`${ROWS} order by r.receipt_date desc nulls first, r.number desc`),
      this.settings(),
    ]);
    const today = shopDay();
    const twins = findDuplicates(rows);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return rows.map((row) => ({
      row,
      missing: missingFields(row),
      warnings: [
        ...(row.file_state === 'ok' ? [] : [`file_${row.file_state}`]),
        ...warningsOf(row, gst, today),
      ],
      claim: claimOf(row, gst),
      duplicates: (twins.get(row.id) ?? []).map((id) => byId.get(id)!),
    }));
  }

  /** One page of entries of a year (`2026`, `undated` or `all`), with counts for the filters and the year's sums. */
  async list(query: Record<string, unknown>) {
    const year = yearOf(query.year);
    const view = VIEWS.find((v) => v === query.view) ?? 'all';
    const category = typeof query.category === 'string' ? query.category : '';
    const terms = (typeof query.q === 'string' ? query.q : '')
      .slice(0, 100)
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const all = await this.all();
    const inYear = all.filter((e) => matchesYear(e.row, year));
    const picked = inYear.filter(({ row: r }) => {
      if (category && r.category !== category) return false;
      if (!terms.length) return true;
      const hay = [
        receiptLabel(r.number),
        r.vendor,
        r.reference,
        r.note,
        r.file_name,
        r.gst_number,
        r.receipt_date,
        r.total_cents === null ? '' : (r.total_cents / 100).toFixed(2),
      ]
        .join(' ')
        .toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    const shown = picked.filter((e) => inView(e, view));
    const offset = Math.max(0, Math.floor(Number(query.offset)) || 0);
    return {
      counts: Object.fromEntries(
        VIEWS.map((v) => [v, picked.filter((e) => inView(e, v)).length]),
      ) as Record<View, number>,
      total: shown.length,
      offset,
      pageSize: PAGE,
      receipts: shown.slice(offset, offset + PAGE).map(viewOf),
      // the order "Confirm and next" goes through
      ids: shown.map((e) => e.row.id),
      // a receipt with no date belongs to no year yet, so every year says how many are waiting
      undated: all.filter((e) => !e.row.receipt_date && e.row.status !== 'excluded').length,
      reading: all.filter(
        (e) => e.row.status === 'to_review' && ['waiting', 'reading'].includes(e.row.read_status),
      ).length,
      summary: summarise(inYear),
    };
  }

  /** One entry with what the computer read, its history, and the entries that share its file. */
  async get(id: string) {
    const entry = (await this.all()).find((e) => e.row.id === id);
    if (!entry) throw notFound('Receipt');
    const [extra, history, sameFile] = await Promise.all([
      this.db.one<{ reading: Reading | null }>(
        'select reading from public.receipts where id = $1',
        [id],
      ),
      this.db.many<{ actor: string; action: string; changes: object; created_at: string }>(
        'select actor, action, changes, created_at from public.receipt_history where receipt_id = $1 order by id desc',
        [id],
      ),
      this.db.many<{ id: string; number: number }>(
        'select id, number from public.receipts where file_id = $1 and id <> $2 order by number',
        [entry.row.file_id, id],
      ),
    ]);
    return {
      ...viewOf(entry),
      reading: extra?.reading ?? null,
      history: history.map(({ created_at, ...h }) => ({ ...h, at: created_at })),
      sameFile: sameFile.map((s) => ({ id: s.id, label: receiptLabel(s.number) })),
    };
  }

  /** The original file. Opening it is logged, like every document in Audit. */
  async file(user: AppUser, id: string) {
    const row = await this.row(id);
    const body = await this.open(row);
    try {
      await this.log.write(user.id, 'receipts.file_viewed', id, { name: row.file_name });
    } catch (error) {
      body.destroy();
      throw error;
    }
    return { body, mimeType: row.mime_type, name: row.file_name, bytes: Number(row.bytes) };
  }

  // ---- adding -----------------------------------------------------------------------------------------------------------------------

  /** Files that could not be taken in, by version: why, or null when it is worth trying again. Only saves work; lost at a restart. */
  private readonly trouble = new Map<string, string | null>();

  /**
   * Looks through the Drive folder: notices files that are gone, changed or back, and takes in new ones, one at a time, for a limited time
   * (`left` says how many are still waiting; ask again). The same content is never added twice, whatever it is called.
   */
  async look(user: AppUser) {
    const listed = await this.files.list();
    const known = await this.checkFiles(listed);
    const ids = new Set(known.map((f) => f.drive_id));
    const prints = new Set(known.map((f) => f.sha256));
    const added: { id: string; label: string }[] = [];
    const copies: { name: string; label: string }[] = [];
    const refused: { name: string; reason: string }[] = [];
    const until = Date.now() + LOOK_MS;
    let left = 0;
    // a file that gave trouble before goes last, so it can't keep the others waiting for ever
    const news = listed.filter((f) => !ids.has(f.id));
    const troubled = (f: DriveFile) => Number(this.trouble.get(versionKey(f)) === null);
    for (const file of news.sort((a, b) => troubled(a) - troubled(b))) {
      const name = cleanName(file.name);
      const isCopy = async (sha256: string) =>
        copies.push({ name, label: (await this.entryOfFile(sha256))?.label ?? '' });
      if (file.sha256Checksum && prints.has(file.sha256Checksum)) {
        await isCopy(file.sha256Checksum);
        continue;
      }
      const reason = this.files.refusal(file) ?? this.trouble.get(versionKey(file));
      if (reason) {
        refused.push({ name, reason });
        continue;
      }
      if (Date.now() > until) {
        left += 1;
        continue;
      }
      try {
        const print = await this.files.fingerprint(file);
        const id = await this.addFile(user, file, name, print);
        if (id) added.push(await this.brief(id));
        else await isCopy(print.sha256);
        prints.add(print.sha256);
      } catch (error) {
        // one file that can't be read does not stop the others; it is tried again at the next look
        if (!(error instanceof AppError)) throw error;
        if (this.trouble.size > 10_000) this.trouble.clear();
        // wrong kind or too large: stays so until there is another version of it
        const forGood = error.status === 413 || error.status === 415;
        this.trouble.set(versionKey(file), forGood ? error.message : null);
        refused.push({ name, reason: error.message });
      }
    }
    // only a finished look counts: an unfinished one goes on by itself when the page is opened again
    if (!left)
      await this.db.exec(
        `insert into public.receipt_settings (id, folder_checked_at) values (true, now())
         on conflict (id) do update set folder_checked_at = now()`,
      );
    return { added, copies, refused, left };
  }

  /** Compares every file we know with the folder, without adding any. Throws, and changes nothing, when the folder can't be read. */
  async checkFiles(listed?: DriveFile[]): Promise<FileRow[]> {
    const now = listed ?? (await this.files.list());
    const byId = new Map(now.map((f) => [f.id, f]));
    const bySha = new Map(
      now.flatMap((f): [string, DriveFile][] => (f.sha256Checksum ? [[f.sha256Checksum, f]] : [])),
    );
    const known = await this.db.many<FileRow>(
      'select id, drive_id, drive_revision, sha256, bytes, state from public.receipt_files',
    );
    const taken = new Set(known.map((f) => f.drive_id));
    for (const f of known) {
      const state = this.files.stateOf(f, byId.get(f.drive_id));
      // the same content is in the folder as another file (put there again): that one is the original from now on
      const twin = state === 'ok' ? undefined : bySha.get(f.sha256);
      if (twin && !taken.has(twin.id)) {
        const revision = twin.headRevisionId ?? null;
        await this.db.exec(
          `update public.receipt_files set drive_id = $2, drive_revision = $3, state = 'ok' where id = $1`,
          [f.id, twin.id, revision],
        );
        taken.add(twin.id);
        Object.assign(f, { drive_id: twin.id, drive_revision: revision, state: 'ok' });
      } else if (state !== f.state) {
        await this.setFileState(f, state);
        f.state = state;
      }
    }
    return known;
  }

  /** The original of an entry; an error that says why when Drive no longer has it as it was added. */
  async open(row: ReceiptRow) {
    const { state, body } = await this.files.open(row);
    // "ok" is only for a look through the folder to say: this file may have been moved out of it, and still open
    if (state !== 'ok' && state !== row.file_state) await this.setFileState(row, state);
    if (body) return body;
    if (state === 'missing')
      throw new AppError(
        'This file is not in the receipts folder in Google Drive any more. Put it back there.',
        404,
        'file_missing',
      );
    throw new AppError(
      'This file was changed in Google Drive after it was added.',
      409,
      'file_changed',
    );
  }

  /**
   * A person looked at the changed file in Drive and says it is the receipt from now on. Its new fingerprint is kept, the old one stays in
   * the history, and every entry of the file has to be checked again.
   */
  async acceptFile(user: AppUser, id: string, version: number) {
    const row = await this.row(id);
    if (row.version !== version) throw changedMeanwhile();
    const now = await this.files.find(row.drive_id);
    if (!now || this.files.stateOf(row, now) !== 'changed')
      throw new AppError('This is not a changed file any more. Look in the folder again.', 409);
    const refused = this.files.refusal(now);
    if (refused) throw new AppError(refused);
    const print = await this.files.fingerprint(now);
    const same = await this.entryOfFile(print.sha256);
    if (same && print.sha256 !== row.sha256)
      throw new AppError(`This file is now the same as ${same.label}.`, 409);
    await this.db.transaction(async (tx) => {
      const saved = await this.db.one(
        `update public.receipt_files set sha256 = $2, crc32 = $3, bytes = $4, mime_type = $5, drive_revision = $6, file_name = $7, state = 'ok'
          where id = $1 and sha256 = $8 returning id`,
        [
          row.file_id,
          print.sha256,
          print.crc32,
          print.bytes,
          print.mimeType,
          now.headRevisionId ?? null,
          cleanName(now.name),
          row.sha256,
        ],
        tx,
      );
      if (!saved) throw changedMeanwhile();
      const entries = await this.db.many<ReceiptRow>(
        `${ROWS} where r.file_id = $1 for update of r`,
        [row.file_id],
        tx,
      );
      for (const e of entries) {
        const changes: Record<string, { from: unknown; to: unknown }> = {
          fingerprint: { from: row.sha256, to: print.sha256 },
        };
        // what the computer read, or is reading now, was the old file: only what a person typed stays
        const cleared = READ_FIELDS.filter((field) => {
          const from = (e as unknown as Record<string, unknown>)[FIELDS[field].column];
          if (from === null || e.edited_fields.includes(field)) return false;
          changes[field] = { from, to: null };
          return true;
        }).map((field) => `${FIELDS[field].column} = null, `);
        await this.db.exec(
          `update public.receipts set ${cleared.join('')}version = version + 1, confirmed_by = null, confirmed_at = null, reading = null,
                  lease_until = null, status = case when status = 'confirmed' then 'to_review' else status end,
                  read_status = case when read_status = 'off' then 'off' else 'waiting' end, read_attempts = 0, read_error = null
            where id = $1`,
          [e.id],
          tx,
        );
        await this.addHistory(e.id, user, 'file_accepted', changes, tx);
      }
    });
    return this.get(id);
  }

  private setFileState(file: KnownFile, state: FileState) {
    return this.db.exec('update public.receipt_files set state = $2 where drive_id = $1', [
      file.drive_id,
      state,
    ]);
  }

  /** Keeps a new file and makes its first entry; null when the same content (or the same Drive file) was added a moment ago. */
  private addFile(user: AppUser, file: DriveFile, name: string, print: Fingerprint) {
    return this.db.transaction(async (tx) => {
      const saved = await this.db.one<{ id: string }>(
        `insert into public.receipt_files (sha256, crc32, file_name, mime_type, bytes, drive_id, drive_revision, uploaded_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing returning id`,
        [
          print.sha256,
          print.crc32,
          name,
          print.mimeType,
          print.bytes,
          file.id,
          file.headRevisionId ?? null,
          user.id,
        ],
        tx,
      );
      return saved && (await this.insertEntry(saved.id, user, 'added', 'waiting', tx));
    });
  }

  /** Another entry from the same file, for a scan with several receipts on it. */
  async addFromSameFile(user: AppUser, id: string) {
    const row = await this.row(id);
    const made = await this.db.transaction((tx) =>
      this.insertEntry(row.file_id, user, 'added_from_same_file', 'off', tx),
    );
    return this.brief(made);
  }

  // ---- changing ---------------------------------------------------------------------------------------------------------------------

  async update(user: AppUser, id: string, body: unknown) {
    const { version, values } = parseChanges(body);
    await this.change(user, id, 'edited', version, (row) => {
      if (row.status !== 'to_review')
        throw new AppError('This entry is finished. Press "Change it" first.', 409);
      return values;
    });
    return this.get(id);
  }

  /** A person says the entry is right: only when nothing the return needs is missing. */
  async confirm(user: AppUser, id: string, version: number) {
    await this.change(user, id, 'confirmed', version, (row) => {
      if (row.status !== 'to_review') throw new AppError('This entry is already finished.', 409);
      const missing = missingFields(row);
      if (missing.length)
        throw new AppError('Some values are still missing.', 422, 'incomplete', { missing });
      return { status: 'confirmed', confirmed_by: user.id, confirmed_at: new Date().toISOString() };
    });
    return this.get(id);
  }

  /** Sets an entry aside: not counted, but kept, with its file and the reason. */
  async exclude(user: AppUser, id: string, version: number, reason: string) {
    await this.change(user, id, 'set_aside', version, (row) => {
      if (row.status === 'excluded') throw new AppError('This entry is already set aside.', 409);
      return { status: 'excluded', exclude_reason: reason, confirmed_by: null, confirmed_at: null };
    });
    return this.get(id);
  }

  /** Back to "to check", from confirmed or set aside. */
  async reopen(user: AppUser, id: string, version: number) {
    await this.change(user, id, 'reopened', version, () => ({
      status: 'to_review',
      exclude_reason: null,
      confirmed_by: null,
      confirmed_at: null,
    }));
    return this.get(id);
  }

  /** The two entries look alike but are different purchases. */
  async notDuplicate(user: AppUser, id: string, otherId: string, version: number) {
    const other = await this.row(otherId);
    await this.change(
      user,
      id,
      'not_duplicate',
      version,
      (row) => ({ not_duplicate_of: [...new Set([...row.not_duplicate_of, otherId])] }),
      { with: receiptLabel(other.number) },
    );
    return this.get(id);
  }

  /** Puts the file back in the queue for the shop's computer. Values a person typed stay. */
  async readAgain(user: AppUser, id: string, version: number) {
    await this.change(user, id, 'read_again', version, (row) => {
      if (row.status !== 'to_review') throw new AppError('This entry is finished.', 409);
      return { read_status: 'waiting', read_attempts: 0, read_error: null };
    });
    return this.get(id);
  }

  /** What the shop's computer read. Fills only what is empty and no person has touched, and only what it is sure of. */
  async applyReading(id: string, reading: Reading) {
    await this.change(null, id, 'read', null, (row) => {
      const values: Record<string, unknown> = {
        reading: JSON.stringify(reading),
        read_status: 'read',
        read_error: null,
        lease_until: null,
      };
      if (row.status !== 'to_review') return values;
      for (const field of READ_FIELDS) {
        const read = reading.fields[field];
        if (!read || read.level === 'low' || read.value === null) continue;
        const { column, check } = FIELDS[field];
        const now = (row as unknown as Record<string, unknown>)[column];
        if (now !== null || row.edited_fields.includes(field)) continue;
        values[column] = check(read.value);
      }
      return values;
    });
  }

  /** The category last confirmed for a vendor. */
  async categoryForVendors(): Promise<(vendor: string) => string | null> {
    const rows = await this.db.many<{ vendor: string; category: string }>(
      `select distinct on (lower(vendor)) lower(vendor) as vendor, category from public.receipts
        where status = 'confirmed' and vendor is not null order by lower(vendor), confirmed_at desc`,
    );
    const map = new Map(rows.map((r) => [r.vendor, r.category]));
    return (vendor) => map.get(vendor.trim().toLowerCase()) ?? null;
  }

  // ---- shared -----------------------------------------------------------------------------------------------------------------------

  async row(id: string, tx?: Queryable, lock = false) {
    const row = await this.db.one<ReceiptRow>(
      `${ROWS} where r.id = $1${lock ? ' for update of r' : ''}`,
      [id],
      tx,
    );
    if (!row) throw notFound('Receipt');
    return row;
  }

  /**
   * Every change to an entry's values goes through here: it is checked against the version the person was looking at (so nobody undoes or
   * confirms something they have not seen), and what changed is kept in the entry's history. No person (null): the shop's computer.
   */
  private async change(
    actor: AppUser | null,
    id: string,
    action: string,
    version: number | null,
    work: (row: ReceiptRow) => Record<string, unknown>,
    note: Record<string, unknown> = {},
  ) {
    await this.db.transaction(async (tx) => {
      const row = await this.row(id, tx, true);
      if (version !== null && row.version !== version) throw changedMeanwhile();
      const values = work(row);
      const before = row as unknown as Record<string, unknown>;
      const changes: Record<string, unknown> = { ...note };
      const touched: string[] = [];
      for (const [column, to] of Object.entries(values)) {
        const name = column === 'exclude_reason' ? 'reason' : API_NAME[column];
        if (!name || (before[column] ?? null) === (to ?? null)) continue;
        changes[name] = { from: before[column] ?? null, to };
        touched.push(name);
      }
      if (action === 'edited') {
        if (!touched.length) return;
        values.edited_fields = [...new Set([...row.edited_fields, ...touched])];
      }
      const columns = Object.keys(values);
      const sets = columns.map((c, i) => `${c} = $${i + 2}`).join(', ');
      await this.db.exec(
        `update public.receipts set version = version + 1, ${sets} where id = $1`,
        [id, ...columns.map((c) => values[c])],
        tx,
      );
      await this.addHistory(id, actor, action, changes, tx);
    });
  }

  private addHistory(
    id: string,
    actor: AppUser | null,
    action: string,
    changes: object,
    tx: Queryable,
  ) {
    return this.db.exec(
      'insert into public.receipt_history (receipt_id, actor_id, actor, action, changes) values ($1, $2, $3, $4, $5)',
      [id, actor?.id ?? null, actor?.email ?? 'The shop computer', action, JSON.stringify(changes)],
      tx,
    );
  }

  private async insertEntry(
    fileId: string,
    user: AppUser,
    action: string,
    readStatus: 'waiting' | 'off',
    tx: Queryable,
  ) {
    const made = (await this.db.one<{ id: string }>(
      'insert into public.receipts (file_id, read_status, created_by) values ($1, $2, $3) returning id',
      [fileId, readStatus, user.id],
      tx,
    ))!;
    await this.addHistory(made.id, user, action, {}, tx);
    return made.id;
  }

  private async brief(id: string) {
    const r = await this.row(id);
    return { id: r.id, label: receiptLabel(r.number) };
  }

  private async entryOfFile(sha256: string) {
    const row = await this.db.one<{ id: string; number: number }>(
      `select r.id, r.number from public.receipts r join public.receipt_files f on f.id = r.file_id
        where f.sha256 = $1 order by r.number limit 1`,
      [sha256],
    );
    return row && { id: row.id, label: receiptLabel(row.number) };
  }
}

const versionKey = (f: DriveFile) => `${f.id} ${f.headRevisionId ?? f.modifiedTime}`;

const changedMeanwhile = () =>
  new AppError(
    'Someone else, or the computer, changed this entry. Look at the new values and try again.',
    409,
    'changed',
  );

export type Entry = Awaited<ReturnType<ReceiptsService['all']>>[number];

function inView(e: Entry, view: View): boolean {
  const { status } = e.row;
  switch (view) {
    case 'all':
      return true;
    case 'confirmed':
      return status === 'confirmed';
    case 'excluded':
      return status === 'excluded';
    case 'duplicates':
      return e.duplicates.length > 0;
    case 'gst_number':
      return status !== 'excluded' && e.warnings.includes('gst_number');
    case 'file_problem':
      return status !== 'excluded' && e.row.file_state !== 'ok';
    case 'attention':
      return (
        status === 'to_review' ||
        (status === 'confirmed' && (e.duplicates.length > 0 || e.row.file_state !== 'ok'))
      );
  }
}

/** '2026', 'undated' or 'all'; anything else is refused. */
export function yearOf(value: unknown): string {
  if (value === undefined || value === '' || value === 'all') return 'all';
  if (typeof value === 'string' && (value === 'undated' || /^20\d{2}$/.test(value))) return value;
  throw new AppError('Choose a year.');
}
export const matchesYear = (r: ReceiptRow, year: string) =>
  year === 'all' ||
  (year === 'undated' ? !r.receipt_date : (r.receipt_date?.startsWith(`${year}-`) ?? false));

function viewOf({ row: r, missing, warnings, claim, duplicates }: Entry) {
  return {
    id: r.id,
    label: receiptLabel(r.number),
    status: r.status,
    excludeReason: r.exclude_reason,
    docType: r.doc_type,
    vendor: r.vendor,
    receiptDate: r.receipt_date,
    currency: r.currency,
    totalCents: r.total_cents,
    gstCents: r.gst_cents,
    otherTaxCents: r.other_tax_cents,
    cadTotalCents: r.cad_total_cents,
    paymentMethod: r.payment_method,
    category: r.category,
    isRefund: r.is_refund,
    businessPercent: r.business_percent,
    gstNumber: r.gst_number,
    reference: r.reference,
    note: r.note,
    readStatus: r.read_status,
    readError: r.read_error,
    receiptCount: r.receipt_count,
    version: r.version,
    addedAt: r.created_at,
    file: {
      name: r.file_name,
      mimeType: r.mime_type,
      bytes: Number(r.bytes),
      state: r.file_state,
      // opens only for a Google account the folder is shared with
      driveUrl: `https://drive.google.com/file/d/${encodeURIComponent(r.drive_id)}/view`,
    },
    missing,
    warnings,
    claim,
    duplicates: duplicates.map((d) => ({
      id: d.id,
      label: receiptLabel(d.number),
      vendor: d.vendor,
      receiptDate: d.receipt_date,
    })),
  };
}

export interface SummaryLine {
  key: string;
  line: string;
  label: string;
  group: string;
  claimPercent: number;
  count: number;
  /** Paid (or received) in all, in Canadian dollars. */
  totalCents: number;
  /** GST to claim back, or collected on income. */
  gstCents: number;
  /** The amount for the return. */
  amountCents: number;
}

/** The sums of the confirmed entries, by line of the tax form, in the form's order. */
export function summarise(entries: Entry[]) {
  const lines: SummaryLine[] = [];
  for (const { key, line, label, group, claimPercent } of CATEGORIES) {
    const claims = entries.flatMap(({ row, claim }) =>
      row.status === 'confirmed' && row.category === key && claim ? [claim] : [],
    );
    if (!claims.length) continue;
    lines.push({
      key,
      line,
      label,
      group,
      claimPercent,
      count: claims.length,
      totalCents: claims.reduce((t, c) => t + c.totalCents, 0),
      gstCents: claims.reduce((t, c) => t + c.gstCountedCents, 0),
      amountCents: claims.reduce((t, c) => t + c.amountCents, 0),
    });
  }
  const total = (groups: string[], field: 'amountCents' | 'gstCents') =>
    lines.filter((l) => groups.includes(l.group)).reduce((t, l) => t + l[field], 0);
  const costs = ['stock', 'expense', 'home'];
  return {
    lines,
    confirmed: entries.filter((e) => e.row.status === 'confirmed').length,
    toReview: entries.filter((e) => e.row.status === 'to_review').length,
    costsCents: total(costs, 'amountCents'),
    equipmentCents: total(['asset'], 'amountCents'),
    gstBackCents: total([...costs, 'asset'], 'gstCents'),
    incomeCents: total(['income'], 'amountCents'),
    gstCollectedCents: total(['income'], 'gstCents'),
  };
}
export const isIncome = (e: Entry) => categoryOf(e.row.category)?.group === 'income';

/** A file name without folders or control characters, at most 200 characters. */
function cleanName(name: string) {
  const last = name
    .replace(/\p{Cc}/gu, '')
    .split(/[\\/]/)
    .at(-1)!
    .trim();
  return last.slice(-200) || 'receipt';
}
