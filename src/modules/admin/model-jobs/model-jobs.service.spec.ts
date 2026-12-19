import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../common/errors.js';
import type { Db } from '../../../database/db.service.js';
import type { StorageService } from '../../../integrations/storage/storage.service.js';
import type { AdminLog } from '../admin-log.service.js';
import type { ProductModelsService } from '../products/product-models.service.js';
import type { ModelFiles } from './model-files.js';
import { PAGE_WHILE_WORKING } from './model-job-rules.js';
import { ModelJobsService } from './model-jobs.service.js';

const ITEM = 'ITEM-77';
const PAGE = 'https://www.webshop.example/item/77';

/** The job another Start made a moment earlier: working, and given no page. */
const otherJob = {
  id: '0b5f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
  square_item_id: ITEM,
  status: 'find_queued',
  progress: null,
  step: null,
  error: null,
  sources: null,
  request: null,
  model: null,
  thumbs: {},
  upload: null,
  page: null,
  attempts: 0,
  lease_until: null,
  worker_id: null,
  created_by: 'other-admin',
  requested_by: null,
  created_at: '2026-12-05T10:00:00.000Z',
  updated_at: '2026-12-05T10:00:00.000Z',
};

/**
 * Two Starts for a product with no job at the same moment: this one's `select ... for update` finds no row (the other's insert is not
 * committed yet) and its insert hits the other's row (`on conflict do nothing` returns nothing). After that, the job is the other's.
 */
function raceDb() {
  const one = vi.fn(async (sql: string) => {
    if (sql.includes('from public.catalog_products')) return { '?column?': 1 };
    if (sql.includes('from public.import_tokens')) return { '?column?': 1 };
    if (sql.includes('for update')) return null;
    if (sql.startsWith('insert into public.model_jobs')) return null;
    if (sql.includes('from public.model_jobs')) return otherJob;
    return null;
  });
  const db = {
    one,
    exec: vi.fn(async () => undefined),
    transaction: vi.fn(async (fn: (tx: object) => unknown) => fn({})),
  };
  return db;
}

function service(db: ReturnType<typeof raceDb>) {
  const log = { write: vi.fn(async () => undefined) };
  const svc = new ModelJobsService(
    db as unknown as Db,
    { deleteImages: vi.fn(async () => undefined) } as unknown as StorageService,
    { remove: vi.fn(async () => undefined), publicUrl: (p: string) => p } as unknown as ModelFiles,
    log as unknown as AdminLog,
    {} as unknown as ProductModelsService,
  );
  return { svc, log };
}

describe('ModelJobsService.start when another Start for the product wins the insert', () => {
  it('refuses a given page with 409 instead of answering with the other job, which has no page', async () => {
    const db = raceDb();
    const { svc, log } = service(db);
    const err = await svc.start('admin-1', ITEM, { page: PAGE }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).status).toBe(409);
    expect((err as AppError).message).toBe(PAGE_WHILE_WORKING);
    expect(log.write).not.toHaveBeenCalled();
  });

  it('without a page, answers with the other job and logs no start', async () => {
    const db = raceDb();
    const { svc, log } = service(db);
    const job = await svc.start('admin-1', ITEM, {});
    expect(job).toMatchObject({ id: otherJob.id, productId: ITEM, page: null });
    expect(log.write).not.toHaveBeenCalled();
  });
});
