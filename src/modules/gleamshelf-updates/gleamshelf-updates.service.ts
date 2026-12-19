import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { AppError, notFound } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import type { NewReleaseDto } from './dto/updates.dto.js';
import { ReleaseFiles } from './release-files.js';

/** Update keys start with this, so a key pasted in the wrong place is easy to recognise. */
export const KEY_PREFIX = 'gsu_';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

interface Part {
  path: string;
  sha256: string;
  size: number;
}
interface ReleaseRow {
  tag: string;
  sha256: string;
  size: string | number;
  parts: Part[];
  notes: string;
  published_at: string | null;
  withdrawn_at: string | null;
}

/**
 * Updates for the Gleamshelf app on shops' computers. Each shop's app carries its own key (built into its disk image), asks
 * for the newest release and gets short-lived links to its parts. We publish with the publish key (GLEAMSHELF_PUBLISH_KEY):
 * start a release, upload its parts to the links that gives, then publish it.
 */
@Injectable()
export class GleamshelfUpdatesService {
  constructor(
    private readonly db: Db,
    private readonly files: ReleaseFiles,
  ) {}

  // --- keys ---

  /** A new key for a shop. The key itself is only ever shown here: we keep its hash. */
  async createKey(shop: string) {
    const key = `${KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
    const row = await this.db.one<{ id: string; created_at: string }>(
      'insert into public.gleamshelf_update_keys (shop, key_hash) values ($1, $2) returning id, created_at',
      [shop.trim(), sha(key)],
    );
    return { id: row!.id, shop: shop.trim(), key, createdAt: row!.created_at };
  }

  async keys() {
    const rows = await this.db.many<{
      id: string;
      shop: string;
      created_at: string;
      last_used_at: string | null;
      revoked_at: string | null;
    }>(
      'select id, shop, created_at, last_used_at, revoked_at from public.gleamshelf_update_keys order by created_at desc',
    );
    return rows.map((r) => ({
      id: r.id,
      shop: r.shop,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      revokedAt: r.revoked_at,
    }));
  }

  async revokeKey(id: string) {
    const row = await this.db.one<{ id: string }>(
      'update public.gleamshelf_update_keys set revoked_at = coalesce(revoked_at, now()) where id = $1 returning id',
      [id],
    );
    if (!row) throw notFound('Update key');
    return { revoked: true };
  }

  /** The key's id when it is real and not revoked. */
  async authenticate(key: string): Promise<{ id: string } | null> {
    if (!key.startsWith(KEY_PREFIX) || key.length > 200) return null;
    const row = await this.db.one<{ id: string }>(
      'select id from public.gleamshelf_update_keys where key_hash = $1 and revoked_at is null',
      [sha(key)],
    );
    if (row)
      await this.db
        .exec(
          "update public.gleamshelf_update_keys set last_used_at = now() where id = $1 and (last_used_at is null or last_used_at < now() - interval '1 minute')",
          [row.id],
        )
        .catch(() => undefined);
    return row;
  }

  // --- releases ---

  /** Starts a release (or starts it again, while it is not yet published): where to upload each part. */
  async startRelease(input: NewReleaseDto) {
    const total = input.parts.reduce((s, p) => s + p.size, 0);
    if (total !== input.size)
      throw new AppError(`The parts add up to ${total} bytes, not the ${input.size} given.`);
    const parts: Part[] = input.parts.map((p, i) => ({ path: `${input.tag}/part-${i + 1}`, ...p }));
    const row = await this.db.one<{ tag: string }>(
      `insert into public.gleamshelf_releases (tag, sha256, size, parts, notes) values ($1, $2, $3, $4::jsonb, $5)
       on conflict (tag) do update set sha256 = excluded.sha256, size = excluded.size, parts = excluded.parts, notes = excluded.notes
         where public.gleamshelf_releases.published_at is null
       returning tag`,
      [input.tag, input.sha256, input.size, JSON.stringify(parts), input.notes ?? ''],
    );
    if (!row)
      throw new AppError(
        `${input.tag} is already published. Make a new build (a new commit) for a new release.`,
        409,
      );
    return {
      tag: input.tag,
      uploads: await Promise.all(
        parts.map(async (p) => ({
          path: p.path,
          size: p.size,
          url: await this.files.uploadUrl(p.path),
        })),
      ),
    };
  }

  /** Offers a release once every part is in storage, whole. */
  async publish(tag: string) {
    const release = await this.release(tag);
    if (release.published_at) return { tag, published: true };
    const sizes = await this.files.sizes(tag);
    const missing = release.parts.filter((p) => sizes.get(p.path) !== p.size).map((p) => p.path);
    if (missing.length)
      throw new AppError(
        `Not every part is uploaded whole yet: ${missing.join(', ')}. Upload them again, then publish.`,
      );
    await this.db.exec(
      'update public.gleamshelf_releases set published_at = now(), withdrawn_at = null where tag = $1',
      [tag],
    );
    return { tag, published: true };
  }

  /** Takes a bad release back: apps are offered the one before it (an app that already took it keeps it). */
  async withdraw(tag: string) {
    await this.release(tag);
    await this.db.exec(
      'update public.gleamshelf_releases set withdrawn_at = coalesce(withdrawn_at, now()) where tag = $1',
      [tag],
    );
    return { tag, withdrawn: true };
  }

  async releases() {
    const rows = await this.db.many<ReleaseRow>(
      'select tag, sha256, size, parts, notes, published_at, withdrawn_at from public.gleamshelf_releases order by tag desc limit 50',
    );
    return rows.map((r) => ({
      tag: r.tag,
      size: Number(r.size),
      parts: r.parts.length,
      notes: r.notes,
      publishedAt: r.published_at,
      withdrawnAt: r.withdrawn_at,
    }));
  }

  /** What an app asks for: the newest published release with links to its parts, or { tag: null } when there is none. */
  async latest() {
    const r = await this.db.one<ReleaseRow>(
      `select tag, sha256, size, parts, notes, published_at, withdrawn_at from public.gleamshelf_releases
       where published_at is not null and withdrawn_at is null order by tag desc limit 1`,
    );
    if (!r) return { tag: null };
    return {
      tag: r.tag,
      sha256: r.sha256,
      size: Number(r.size),
      notes: r.notes,
      parts: await Promise.all(
        r.parts.map(async (p) => ({
          url: await this.files.downloadUrl(p.path),
          sha256: p.sha256,
          size: p.size,
        })),
      ),
    };
  }

  private async release(tag: string) {
    const r = await this.db.one<ReleaseRow>(
      'select tag, sha256, size, parts, notes, published_at, withdrawn_at from public.gleamshelf_releases where tag = $1',
      [tag],
    );
    if (!r) throw notFound('Release');
    return r;
  }
}
