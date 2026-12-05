import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '../../../common/errors.js';
import { isProduction, port, publicApiUrl } from '../../../config/app.config.js';
import { supabaseServiceKey, supabaseUrl } from '../../../config/supabase.config.js';
import { localUploadDir } from '../../../config/storage.config.js';
import { MAX_MODEL_BYTES } from './model-job-rules.js';

export const MODEL_BUCKET = 'product-models';
export const MODEL_TYPE = 'model/gltf-binary';
/** How long an upload address works. */
export const UPLOAD_SECONDS = 60 * 60;
/** `<job id>/<first 16 hex of the file's sha256>.glb`: the only file names the bucket has. */
export const MODEL_PATH = /^[0-9a-f-]{36}\/[0-9a-f]{16}\.glb$/;

export const modelPath = (jobId: string, sha256: string) => `${jobId}/${sha256.slice(0, 16)}.glb`;

/**
 * The made model files: Supabase Storage's public product-models bucket, written through a signed upload address so the file never
 * passes through our API (like the Gleamshelf installer's release files, release-files.ts). Without Supabase (local development only)
 * they are kept in the local upload folder, written through this API behind an address signed the same way, and read from /uploads
 * like the local photos, so a website running on this computer can load them.
 */
@Injectable()
export class ModelFiles {
  private supabase() {
    const base = supabaseUrl();
    const key = supabaseServiceKey();
    if (base && key) return { base, key };
    if (isProduction())
      throw new AppError(
        'Model storage is not configured (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).',
        503,
      );
    return null;
  }

  private origin() {
    return (publicApiUrl() ?? `http://localhost:${port()}`).replace(/\/$/, '');
  }

  /** The address shoppers' browsers will load the file from. */
  publicUrl(path: string): string {
    const sb = this.supabase();
    return sb
      ? `${sb.base}/storage/v1/object/public/${MODEL_BUCKET}/${path}`
      : `${this.origin()}/uploads/${MODEL_BUCKET}/${path}`;
  }

  /** Where to PUT the file (for an hour), and the headers to send with it. */
  async uploadUrl(path: string): Promise<{ uploadUrl: string; headers: Record<string, string> }> {
    const headers = { 'Content-Type': MODEL_TYPE };
    const sb = this.supabase();
    if (!sb) {
      const expires = Math.floor(Date.now() / 1000) + UPLOAD_SECONDS;
      return {
        uploadUrl: `${this.origin()}/gleamshelf/model-jobs/files/${path}?expires=${expires}&sig=${this.sign(path, expires)}`,
        headers,
      };
    }
    // the same file sent again (a retried job) replaces the one already there
    const res = await fetch(`${sb.base}/storage/v1/object/upload/sign/${MODEL_BUCKET}/${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sb.key}`,
        apikey: sb.key,
        'Content-Type': 'application/json',
        'x-upsert': 'true',
      },
      body: '{}',
    });
    if (!res.ok) throw new AppError(`Model storage answered ${res.status}.`, 502);
    const out = (await res.json()) as { url?: string };
    return { uploadUrl: `${sb.base}/storage/v1${String(out.url)}`, headers };
  }

  /** The stored file's size in bytes; null when it is not there. */
  async size(path: string): Promise<number | null> {
    const sb = this.supabase();
    if (!sb) {
      const s = await stat(join(localUploadDir(), MODEL_BUCKET, path)).catch(() => null);
      return s?.isFile() ? s.size : null;
    }
    const [folder, name] = path.split('/');
    const res = await fetch(`${sb.base}/storage/v1/object/list/${MODEL_BUCKET}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sb.key}`,
        apikey: sb.key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prefix: `${folder}/`, search: name, limit: 100 }),
    });
    if (!res.ok) throw new AppError(`Model storage answered ${res.status}.`, 502);
    const item = ((await res.json()) as { name: string; metadata?: { size?: number } }[]).find(
      (i) => i.name === name,
    );
    return item ? Number(item.metadata?.size ?? -1) : null;
  }

  /** Deletes a stored file; nothing happens when it is not there. */
  async remove(path: string): Promise<void> {
    if (!MODEL_PATH.test(path)) return;
    const sb = this.supabase();
    if (!sb) {
      await rm(join(localUploadDir(), MODEL_BUCKET, path), { force: true });
      return;
    }
    const res = await fetch(`${sb.base}/storage/v1/object/${MODEL_BUCKET}/${path}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${sb.key}`, apikey: sb.key },
    });
    // Storage answers 400 or 404 for a file that is not there
    if (!res.ok && res.status !== 400 && res.status !== 404)
      throw new AppError(`Model storage answered ${res.status}.`, 502);
  }

  // --- local development only: files on disk, upload addresses signed with a secret of this server's own ---

  private sign(path: string, expires: number) {
    return createHmac('sha256', `product-models:${supabaseServiceKey() ?? 'local'}:${port()}`)
      .update(`put\n${path}\n${expires}`)
      .digest('hex');
  }

  /** The file on disk a local upload address names, when the address is real and not expired; null otherwise. */
  localFile(path: string, expires: string, sig: string): string | null {
    if (this.supabase() || !MODEL_PATH.test(path)) return null;
    const when = Number(expires);
    if (!Number.isInteger(when) || when < Date.now() / 1000) return null;
    const want = Buffer.from(this.sign(path, when));
    const got = Buffer.from(String(sig));
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    return join(localUploadDir(), MODEL_BUCKET, path);
  }

  /** Writes the uploaded bytes, stopping (and keeping nothing) past 30 MB. */
  async saveLocal(file: string, body: Readable): Promise<number> {
    await mkdir(dirname(file), { recursive: true });
    let total = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _enc, done) {
        total += chunk.length;
        if (total > MAX_MODEL_BYTES) done(new AppError('A model file must be at most 30 MB.', 413));
        else done(null, chunk);
      },
    });
    try {
      await pipeline(body, limit, createWriteStream(file));
    } catch (error) {
      await rm(file, { force: true });
      throw error;
    }
    return total;
  }
}
