import { EventEmitter } from 'node:events';

/** The lists that wait for news: Photos (photo batches), Descriptions (describe jobs) and Make drafts from photos (listing jobs). */
export const JOB_KINDS = ['photos', 'descriptions', 'listings'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/**
 * News about the photo computer's jobs, kept in this server's memory like the drafts' news (../imports/wake.ts), so the
 * screens with these lists wait for it (GET /admin/job-news) instead of asking the database on a timer. `version` moves with every change;
 * `finished` is the version of the last job that was done or failed, which a screen hears about at once. Everything else (progress, staff
 * pressing a button) is small news a screen may ask to hear about less often. The shop runs one server, so memory is enough; versions
 * start from the clock, so after a restart every screen is out of date once, looks, and waits again.
 */
const bus = new EventEmitter();
bus.setMaxListeners(0);
const start = Date.now();
const news: Record<JobKind, { version: number; finished: number }> = {
  photos: { version: start, finished: start },
  descriptions: { version: start, finished: start },
  listings: { version: start, finished: start },
};

/** Something changed in this kind's jobs; `finished` when the photo computer is done with one (or could not do it). */
export function jobChanged(kind: JobKind, finished: boolean) {
  const now = news[kind];
  now.version++;
  if (finished) now.finished = now.version;
  bus.emit(kind);
}

export interface JobNewsWait {
  /** The version the screen has shown; null (it has shown none) is answered at once. */
  since: number | null;
  /** The longest wait. */
  seconds: number;
  /** For this long only a finished job is news; small news is held back until then. */
  quiet: number;
}

/** Waits for news of this kind after `since` (or until `seconds` pass), then says which version it is at now. */
export function waitForJobNews(
  kind: JobKind,
  { since, seconds, quiet }: JobNewsWait,
): Promise<number> {
  const now = news[kind];
  // a version from the future was given out before a restart
  if (since === null || since > now.version) return Promise.resolve(now.version);
  return new Promise((resolve) => {
    let quietOver = quiet <= 0;
    const done = () => {
      clearTimeout(quietTimer);
      clearTimeout(endTimer);
      bus.off(kind, look);
      resolve(now.version);
    };
    const look = () => {
      if (now.finished > since || (quietOver && now.version > since)) done();
    };
    const quietTimer = setTimeout(() => {
      quietOver = true;
      look();
    }, quiet * 1000);
    const endTimer = setTimeout(done, seconds * 1000);
    bus.on(kind, look);
    look();
  });
}
