import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage<{ running: boolean }>();
let last: Promise<unknown> = Promise.resolve();

/**
 * Photos are unpacked one after another, never several at once: each holds a few full-size pictures in memory while it is worked on, and
 * three products added quickly would otherwise hold three times that. Put only the work on the picture in a job, never a download or a call
 * to another service: every other photo waits for it.
 *
 * A job that asks for a turn of its own (one photo step built on another) runs straight away as part of the turn it already has: waiting
 * for itself to finish would stop every photo for good.
 */
export function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
  if (current.getStore()?.running) return job();
  const turn = { running: true };
  const run = last
    .then(() => current.run(turn, job))
    .finally(() => {
      // work a job left behind must queue again: its turn is over
      turn.running = false;
    });
  last = run.catch(() => undefined);
  return run;
}
