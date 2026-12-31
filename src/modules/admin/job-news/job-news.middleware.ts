import { type MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { jobChanged, type JobKind } from './job-news.js';

/**
 * The requests that change each kind of job. Claiming is left out on purpose: the photo computer claims even when there is no work, so it
 * would be news around the clock. What a claim changes (a job started, or taken back from a computer that vanished) shows with the job's
 * first progress report, or with the slow look a screen takes when a wait ends without news. A listing job a claim gives up on (its photo
 * computer vanished three times) is told by the claim itself (../imports/listing-jobs.service.ts).
 */
const CHANGES: { kind: JobKind; finished: boolean; paths: string[] }[] = [
  {
    kind: 'photos',
    finished: true,
    paths: ['gleamshelf/jobs/:id/result', 'gleamshelf/jobs/:id/fail'],
  },
  {
    kind: 'photos',
    finished: false,
    paths: ['gleamshelf/jobs/:id/progress', 'admin/photo-batches', 'admin/photo-batches/*path'],
  },
  {
    kind: 'descriptions',
    finished: true,
    paths: ['gleamshelf/describe-jobs/:id/result', 'gleamshelf/describe-jobs/:id/fail'],
  },
  {
    kind: 'descriptions',
    finished: false,
    paths: [
      'gleamshelf/describe-jobs/:id/progress',
      'admin/describe-jobs',
      'admin/describe-jobs/*path',
    ],
  },
  {
    kind: 'listings',
    finished: true,
    paths: ['gleamshelf/listing-jobs/:id/result', 'gleamshelf/listing-jobs/:id/fail'],
  },
  {
    kind: 'listings',
    finished: false,
    paths: [
      'gleamshelf/listing-jobs/:id/progress',
      'admin/listing-jobs',
      'admin/listing-jobs/*path',
      // a finished photo's row also says what became of its draft
      'admin/imports/:id/add',
      'admin/imports/:id/restock',
      'admin/imports/:id/reject',
    ],
  },
];

/** Tells the waiting screens once the request has been answered, and only when it succeeded. */
const tellsJobNews =
  (kind: JobKind, finished: boolean) => (_req: Request, res: Response, next: NextFunction) => {
    res.on('finish', () => {
      if (res.statusCode < 400) jobChanged(kind, finished);
    });
    next();
  };

/** Watches the job routes. Nest adds the API's own path prefix (API_PREFIX) to these paths when one is set. */
export function watchJobRoutes(consumer: MiddlewareConsumer) {
  for (const { kind, finished, paths } of CHANGES)
    consumer
      .apply(tellsJobNews(kind, finished))
      .forRoutes(...paths.map((path) => ({ path, method: RequestMethod.POST })));
}
