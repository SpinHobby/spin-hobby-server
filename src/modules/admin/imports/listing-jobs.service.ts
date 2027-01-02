import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AppError, notFound } from '../../../common/errors.js';
import { Db } from '../../../database/db.service.js';
import { IMAGE_TYPES, StorageService } from '../../../integrations/storage/storage.service.js';
import { AdminLog } from '../admin-log.service.js';
import { jobChanged } from '../job-news/job-news.js';
import { ImportsService } from './imports.service.js';
import {
  parseJobDetails,
  parsePhotoOptions,
  type PhotoJobDetails,
  type PhotoJobOptions,
} from './photo-job-options.js';
import { draftsChanged } from './wake.js';

const LEASE_MINUTES = 60;
const MAX_ATTEMPTS = 3;
const MAX_PHOTOS = 40;
/** At most this many base photos for a draft tried again (the photo computer uses four of the maker's photos at most). */
const MAX_BASE_PHOTOS = 4;
/** A worker that has asked for work in the last five minutes counts as connected. */
const ONLINE_SECONDS = 300;

export type ListingJobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
const STATUSES: ListingJobStatus[] = ['queued', 'running', 'done', 'failed', 'cancelled'];

interface JobRow {
  id: string;
  batch_id: string;
  file_name: string;
  options: PhotoJobOptions;
  source_url: string | null;
  status: ListingJobStatus;
  attempts: number;
  worker_id: string | null;
  import_id: string | null;
  details: Partial<PhotoJobDetails>;
  error: string | null;
  created_at: string;
  progress: number | null;
  step: string | null;
  started_at: string | null;
  lease_until: string | null;
}
/** A job in the admin's list, with what it shows of the draft made from it. The list is loaded again and again: only what it uses is read. */
interface ListedJob extends Omit<
  JobRow,
  'options' | 'source_url' | 'attempts' | 'worker_id' | 'details'
> {
  flags: string[] | null;
  seconds: number | null;
  draft_title: string | null;
  draft_status: string | null;
  draft_series: string | null;
  /** What the web lookup read the product as, of a draft still to be reviewed. */
  draft_read: string | null;
  /** The listings a draft is marked with (AlreadyListedMark); null when it is not. */
  draft_listed: string[] | null;
}

const present = (r: ListedJob) => ({
  id: r.id,
  batchId: r.batch_id,
  fileName: r.file_name,
  status: r.status,
  draftId: r.import_id,
  draftTitle: r.draft_title,
  draftStatus: r.draft_status,
  flags: r.flags ?? [],
  seconds: r.seconds,
  error: r.error,
  progress: r.status === 'running' ? (r.progress ?? 0) : null,
  step: r.status === 'running' ? r.step : null,
  startedAt: r.status === 'running' ? r.started_at : null,
  // when the photo computer last said it was working on this photo (each report renews the lease): a long silence means it may have stopped
  heardAt:
    r.status === 'running' && r.lease_until
      ? new Date(Date.parse(r.lease_until) - LEASE_MINUTES * 60_000).toISOString()
      : null,
  createdAt: r.created_at,
});

/** The base photos a person added on a draft to make it again (set by the shop only, never from an upload's options). */
const basePhotos = (options: unknown): { references?: string[] } => {
  const refs = (options as { references?: unknown } | null)?.references;
  return Array.isArray(refs) && refs.length && refs.every((r) => typeof r === 'string')
    ? { references: refs.slice(0, MAX_BASE_PHOTOS) }
    : {};
};

/**
 * New listings from photos. An admin uploads photos of products that are not in the shop yet; a Gleamshelf app takes them one at a time (a job is leased to one
 * worker for an hour, and goes back in the queue if the worker disappears), makes a draft listing and sends it back with the finished photo. The draft goes
 * into the Imports inbox like any other, so nothing becomes a product until a person has looked at it and typed the price and stock.
 */
@Injectable()
export class ListingJobsService {
  constructor(
    private readonly db: Db,
    private readonly storage: StorageService,
    private readonly imports: ImportsService,
    private readonly log: AdminLog,
  ) {}

  // ---- the admin sends photos in ----------------------------------------------------------------------------------------------------

  async createBatch(
    adminId: string,
    files: { buffer: Buffer; mimetype: string; originalname?: string }[],
    rawOptions: unknown,
  ) {
    if (!files.length) throw new AppError('Choose at least one photo.');
    if (files.length > MAX_PHOTOS)
      throw new AppError(`Choose at most ${MAX_PHOTOS} photos at a time.`);
    const bad = files.find((f) => !IMAGE_TYPES[f.mimetype]);
    if (bad)
      throw new AppError(
        `${bad.originalname ?? 'A file'} is not a WebP, JPEG or PNG photo. Save it as a JPEG first.`,
      );
    const options = parsePhotoOptions(rawOptions);
    const batchId = randomUUID();
    const stored: string[] = [];
    try {
      for (const f of files) {
        const up = await this.storage.uploadImage(f.buffer, f.mimetype, 'uploads');
        stored.push(up.url);
        await this.db.exec(
          'insert into public.listing_jobs (batch_id, created_by, file_name, options, source_url) values ($1, $2, $3, $4, $5)',
          [batchId, adminId, (f.originalname ?? '').slice(0, 200), JSON.stringify(options), up.url],
        );
      }
    } catch (error) {
      // all or nothing: a half-uploaded set is confusing
      await this.db.exec('delete from public.listing_jobs where batch_id = $1', [batchId]);
      await this.storage.deleteImages(stored).catch(() => undefined);
      throw error;
    }
    await this.log.write(adminId, 'listings.batch_created', batchId, {
      photos: files.length,
      options,
    });
    return { batchId, queued: files.length };
  }

  /**
   * A draft made again from the same photo; it is replaced when it comes back, while nobody has handled it. Two reasons:
   * - its window box had no maker's photos: with base photos of the figure a person added (out of its box, from anywhere), the photo computer
   *   cuts the figure out of the first and redraws it sharper when it is small, instead of the cleaned box front;
   * - it was stopped because the shop already lists the product, and a person wants the full draft (`fullDraft`, no photos needed).
   * Either way the shop's listings are not checked again: a person has asked for a whole draft.
   */
  async tryDraftAgain(
    adminId: string,
    importId: string,
    files: { buffer: Buffer; mimetype: string; originalname?: string }[],
    fullDraft = false,
  ) {
    if (!files.length && !fullDraft)
      throw new AppError('Add at least one base photo of the figure.');
    if (files.length > MAX_BASE_PHOTOS)
      throw new AppError(`Add at most ${MAX_BASE_PHOTOS} base photos.`);
    const bad = files.find((f) => !IMAGE_TYPES[f.mimetype]);
    if (bad)
      throw new AppError(
        `${bad.originalname ?? 'A file'} is not a WebP, JPEG or PNG photo. Save it as a JPEG first.`,
      );
    const draft = await this.db.one<{ status: string; original_url: string | null; title: string }>(
      'select status, original_url, title from public.product_imports where id = $1',
      [importId],
    );
    if (!draft) throw notFound('Draft');
    if (draft.status !== 'draft')
      throw new AppError(`This draft was already ${draft.status}.`, 409);
    if (!draft.original_url)
      throw new AppError('This draft has no photo as taken to make it again from.', 409);
    if (
      await this.db.one(
        "select 1 from public.listing_jobs where source_url = $1 and status in ('queued', 'running')",
        [draft.original_url],
      )
    )
      throw new AppError('This draft is already being made again.', 409);
    // the same choices as the upload it came from
    const earlier = await this.db.one<{ options: PhotoJobOptions; file_name: string }>(
      'select options, file_name from public.listing_jobs where import_id = $1 order by created_at desc limit 1',
      [importId],
    );
    const stored: string[] = [];
    try {
      for (const f of files)
        stored.push((await this.storage.uploadImage(f.buffer, f.mimetype, 'uploads')).url);
      const options = {
        ...parsePhotoOptions(earlier?.options ?? {}),
        fullDraft: true,
        ...(stored.length ? { clean: true, references: stored } : {}),
      };
      await this.db.exec(
        'insert into public.listing_jobs (batch_id, created_by, file_name, options, source_url) values ($1, $2, $3, $4, $5)',
        [
          randomUUID(),
          adminId,
          (earlier?.file_name ?? draft.title).slice(0, 200),
          JSON.stringify(options),
          draft.original_url,
        ],
      );
    } catch (error) {
      await this.storage.deleteImages(stored).catch(() => undefined);
      throw error;
    }
    await this.log.write(adminId, 'listings.draft_tried_again', importId, {
      basePhotos: files.length,
      fullDraft,
    });
    return { queued: 1 };
  }

  // ---- what the admin sees ----------------------------------------------------------------------------------------------------------

  async list() {
    const rows = await this.db.many<ListedJob>(
      `select j.id, j.batch_id, j.file_name, j.status, j.import_id, j.error, j.created_at, j.progress, j.step, j.started_at, j.lease_until,
              j.details->'flags' as flags, j.details->'seconds' as seconds,
              i.title as draft_title, i.status as draft_status, i.series as draft_series,
              case when i.status = 'draft' then i.details->'lookup'->>'read' end as draft_read,
              case when i.status = 'draft' then i.details->'alreadyListed'->'productIds' end as draft_listed
         from public.listing_jobs j left join public.product_imports i on i.id = j.import_id
        order by j.created_at desc, j.file_name limit 120`,
    );
    const counts = await this.db.many<{ status: ListingJobStatus; n: number }>(
      'select status, count(*)::int as n from public.listing_jobs group by status',
    );
    // a finished photo whose draft looks like a product the shop already has: flagged here too, so nobody lists it twice
    const waiting = rows.filter(
      (r) => r.status === 'done' && r.draft_status === 'draft' && r.draft_title,
    );
    const products = waiting.length ? await this.imports.shopProducts() : [];
    const alreadyInShop = new Map(
      waiting.map((r) => [
        r.id,
        this.imports.matchesFor(
          r.draft_title!,
          r.draft_series,
          r.draft_read,
          products,
          r.draft_listed ?? [],
        )[0]?.name ?? null,
      ]),
    );
    return {
      jobs: rows.map((r) => ({ ...present(r), alreadyInShop: alreadyInShop.get(r.id) ?? null })),
      counts: Object.fromEntries(
        STATUSES.map((s) => [s, counts.find((c) => c.status === s)?.n ?? 0]),
      ),
      workers: await this.workers(),
    };
  }

  /** The connected Gleamshelf apps, and whether each has asked for work lately and can write listings. */
  async workers() {
    const rows = await this.db.many<{
      id: string;
      label: string;
      last_used_at: string | null;
      features: string[];
      status_note: string | null;
      search_retry_requested_at: string | null;
      search_retry_checking: boolean;
      running: number;
    }>(
      `select t.id, t.label, t.last_used_at, t.features, t.status_note, t.search_retry_requested_at, t.search_retry_checking,
              (select count(*)::int from public.listing_jobs j where j.worker_id = t.id and j.status = 'running') as running
         from public.import_tokens t where t.revoked_at is null order by t.last_used_at desc nulls last`,
    );
    const now = Date.now();
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      lastSeen: r.last_used_at,
      online: !!r.last_used_at && now - Date.parse(r.last_used_at) < ONLINE_SECONDS * 1000,
      canCreateListings: r.features.includes('listing'),
      // the clean product photo model (FLUX.2 klein) is set up on it
      canCleanPhotos: r.features.includes('clean'),
      // why it cannot write drafts right now, in its own words (web search down, no vision model)
      note: r.status_note,
      // when a person pressed "Try search now" and the photo computer has not picked it up yet (it clears it when it next asks for work)
      searchRetryRequestedAt: r.search_retry_requested_at
        ? new Date(r.search_retry_requested_at).toISOString()
        : null,
      // it picked that up and has not asked for work since: it is testing web search, and `note` is still the one from before
      searchRetryChecking: r.search_retry_checking,
      working: r.running,
    }));
  }

  /**
   * "Try search now": asks the connected photo computers to end their rest after web search stopped answering and test it at once. Only a
   * request: each picks it up the next time it asks for work (claim in photo-jobs.service.ts), and if search is still down it says so again.
   */
  async requestSearchRetry(adminId: string) {
    const asked = await this.db.one<{ n: number }>(
      'with a as (update public.import_tokens set search_retry_requested_at = now() where revoked_at is null returning 1) select count(*)::int as n from a',
    );
    await this.log.write(adminId, 'listings.search_retry_requested', 'gleamshelf', {
      asked: asked?.n ?? 0,
    });
    return { asked: asked?.n ?? 0 };
  }

  /** Takes a photo that has not started out of the queue. */
  async cancel(adminId: string, jobId: string) {
    const job = await this.db.one<{ source_url: string | null }>(
      "update public.listing_jobs set status = 'cancelled', source_url = null where id = $1 and status = 'queued' returning (select source_url from public.listing_jobs where id = $1) as source_url",
      [jobId],
    );
    if (!job) {
      if (!(await this.db.one('select 1 from public.listing_jobs where id = $1', [jobId])))
        throw notFound('Photo');
      throw new AppError('Only a photo that has not started can be cancelled.', 409);
    }
    // a draft being made again shares its photo with the job: the photo stays while the draft has it
    const shared =
      job.source_url &&
      (await this.db.one('select 1 from public.product_imports where original_url = $1', [
        job.source_url,
      ]));
    if (job.source_url && !shared)
      await this.storage.deleteImages([job.source_url]).catch(() => undefined);
    await this.log.write(adminId, 'listings.job_cancelled', jobId);
  }

  /** Puts a failed photo back in the queue. */
  async retry(adminId: string, jobId: string) {
    const job = await this.db.one<{ id: string }>(
      "update public.listing_jobs set status = 'queued', attempts = 0, error = null, lease_until = null, worker_id = null where id = $1 and status = 'failed' and source_url is not null returning id",
      [jobId],
    );
    if (!job) {
      if (!(await this.db.one('select 1 from public.listing_jobs where id = $1', [jobId])))
        throw notFound('Photo');
      throw new AppError('Only a failed photo can be tried again.', 409);
    }
    await this.log.write(adminId, 'listings.job_retried', jobId);
  }

  // ---- what a worker does -------------------------------------------------------------------------------------------------------------

  /** The next photo to make a listing from, leased to this worker; null when there is none or the worker cannot write listings. */
  async claim(tokenId: string, features: string[], note: string | null = null) {
    await this.db.exec(
      'update public.import_tokens set features = $2, last_used_at = now(), status_note = $3 where id = $1',
      [
        tokenId,
        features.slice(0, 10),
        note ? note.replace(/\s+/g, ' ').trim().slice(0, 200) : null,
      ],
    );
    if (!features.includes('listing')) return null;
    let gaveUp = false;
    const job = await this.db.transaction(async (tx) => {
      await this.db.exec(
        "update public.listing_jobs set status = 'queued', lease_until = null, worker_id = null, progress = null, step = null, started_at = null where status = 'running' and lease_until < now() and attempts < $1",
        [MAX_ATTEMPTS],
        tx,
      );
      const failed = await this.db.many(
        "update public.listing_jobs set status = 'failed', error = 'The photo computer stopped answering three times.', lease_until = null where status = 'running' and lease_until < now() and attempts >= $1 returning id",
        [MAX_ATTEMPTS],
        tx,
      );
      gaveUp = failed.length > 0;
      const next = await this.db.one<JobRow>(
        "select * from public.listing_jobs where status = 'queued' and source_url is not null order by created_at, file_name limit 1 for update skip locked",
        [],
        tx,
      );
      if (!next) return null;
      await this.db.exec(
        `update public.listing_jobs set status = 'running', attempts = attempts + 1, worker_id = $2, progress = 0, step = null, started_at = now(), lease_until = now() + interval '${LEASE_MINUTES} minutes' where id = $1`,
        [next.id, tokenId],
        tx,
      );
      return {
        id: next.id,
        sourceUrl: next.source_url!,
        fileName: next.file_name,
        options: { ...parsePhotoOptions(next.options), ...basePhotos(next.options) },
      };
    });
    // no request reports this failure, so it is told here, once it is saved: open pages hear of it like any other
    if (gaveUp) {
      draftsChanged();
      jobChanged('listings', true);
    }
    return job;
  }

  /** How far the worker has got with a job it holds (a percentage and the step it is on). It also keeps the job's lease alive while the work goes on. */
  async progress(tokenId: string, jobId: string, percent: number, step: string | null) {
    const p = Math.max(0, Math.min(100, Math.round(Number.isFinite(percent) ? percent : 0)));
    const job = await this.db.one<{ id: string }>(
      `update public.listing_jobs set progress = greatest(coalesce(progress, 0), $2), step = $3, lease_until = now() + interval '${LEASE_MINUTES} minutes'
        where id = $1 and status = 'running' and worker_id = $4 returning id`,
      [jobId, p, step ? step.replace(/\s+/g, ' ').trim().slice(0, 80) : null, tokenId],
    );
    if (!job) throw new AppError('This job is not yours any more.', 409);
  }

  /** The draft and finished photo of a job this worker holds: the draft goes into the Imports inbox. */
  async submit(
    tokenId: string,
    jobId: string,
    rawDraft: unknown,
    rawDetails: unknown,
    image: { buffer: Buffer; mimetype: string },
    cutout: { buffer: Buffer; mimetype: string } | null = null,
    clean: { buffer: Buffer; mimetype: string } | null = null,
    cropped: { buffer: Buffer; mimetype: string } | null = null,
    transparent: { buffer: Buffer; mimetype: string } | null = null,
  ) {
    const job = await this.db.one<JobRow>('select * from public.listing_jobs where id = $1', [
      jobId,
    ]);
    if (!job) throw notFound('Photo');
    if (job.status !== 'running' || job.worker_id !== tokenId)
      throw new AppError(
        'This job is not yours any more (it took too long and was given to another worker).',
        409,
      );
    const details = parseJobDetails(rawDetails);
    // the uploaded photo goes on with the draft (offered as "as taken", and cropped to the product), instead of being deleted
    const draft = await this.imports.receive(
      tokenId,
      rawDraft,
      image,
      cutout,
      {
        originalUrl: job.source_url,
        productRect: details.productRect,
        photoSide: parsePhotoOptions(job.options).photoSide,
        cropped,
        transparent,
        // only a draft made again asks for a full draft (tryDraftAgain)
        job: { id: jobId, remake: !!parsePhotoOptions(job.options).fullDraft },
      },
      clean,
    );
    const done = await this.db.one<{ source_url: string | null }>(
      `update public.listing_jobs set status = 'done', import_id = $2, details = $3, error = null, lease_until = null, source_url = null
        where id = $1 and status = 'running' and worker_id = $4 returning $5::text as source_url`,
      [jobId, draft.id, JSON.stringify(details), tokenId, job.source_url],
    );
    if (!done) throw new AppError('This job is not yours any more.', 409);
    if (job.source_url && !draft.keptOriginal)
      await this.storage.deleteImages([job.source_url]).catch(() => undefined);
    // the base photos added on a draft were for this one run
    await this.storage
      .deleteImages(basePhotos(job.options).references ?? [])
      .catch(() => undefined);
    return { draftId: draft.id };
  }

  /** The worker could not do this photo. It is tried again until it has been tried three times. */
  async fail(tokenId: string, jobId: string, message: string) {
    const text =
      message.replace(/\s+/g, ' ').trim().slice(0, 500) || 'The listing could not be made.';
    const job = await this.db.one<{ id: string }>(
      `update public.listing_jobs set status = case when attempts >= $4 then 'failed' else 'queued' end, error = $2, lease_until = null, worker_id = null, progress = null, step = null, started_at = null
        where id = $1 and status = 'running' and worker_id = $3 returning id`,
      [jobId, text, tokenId, MAX_ATTEMPTS],
    );
    if (!job) throw new AppError('This job is not yours any more.', 409);
  }
}
