import {
  createParamDecorator,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { AppError, notFound, unauthorized } from '../../../common/errors.js';
import { shopDay } from '../../../common/shop-day.js';
import { port, publicApiUrl } from '../../../config/app.config.js';
import { Db } from '../../../database/db.service.js';
import { AdminLog } from '../admin-log.service.js';
import { checkReading } from './reading.js';
import { CATEGORIES } from './receipt-categories.js';
import { ReceiptsService } from './receipts.service.js';

const TOKEN_PREFIX = 'rcpt_';
const CODE_MINUTES = 10;
const LEASE_MINUTES = 15;
const MAX_ATTEMPTS = 3;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

/**
 * The shop's own computers that read receipts (scripts/receipt-reader.mjs, with a free model that runs on that computer). They have a
 * token of their own, not the Gleamshelf app's: a computer that makes product photos must not be able to open receipts. A computer only
 * gets the file of the receipt it is reading right now.
 */
@Injectable()
export class ReceiptReadersService {
  /** When wrong codes were tried: after too many in ten minutes nothing is accepted, so a code can't be found by trying them all. */
  private misses: number[] = [];

  constructor(
    private readonly db: Db,
    private readonly receipts: ReceiptsService,
    private readonly log: AdminLog,
  ) {}

  // ---- connecting a computer

  async startPairing(ownerId: string) {
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000).toISOString();
    await this.db.transaction(async (tx) => {
      await this.db.exec(
        'delete from public.receipt_reader_codes where created_by = $1 or expires_at < now()',
        [ownerId],
        tx,
      );
      await this.db.exec(
        'insert into public.receipt_reader_codes (code_hash, created_by, expires_at) values ($1, $2, $3)',
        [sha(code), ownerId, expiresAt],
        tx,
      );
    });
    await this.log.write(ownerId, 'receipts.reader_code', 'receipts');
    return {
      code: `${code.slice(0, 4)}-${code.slice(4)}`,
      expiresAt,
      server: (publicApiUrl() ?? `http://localhost:${port()}`).replace(/\/$/, ''),
    };
  }

  /** Trades the code for a token, shown once; only its hash is kept. */
  async pair(body: unknown) {
    const { code, label } = (body ?? {}) as { code?: unknown; label?: unknown };
    const now = Date.now();
    this.misses = this.misses.filter((t) => now - t < CODE_MINUTES * 60_000);
    if (this.misses.length >= 20)
      throw new AppError('Too many wrong codes. Wait ten minutes and ask for a new code.', 429);
    const digits = typeof code === 'string' ? code.replace(/\D/g, '') : '';
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const by = await this.db.transaction(async (tx) => {
      const row = await this.db.one<{ created_by: string }>(
        'delete from public.receipt_reader_codes where code_hash = $1 and expires_at > now() returning created_by',
        [sha(digits)],
        tx,
      );
      if (!row) return null;
      const name = typeof label === 'string' ? label.trim().slice(0, 80) : '';
      await this.db.exec(
        'insert into public.receipt_readers (token_hash, label, created_by) values ($1, $2, $3)',
        [sha(token), name || 'Computer', row.created_by],
        tx,
      );
      return row.created_by;
    });
    if (!by) {
      this.misses.push(now);
      throw new AppError('This code is wrong or too old. Ask for a new one.', 401);
    }
    await this.log.write(by, 'receipts.reader_connected', 'receipts');
    return { token };
  }

  async authenticate(token: string) {
    if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
    return this.db.one<{ id: string }>(
      'update public.receipt_readers set last_used_at = now() where token_hash = $1 and revoked_at is null returning id',
      [sha(token)],
    );
  }

  async list() {
    const rows = await this.db.many<{ id: string; label: string; last_used_at: string | null }>(
      'select id, label, last_used_at from public.receipt_readers where revoked_at is null order by created_at',
    );
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      lastSeenAt: r.last_used_at,
      // it asks for work every 20 seconds, and is silent while it reads one receipt
      online: !!r.last_used_at && Date.now() - Date.parse(r.last_used_at) < 5 * 60_000,
    }));
  }

  async disconnect(ownerId: string, id: string) {
    const row = await this.db.one(
      'update public.receipt_readers set revoked_at = now() where id = $1 and revoked_at is null returning id',
      [id],
    );
    if (!row) throw notFound('Computer');
    await this.log.write(ownerId, 'receipts.reader_disconnected', id);
  }

  // ---- the work. Taking or losing a job changes no value of the entry, so its version stays: a person editing it is not disturbed.

  /** The next receipt to read, held for this computer for 15 minutes; null when there is none. */
  async claim(readerId: string) {
    await this.db.exec(
      `update public.receipts set lease_until = null,
              read_status = case when read_attempts >= ${MAX_ATTEMPTS} then 'failed' else 'waiting' end,
              read_error = case when read_attempts >= ${MAX_ATTEMPTS} then 'The computer stopped before it was done.' end
        where read_status = 'reading' and lease_until < now()`,
    );
    const job = await this.db.one<{ id: string }>(
      `update public.receipts set read_status = 'reading', read_attempts = read_attempts + 1, reader_id = $1,
              lease_until = now() + interval '${LEASE_MINUTES} minutes'
        where id = (select r.id from public.receipts r join public.receipt_files f on f.id = r.file_id
                     where r.read_status = 'waiting' and r.status = 'to_review' and f.state = 'ok'
                     order by r.lease_until nulls first, r.created_at, r.number limit 1 for update of r skip locked)
        returning id`,
      [readerId],
    );
    if (!job) return null;
    const row = await this.receipts.row(job.id);
    return {
      id: row.id,
      mimeType: row.mime_type,
      bytes: Number(row.bytes),
      categories: CATEGORIES.map((c) => ({ key: c.key, label: c.label, hint: c.hint })),
    };
  }

  async file(readerId: string, id: string) {
    const row = await this.held(readerId, id);
    const body = await this.receipts.open(row).catch(async (error: unknown) => {
      // Google Drive's trouble, not the paper's: no try is used up, and the others go first (`lease_until` is their order)
      await this.db.exec(
        `update public.receipts set read_status = 'waiting', read_attempts = greatest(read_attempts - 1, 0), lease_until = now()
          where id = $1 and read_status = 'reading'`,
        [id],
      );
      throw error;
    });
    return { body, mimeType: row.mime_type, bytes: Number(row.bytes) };
  }

  async result(readerId: string, id: string, body: unknown) {
    await this.held(readerId, id);
    const categoryForVendor = await this.receipts.categoryForVendors();
    await this.receipts.applyReading(
      id,
      checkReading(body, { today: shopDay(), categoryForVendor }),
    );
  }

  /** It could not read this one: tried again until the third time, then a person types the values. */
  async fail(readerId: string, id: string, body: unknown) {
    await this.held(readerId, id);
    const raw = (body as { error?: unknown } | null)?.error;
    const error = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 500) : 'Not readable';
    await this.db.exec(
      `update public.receipts set lease_until = null, read_error = $2,
              read_status = case when read_attempts >= ${MAX_ATTEMPTS} then 'failed' else 'waiting' end where id = $1`,
      [id, error],
    );
  }

  private async held(readerId: string, id: string) {
    const held = await this.db.one(
      "select id from public.receipts where id = $1 and reader_id = $2 and read_status = 'reading'",
      [id, readerId],
    );
    if (!held) throw new AppError('This receipt is not yours to read any more.', 409);
    return this.receipts.row(id);
  }
}

type ReaderRequest = Request & { receiptReader?: string };

/** The routes a connected computer calls: they need its token, not a signed-in person. */
@Injectable()
export class ReceiptReaderGuard implements CanActivate {
  constructor(private readonly readers: ReceiptReadersService) {}

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<ReaderRequest>();
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const found = token ? await this.readers.authenticate(token) : null;
    if (!found) throw unauthorized();
    req.receiptReader = found.id;
    return true;
  }
}
export const ReaderId = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) =>
    ctx.switchToHttp().getRequest<ReaderRequest>().receiptReader!,
);
