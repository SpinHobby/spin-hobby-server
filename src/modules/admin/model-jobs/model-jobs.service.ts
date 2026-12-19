import { Injectable } from '@nestjs/common';
import sharp from 'sharp';
import { AppError, notFound } from '../../../common/errors.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import { StorageService } from '../../../integrations/storage/storage.service.js';
import { AdminLog } from '../admin-log.service.js';
import { modelKind, modelUrl } from '../products/product-model.js';
import { ProductModelsService } from '../products/product-models.service.js';
import { ModelFiles, modelPath } from './model-files.js';
import {
  CANCELLABLE,
  claimedAs,
  HELD,
  LEASE_MINUTES,
  MAX_ATTEMPTS,
  MAX_THUMB_BYTES,
  MAX_THUMB_PX,
  MAX_THUMBS,
  MODEL_FEATURE,
  parseProgress,
  parseRequest,
  parseResult,
  parseSources,
  PAGE_WHILE_WORKING,
  parsePage,
  parseUpload,
  photoId,
  REPLACEABLE,
  requeuedAs,
  retriedAs,
  WORKING,
  type MadeModel,
  type ModelJobStatus,
  type ModelRequest,
  type ModelSources,
} from './model-job-rules.js';

interface JobRow {
  id: string;
  square_item_id: string;
  status: ModelJobStatus;
  progress: number | null;
  step: string | null;
  error: string | null;
  sources: ModelSources | null;
  request: ModelRequest | null;
  model: MadeModel | null;
  thumbs: Record<string, string>;
  upload: { path: string; bytes: number; sha256: string } | null;
  /** The product's page staff gave for this job (A4); null when none. */
  page: string | null;
  attempts: number;
  lease_until: string | null;
  worker_id: string | null;
  created_by: string | null;
  requested_by: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * The job as staff see it (the contract's ModelJob). `productModelUrl` is the address of the product's stored model, if any: the made model
 * carries `onProduct`, true when that is this job's model.
 */
export const presentJob = (r: JobRow, productModelUrl: string | null = null) => ({
  id: r.id,
  productId: r.square_item_id,
  status: r.status,
  progress: HELD.includes(r.status) ? (r.progress ?? 0) : null,
  step: HELD.includes(r.status) ? r.step : null,
  error: r.error,
  page: r.page ?? null,
  sources: r.sources,
  request: r.request,
  model: r.model
    ? { ...r.model, laid: r.model.laid ?? null, onProduct: r.model.url === productModelUrl }
    : null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const notYours = () =>
  new AppError(
    'This job is not yours any more (it was cancelled, or took too long and went back in the queue).',
    409,
  );

/**
 * 3D models of products (gleamshelf-runs MODEL-JOBS-CONTRACT). Staff start a job on a product; a photo computer finds photos of the item
 * from different sides and says whether there are enough; staff choose photos and an engine; the photo computer makes the model and
 * uploads the file through a signed address (ModelFiles), and the made model becomes the product's model, hidden until a person shows
 * it. One job per product; leases and attempts as the listing jobs do them.
 */
@Injectable()
export class ModelJobsService {
  constructor(
    private readonly db: Db,
    private readonly storage: StorageService,
    private readonly files: ModelFiles,
    private readonly log: AdminLog,
    private readonly models: ProductModelsService,
  ) {}

  /** The job as staff see it, with `model.onProduct` worked out from the product's stored model now. */
  private async present(r: JobRow, tx?: Queryable) {
    const m = r.model
      ? await this.db.one<{ model_url: string }>(
          'select model_url from public.product_models where square_item_id = $1',
          [r.square_item_id],
          tx,
        )
      : null;
    return presentJob(r, m?.model_url ?? null);
  }

  private row(id: string, tx?: Queryable) {
    return this.db.one<JobRow>('select * from public.model_jobs where id = $1', [id], tx);
  }

  private async mustRow(id: string) {
    const r = await this.row(id);
    if (!r) throw notFound('3D model job');
    return r;
  }

  /** Model jobs need a photo computer: refused in plain words when the shop has none paired. */
  private async needPhotoComputer() {
    if (!(await this.db.one('select 1 from public.import_tokens where revoked_at is null limit 1')))
      throw new AppError(
        'No photo computer is paired with the shop. Pair Gleamshelf in Admin > Imports first, then start the 3D model again.',
        409,
      );
  }

  /**
   * Deletes a model file a job uploaded once nothing uses it any more: not when it is a product's model. Model files are public and up to
   * 30 MB, so a cancelled, failed, replaced or re-uploaded make must not leave its file behind.
   */
  private async dropFile(path: string | null | undefined) {
    if (!path) return;
    if (
      await this.db.one('select 1 from public.product_models where model_url = $1', [
        modelUrl(this.files.publicUrl(path)),
      ])
    )
      return;
    await this.files.remove(path).catch(() => undefined);
  }

  /** Whether a local upload address may still write its file: the job is making and this is the file it was given the address for. */
  async takesUpload(jobId: string, path: string) {
    return Boolean(
      await this.db.one(
        "select 1 from public.model_jobs where id::text = $1 and status = 'making' and upload->>'path' = $2",
        [jobId, path],
      ),
    );
  }

  // ---- staff ----------------------------------------------------------------------------------------------------------------------

  /**
   * Queues a job for the product, or returns the one already working; a finished job of the product is replaced. `body.page` (A4) is the
   * product's page staff give, so the photo computer takes the photos from it without searching: refused while a job of the product is
   * working; the new job keeps it, and a start without one makes a job without one.
   */
  async start(adminId: string, itemId: string, body: unknown = {}) {
    const page = parsePage(body);
    const working = () => new AppError(PAGE_WHILE_WORKING, 409);
    if (
      !(await this.db.one('select 1 from public.catalog_products where square_item_id = $1', [
        itemId,
      ]))
    )
      throw notFound('Product');
    await this.needPhotoComputer();
    const { job, created, oldThumbs, oldFile } = await this.db.transaction(async (tx) => {
      const old = await this.db.one<JobRow>(
        'select * from public.model_jobs where square_item_id = $1 for update',
        [itemId],
        tx,
      );
      if (old && WORKING.includes(old.status)) {
        if (page) throw working();
        return { job: old, created: false, oldThumbs: [] as string[], oldFile: null };
      }
      if (old && REPLACEABLE.includes(old.status))
        await this.db.exec('delete from public.model_jobs where id = $1', [old.id], tx);
      const created = await this.db.one<JobRow>(
        // another Start for the same product at the same moment: its job is the one
        'insert into public.model_jobs (square_item_id, created_by, page) values ($1, $2, $3) on conflict (square_item_id) do nothing returning *',
        [itemId, adminId, page],
        tx,
      );
      if (!created) {
        // that job is working now, and was not given this page
        if (page) throw working();
        const other = await this.db.one<JobRow>(
          'select * from public.model_jobs where square_item_id = $1',
          [itemId],
          tx,
        );
        return { job: other!, created: false, oldThumbs: [] as string[], oldFile: null };
      }
      return {
        job: created,
        created: true,
        oldThumbs: Object.values(old?.thumbs ?? {}),
        oldFile: old?.upload?.path ?? null,
      };
    });
    if (oldThumbs.length) await this.storage.deleteImages(oldThumbs).catch(() => undefined);
    // the old job's model file, unless it is the product's model
    await this.dropFile(oldFile);
    if (created)
      await this.log.write(adminId, 'model_job.started', itemId, {
        job: job.id,
        ...(page ? { page } : {}),
      });
    return this.present(job);
  }

  /** The product's job; null when there has never been one. */
  async forProduct(itemId: string) {
    const r = await this.db.one<JobRow>(
      'select * from public.model_jobs where square_item_id = $1',
      [itemId],
    );
    return r ? this.present(r) : null;
  }

  /** Staff's Generate: only from `found` with enough photos (parseRequest has the rules). */
  async generate(adminId: string, jobId: string, body: unknown) {
    const job = await this.mustRow(jobId);
    if (job.status !== 'found')
      throw new AppError(
        job.status === 'make_queued' || job.status === 'making'
          ? 'This model is already being made.'
          : 'A model can be made once the photo computer has found photos for it.',
        409,
      );
    const request = parseRequest(body, job.sources);
    await this.needPhotoComputer();
    const r = await this.db.one<JobRow>(
      `update public.model_jobs set status = 'make_queued', request = $2, requested_by = $3, attempts = 0, error = null, progress = null, step = null,
              lease_until = null, worker_id = null, upload = null
        where id = $1 and status = 'found' returning *`,
      [jobId, JSON.stringify(request), adminId],
    );
    if (!r) throw new AppError('This job changed meanwhile. Look at it again.', 409);
    await this.log.write(adminId, 'model_job.generate', job.square_item_id, {
      job: jobId,
      engine: request.engine,
      photos: request.photoIds.length,
    });
    return this.present(r);
  }

  /**
   * Cancels a job that is not made. Its small copies stay, so what was found can still be looked at; they are deleted when Start replaces the
   * job. A product model already made is not touched.
   */
  async cancel(adminId: string, jobId: string) {
    const job = await this.mustRow(jobId);
    if (!CANCELLABLE.includes(job.status))
      throw new AppError(
        job.status === 'made' ? 'This model is already made.' : 'This job is already cancelled.',
        409,
      );
    const r = await this.db.one<JobRow>(
      `update public.model_jobs set status = 'cancelled', progress = null, step = null, lease_until = null, worker_id = null
        where id = $1 and status = any($2::text[]) returning *`,
      [jobId, CANCELLABLE],
    );
    if (!r) throw new AppError('This job changed meanwhile. Look at it again.', 409);
    await this.dropFile(job.upload?.path);
    await this.log.write(adminId, 'model_job.cancelled', job.square_item_id, { job: jobId });
    return this.present(r);
  }

  /** A failed job goes back in the queue: to look again, or to make again when staff had asked to make it. */
  async retry(adminId: string, jobId: string) {
    const job = await this.mustRow(jobId);
    if (job.status !== 'failed') throw new AppError('Only a failed job can be tried again.', 409);
    await this.needPhotoComputer();
    const r = await this.db.one<JobRow>(
      `update public.model_jobs set status = $2, attempts = 0, error = null, lease_until = null, worker_id = null, progress = null, step = null, upload = null
        where id = $1 and status = 'failed' returning *`,
      [jobId, retriedAs(job.request)],
    );
    if (!r) throw new AppError('This job changed meanwhile. Look at it again.', 409);
    await this.dropFile(job.upload?.path);
    await this.log.write(adminId, 'model_job.retried', job.square_item_id, { job: jobId });
    return this.present(r);
  }

  /**
   * Staff's "Show on the website" for a made job (A1): this job's model becomes the product's model, replacing whatever is there, through
   * the same rules as PUT /admin/products/:id/model; `hidden` defaults to false. Only from `made`. The job is locked while the product is
   * written, so a Start that replaces the job at the same moment cannot delete the file the product now points to.
   */
  async use(adminId: string, jobId: string, body: unknown) {
    const b = (body ?? {}) as Record<string, unknown>;
    if (b.hidden !== undefined && b.hidden !== null && typeof b.hidden !== 'boolean')
      throw new AppError('"hidden" must be true or false.');
    const hidden = b.hidden === true;
    const r = await this.db.transaction(async (tx) => {
      const job = await this.db.one<JobRow>(
        'select * from public.model_jobs where id = $1 for update',
        [jobId],
        tx,
      );
      if (!job) throw notFound('3D model job');
      if (job.status !== 'made' || !job.model)
        throw new AppError('Only a made model can be used on the product.', 409);
      if (
        !(await this.db.one(
          'select 1 from public.catalog_products where square_item_id = $1',
          [job.square_item_id],
          tx,
        ))
      )
        throw notFound('Product');
      await this.models.write(
        job.square_item_id,
        {
          url: job.model.url,
          kind: modelKind('ai'),
          label: job.model.label,
          heightMm: job.model.heightMm,
          posterUrl: null,
          hidden,
        },
        tx,
      );
      return job;
    });
    await this.log.write(adminId, 'product.model_set', r.square_item_id, {
      kind: modelKind('ai'),
      heightMm: r.model!.heightMm,
      hidden,
      job: jobId,
    });
    return this.present(r);
  }

  // ---- the photo computer ---------------------------------------------------------------------------------------------------------

  /** The product as the catalog has it, with the shop's own photos (the main photo first, then photos kept off the website). */
  private async product(itemId: string, tx?: Queryable) {
    const p = await this.db.one<{
      id: string;
      name: string;
      jan: string | null;
      series: string | null;
      character: string | null;
      maker: string | null;
      product_line: string | null;
      product_type: string | null;
      photos: string[] | null;
    }>(
      `select p.square_item_id as id, p.name, m.jan_code as jan, m.series, m.character, m.manufacturer as maker, m.product_line, m.product_type,
              (select array_agg(pi.image_url order by
                        exists (select 1 from public.website_hidden_photos w
                                 where w.square_item_id = pi.square_item_id and w.image_id = coalesce(pi.square_image_id, pi.image_url)),
                        pi.sort_order)
                 from public.product_images pi where pi.square_item_id = p.square_item_id) as photos
         from public.catalog_products p
         left join public.product_metadata m on m.square_item_id = p.square_item_id
        where p.square_item_id = $1`,
      [itemId],
      tx,
    );
    if (!p) return null;
    return {
      id: p.id,
      name: p.name,
      jan: p.jan,
      series: p.series,
      character: p.character,
      maker: p.maker,
      productLine: p.product_line,
      productType: p.product_type,
      photoUrls: p.photos ?? [],
    };
  }

  /** Jobs whose photo computer stopped answering go back in the queue; the third time, they fail. */
  private async expireLeases(tx: Queryable) {
    await this.db.exec(
      `update public.model_jobs set status = case when status = 'making' then 'make_queued' else 'queued' end,
              lease_until = null, worker_id = null, progress = null, step = null
        where status in ('finding', 'making') and lease_until < now() and attempts < $1`,
      [MAX_ATTEMPTS],
      tx,
    );
    await this.db.exec(
      `update public.model_jobs set status = 'failed', error = 'The photo computer stopped answering three times.', lease_until = null, worker_id = null, progress = null, step = null
        where status in ('finding', 'making') and lease_until < now() and attempts >= $1`,
      [MAX_ATTEMPTS],
      tx,
    );
  }

  /** The next job, leased to this photo computer for an hour; null when there is none or it cannot make models. */
  async claim(tokenId: string, features: string[]) {
    await this.db.exec('update public.import_tokens set last_used_at = now() where id = $1', [
      tokenId,
    ]);
    if (!features.includes(MODEL_FEATURE)) return null;
    return this.db.transaction(async (tx) => {
      await this.expireLeases(tx);
      for (;;) {
        const next = await this.db.one<JobRow>(
          `select * from public.model_jobs where status in ('queued', 'make_queued')
            order by created_at limit 1 for update skip locked`,
          [],
          tx,
        );
        if (!next) return null;
        const product = await this.product(next.square_item_id, tx);
        if (!product) {
          // the product was deleted meanwhile
          await this.db.exec(
            "update public.model_jobs set status = 'failed', error = 'This product is no longer in the shop.' where id = $1",
            [next.id],
            tx,
          );
          continue;
        }
        const as = claimedAs(next.status)!;
        await this.db.exec(
          `update public.model_jobs set status = $2, attempts = attempts + 1, worker_id = $3, progress = 0, step = null,
                  lease_until = now() + interval '${LEASE_MINUTES} minutes' where id = $1`,
          [next.id, as.status, tokenId],
          tx,
        );
        const make =
          as.phase === 'make' && next.request
            ? {
                photoIds: next.request.photoIds,
                engine: next.request.engine,
                heightMm: next.request.heightMm,
                confirmed: next.request.confirmed === true,
                photos: next.request.photoIds.map((id) => {
                  const p = next.sources?.photos.find((x) => x.id === id);
                  return { id, address: p?.address ?? null, from: p?.from ?? 'web' };
                }),
              }
            : null;
        return { id: next.id, phase: as.phase, product, make, page: next.page ?? null };
      }
    });
  }

  /** A held job, checked to be this photo computer's and in one of `states`. */
  private async held(tokenId: string, jobId: string, states: readonly ModelJobStatus[]) {
    const job = await this.mustRow(jobId);
    if (!states.includes(job.status) || job.worker_id !== tokenId) throw notYours();
    return job;
  }

  /** How far it has got; each report renews the lease. */
  async progress(tokenId: string, jobId: string, body: unknown) {
    const { progress, step } = parseProgress(body);
    const r = await this.db.one(
      `update public.model_jobs set progress = greatest(coalesce(progress, 0), $2), step = $3, lease_until = now() + interval '${LEASE_MINUTES} minutes'
        where id = $1 and status in ('finding', 'making') and worker_id = $4 returning id`,
      [jobId, progress, step, tokenId],
    );
    if (!r) {
      await this.mustRow(jobId);
      throw notYours();
    }
  }

  /** A small copy of a photo it found (a JPEG of at most 512 px and 300 KB), kept in the shop's image storage for staff to look at. */
  async thumb(
    tokenId: string,
    jobId: string,
    rawId: unknown,
    file: { buffer: Buffer; mimetype: string } | undefined,
  ) {
    const id = photoId(rawId);
    if (!file) throw new AppError('Send the small copy as the file "thumb".');
    if (file.mimetype !== 'image/jpeg') throw new AppError('The small copy must be a JPEG.');
    if (file.buffer.length > MAX_THUMB_BYTES)
      throw new AppError('The small copy must be at most 300 KB.', 413);
    const meta = await sharp(file.buffer)
      .metadata()
      .catch(() => null);
    if (!meta?.width || !meta.height || meta.format !== 'jpeg')
      throw new AppError('The small copy is not a JPEG picture that can be read.');
    if (meta.width > MAX_THUMB_PX || meta.height > MAX_THUMB_PX)
      throw new AppError(`The small copy must be at most ${MAX_THUMB_PX} px on each side.`);
    const job = await this.held(tokenId, jobId, ['finding']);
    const tooMany = () =>
      new AppError(`A job keeps at most ${MAX_THUMBS} small copies. Send what was found.`, 409);
    if (!(id in job.thumbs) && Object.keys(job.thumbs).length >= MAX_THUMBS) throw tooMany();
    const up = await this.storage.uploadImage(file.buffer, 'image/jpeg', 'model-jobs');
    const r = await this.db.one<{ old: string | null }>(
      `update public.model_jobs set thumbs = thumbs || jsonb_build_object($2::text, $3::text), lease_until = now() + interval '${LEASE_MINUTES} minutes'
        where id = $1 and status = 'finding' and worker_id = $4
          and (thumbs ? $2::text or (select count(*) from jsonb_object_keys(thumbs)) < $6)
        returning $5::text as old`,
      [jobId, id, up.url, tokenId, job.thumbs[id] ?? null, MAX_THUMBS],
    );
    if (!r) {
      await this.storage.deleteImages([up.url]).catch(() => undefined);
      // still this computer's job: other small copies sent meanwhile reached the limit
      if (
        await this.db.one(
          "select 1 from public.model_jobs where id = $1 and status = 'finding' and worker_id = $2",
          [jobId, tokenId],
        )
      )
        throw tooMany();
      throw notYours();
    }
    // the same photo sent again replaces its small copy
    if (r.old) await this.storage.deleteImages([r.old]).catch(() => undefined);
    return up.url;
  }

  /** What it found: the job becomes `found`. Small copies sent for photos left out of the list are deleted. */
  async sources(tokenId: string, jobId: string, body: unknown) {
    const job = await this.held(tokenId, jobId, ['finding']);
    const sources = parseSources(body, job.thumbs);
    const kept = Object.fromEntries(sources.photos.map((p) => [p.id, p.thumbUrl]));
    const r = await this.db.one(
      `update public.model_jobs set status = 'found', sources = $2, thumbs = $3, error = null, progress = null, step = null, lease_until = null, worker_id = null
        where id = $1 and status = 'finding' and worker_id = $4 returning id`,
      [jobId, JSON.stringify(sources), JSON.stringify(kept), tokenId],
    );
    if (!r) throw notYours();
    const dropped = Object.entries(job.thumbs)
      .filter(([id]) => !kept[id])
      .map(([, url]) => url);
    if (dropped.length) await this.storage.deleteImages(dropped).catch(() => undefined);
  }

  /** A signed address to PUT the model file to, and the public address it will have. */
  async upload(tokenId: string, jobId: string, body: unknown) {
    const file = parseUpload(body);
    const job = await this.held(tokenId, jobId, ['making']);
    const path = modelPath(jobId, file.sha256);
    const r = await this.db.one(
      `update public.model_jobs set upload = $2, lease_until = now() + interval '${LEASE_MINUTES} minutes'
        where id = $1 and status = 'making' and worker_id = $3 returning id`,
      [jobId, JSON.stringify({ path, ...file }), tokenId],
    );
    if (!r) throw notYours();
    // another file asked for: the one sent before (if any) is not this job's any more
    if (job.upload && job.upload.path !== path) await this.dropFile(job.upload.path);
    // the address cannot replace a file (no upsert): a copy sent before at this path (a make tried again) goes first
    await this.files.remove(path);
    const { uploadUrl, headers } = await this.files.uploadUrl(path);
    return { uploadUrl, method: 'PUT' as const, headers, url: this.files.publicUrl(path) };
  }

  /**
   * The made model: the file must be in storage at the address it was given, with the size it said. The job is then `made`, and the
   * product's model is written through the same rules as staff's PUT /admin/products/:id/model (kind 'ai', the label, the height, hidden)
   * ONLY when the product has no model or its model is hidden: a model shoppers can see stays until staff use this one (`use`).
   */
  async result(tokenId: string, jobId: string, body: unknown) {
    const made = parseResult(body);
    const job = await this.held(tokenId, jobId, ['making']);
    const up = job.upload;
    if (!up) throw new AppError('Ask for an upload address first, and upload the file to it.', 409);
    if (made.sha256 !== up.sha256 || made.bytes !== up.bytes)
      throw new AppError('This is not the file the upload address was given for.', 409);
    const url = this.files.publicUrl(up.path);
    if (made.url !== url) throw new AppError(`The model file's address must be ${url}`);
    const size = await this.files.size(up.path);
    if (size === null)
      throw new AppError(
        'The model file is not in storage. Upload it to the address given, then report it.',
        409,
      );
    if (size !== up.bytes)
      throw new AppError(
        `The stored model file has ${size} bytes, not the ${up.bytes} reported. Upload it again.`,
        409,
      );
    // a GLB starts with "glTF"; storage only checks the Content-Type the upload declared
    const head = await this.files.head(up.path, 4);
    if (!head?.equals(Buffer.from('glTF')))
      throw new AppError('The stored model file is not a GLB file. Upload the GLB again.', 409);
    const model: MadeModel = {
      url: modelUrl(url),
      label: made.label,
      engine: made.engine,
      photoIds: made.photoIds,
      heightMm: made.heightMm,
      seconds: made.seconds,
      bytes: made.bytes,
      laid: made.laid,
    };
    const who = job.requested_by ?? job.created_by;
    // the size was checked above, outside any transaction; the job is locked and checked again here, so a cancel or a re-claim that landed
    // meanwhile writes nothing to the product
    const written = await this.db.transaction(async (tx) => {
      const now = await this.db.one<JobRow>(
        'select * from public.model_jobs where id = $1 for update',
        [jobId],
        tx,
      );
      if (!now || now.status !== 'making' || now.worker_id !== tokenId) throw notYours();
      if (now.upload?.path !== up.path || now.upload.sha256 !== up.sha256)
        throw new AppError('This is not the file the upload address was given for.', 409);
      if (
        !(await this.db.one(
          'select 1 from public.catalog_products where square_item_id = $1',
          [job.square_item_id],
          tx,
        ))
      )
        throw notFound('Product');
      // the same rules as staff's PUT /admin/products/:id/model, inside this transaction; a shown model is left as it is
      const row = await this.models.write(
        job.square_item_id,
        {
          url: model.url,
          kind: modelKind('ai'),
          label: model.label,
          heightMm: model.heightMm,
          posterUrl: null,
          hidden: true,
        },
        tx,
        true,
      );
      await this.db.exec(
        `update public.model_jobs set status = 'made', model = $2, error = null, progress = null, step = null, lease_until = null
          where id = $1`,
        [jobId, JSON.stringify(model)],
        tx,
      );
      return Boolean(row);
    });
    // the person who asked has left the shop: written without a log line of theirs
    if (written && who)
      await this.log.write(who, 'product.model_set', job.square_item_id, {
        kind: modelKind('ai'),
        heightMm: model.heightMm,
        hidden: true,
      });
  }

  /** It could not do this job: tried again until it has been tried three times. */
  async fail(tokenId: string, jobId: string, message: string) {
    const text =
      message.replace(/\s+/g, ' ').trim().slice(0, 500) || 'The 3D model job could not be done.';
    const job = await this.held(tokenId, jobId, HELD);
    const r = await this.db.one(
      `update public.model_jobs set status = case when attempts >= $4 then 'failed' else $5::text end, error = $2, lease_until = null, worker_id = null, progress = null, step = null
        where id = $1 and status in ('finding', 'making') and worker_id = $3 returning id`,
      [jobId, text, tokenId, MAX_ATTEMPTS, requeuedAs(job.status)],
    );
    if (!r) throw notYours();
  }
}
