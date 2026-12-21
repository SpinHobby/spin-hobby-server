import { Injectable } from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { AppError } from '../../../common/errors.js';
import { isProduction } from '../../../config/app.config.js';
import { localPrivateDir } from '../../../config/storage.config.js';
import { supabaseServiceKey, supabaseUrl } from '../../../config/supabase.config.js';

/** The PRIVATE bucket. Never the product-images one, which anyone can read. */
export const RECEIPTS_BUCKET = 'receipts';

/**
 * The original receipt files. They go in and out as streams, so a file never sits whole in the server's memory (it has 512 MB). There is
 * no way to change or delete one here, on purpose.
 */
@Injectable()
export class ReceiptFiles {
  /** Stores the file at `from` (on this server's disk). `path` is made from the file's fingerprint, so storing it again changes nothing. */
  async save(from: string, path: string, mimeType: string, bytes: number): Promise<void> {
    const remote = this.remote();
    if (!remote) {
      const to = this.local(path);
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      return;
    }
    const res = await fetch(`${remote.base}/storage/v1/object/${RECEIPTS_BUCKET}/${path}`, {
      method: 'POST',
      headers: {
        ...remote.headers,
        'Content-Type': mimeType,
        'Content-Length': String(bytes),
        'x-upsert': 'true',
      },
      body: Readable.toWeb(createReadStream(from)) as ReadableStream,
      duplex: 'half',
      signal: AbortSignal.timeout(120_000),
    } as RequestInit).catch(() => null);
    if (!res?.ok)
      throw new AppError(
        `The file could not be stored (${res ? res.status : 'storage did not answer'}). Try again.`,
        502,
      );
  }

  /** The file as a stream, or null when storage does not have it. */
  async open(path: string): Promise<Readable | null> {
    const remote = this.remote();
    if (!remote) {
      const file = this.local(path);
      return (await stat(file).catch(() => null)) ? createReadStream(file) : null;
    }
    const res = await fetch(
      `${remote.base}/storage/v1/object/authenticated/${RECEIPTS_BUCKET}/${path}`,
      { headers: remote.headers, signal: AbortSignal.timeout(120_000) },
    ).catch(() => null);
    // Supabase answers 400 for a file that is not there
    if (res && (res.status === 404 || res.status === 400)) return null;
    if (!res?.ok || !res.body)
      throw new AppError("The file storage couldn't be reached. Try again in a moment.", 502);
    return Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
  }

  private remote() {
    const base = supabaseUrl();
    const key = supabaseServiceKey();
    if (base && key) return { base, headers: { Authorization: `Bearer ${key}`, apikey: key } };
    if (isProduction())
      throw new AppError(
        'File storage is not configured (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).',
        503,
      );
    return null;
  }

  private local(path: string) {
    return join(localPrivateDir(), RECEIPTS_BUCKET, path);
  }
}
