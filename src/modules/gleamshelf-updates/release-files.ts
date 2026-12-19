import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { AppError } from '../../common/errors.js';
import { isProduction, port, publicApiUrl } from '../../config/app.config.js';
import { supabaseServiceKey, supabaseUrl } from '../../config/supabase.config.js';
import { localUploadDir } from '../../config/storage.config.js';

export const RELEASE_BUCKET = 'gleamshelf-releases';
/** Each part stays under the bucket's 50 MB limit (the migration's file_size_limit). */
export const MAX_PART_BYTES = 50 * 1024 * 1024;
/** How long a download or upload link works. */
export const LINK_SECONDS = 60 * 60;

/** `<tag>/part-<n>`: the only file names a release has. */
export const PART_PATH = /^\d{4}\.\d{2}\.\d{2}\.\d{4}-[0-9a-f]{7,40}\/part-\d{1,2}$/;

type Op = 'get' | 'put';

/**
 * The release files: Supabase Storage's private bucket, reached through signed links, so the 50-200 MB downloads never pass
 * through our API. Without Supabase (local development only) they are kept on disk and served by this API, with links
 * signed the same way (see GleamshelfUpdatesController's files routes).
 */
@Injectable()
export class ReleaseFiles {
  private supabase() {
    const base = supabaseUrl();
    const key = supabaseServiceKey();
    if (base && key) return { base, key };
    if (isProduction())
      throw new AppError(
        'Release storage is not configured (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).',
        503,
      );
    return null;
  }

  private async call(path: string, body: unknown) {
    const { base, key } = this.supabase()!;
    const res = await fetch(`${base}/storage/v1/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new AppError(`Release storage answered ${res.status}.`, 502);
    return (await res.json()) as Record<string, unknown>;
  }

  /** A link to read one part, for an hour. */
  async downloadUrl(path: string): Promise<string> {
    const sb = this.supabase();
    if (!sb) return this.localUrl(path, 'get');
    const out = await this.call(`object/sign/${RELEASE_BUCKET}/${path}`, {
      expiresIn: LINK_SECONDS,
    });
    return `${sb.base}/storage/v1${String(out.signedURL)}`;
  }

  /** A link to upload one part with PUT (body: the bytes, application/octet-stream), for an hour. */
  async uploadUrl(path: string): Promise<string> {
    const sb = this.supabase();
    if (!sb) return this.localUrl(path, 'put');
    const out = await this.call(`object/upload/sign/${RELEASE_BUCKET}/${path}`, {});
    return `${sb.base}/storage/v1${String(out.url)}`;
  }

  /** The size of each file the release has, by path (to check every part arrived whole before publishing). */
  async sizes(tag: string): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    const sb = this.supabase();
    if (!sb) {
      const dir = join(localUploadDir(), RELEASE_BUCKET, tag);
      for (const name of await readdir(dir).catch(() => []))
        sizes.set(`${tag}/${name}`, (await stat(join(dir, name))).size);
      return sizes;
    }
    const { base, key } = sb;
    const res = await fetch(`${base}/storage/v1/object/list/${RELEASE_BUCKET}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: `${tag}/`, limit: 100 }),
    });
    if (!res.ok) throw new AppError(`Release storage answered ${res.status}.`, 502);
    for (const item of (await res.json()) as { name: string; metadata?: { size?: number } }[])
      sizes.set(`${tag}/${item.name}`, Number(item.metadata?.size ?? -1));
    return sizes;
  }

  // --- local development only: files on disk, links signed with a secret of this server's own ---

  private secret() {
    return `gleamshelf-releases:${supabaseServiceKey() ?? 'local'}:${port()}`;
  }

  private sign(path: string, op: Op, expires: number) {
    return createHmac('sha256', this.secret()).update(`${op}\n${path}\n${expires}`).digest('hex');
  }

  private localUrl(path: string, op: Op) {
    const expires = Math.floor(Date.now() / 1000) + LINK_SECONDS;
    const origin = (publicApiUrl() ?? `http://localhost:${port()}`).replace(/\/$/, '');
    return `${origin}/gleamshelf/updates/files/${path}?op=${op}&expires=${expires}&sig=${this.sign(path, op, expires)}`;
  }

  /** The file on disk a local link names, when the link is real and not expired; null otherwise. */
  localFile(path: string, op: Op, expires: string, sig: string): string | null {
    if (this.supabase() || !PART_PATH.test(path)) return null;
    const when = Number(expires);
    if (!Number.isInteger(when) || when < Date.now() / 1000) return null;
    const want = Buffer.from(this.sign(path, op, when));
    const got = Buffer.from(String(sig));
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    return join(localUploadDir(), RELEASE_BUCKET, path);
  }

  async saveLocal(file: string, body: Readable): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    await pipeline(body, createWriteStream(file));
  }
}
