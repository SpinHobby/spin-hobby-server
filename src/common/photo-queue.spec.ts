import { describe, expect, it } from 'vitest';
import { oneAtATime } from './photo-queue.js';

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('photos are worked on one after another', () => {
  it('starts a job only when the one before it has finished, in the order they were asked for', async () => {
    const seen: string[] = [];
    const job = (name: string) => async () => {
      seen.push(`${name} starts`);
      await pause();
      seen.push(`${name} ends`);
      return name;
    };
    const done = await Promise.all([oneAtATime(job('a')), oneAtATime(job('b'))]);
    expect(done).toEqual(['a', 'b']);
    expect(seen).toEqual(['a starts', 'a ends', 'b starts', 'b ends']);
  });

  it('goes on after a job that failed, and tells only its caller', async () => {
    const failed = oneAtATime(async () => {
      await pause();
      throw new Error('unreadable');
    });
    const next = oneAtATime(async () => 'next');
    await expect(failed).rejects.toThrow('unreadable');
    await expect(next).resolves.toBe('next');
  });

  it('runs a job inside a job as part of the same turn, so it cannot wait for itself', async () => {
    const seen: string[] = [];
    const outer = oneAtATime(async () => {
      const inner = await oneAtATime(async () => {
        await pause();
        return oneAtATime(async () => 'innermost');
      });
      seen.push(inner);
    });
    const other = oneAtATime(async () => {
      seen.push('other');
    });
    await Promise.all([outer, other]);
    expect(seen).toEqual(['innermost', 'other']);
  });

  it('makes work that outlives its job wait for a turn like any other', async () => {
    const seen: string[] = [];
    let late: Promise<void> | undefined;
    await oneAtATime(async () => {
      late = pause().then(() =>
        oneAtATime(async () => {
          seen.push('late');
        }),
      );
    });
    const long = oneAtATime(async () => {
      await pause();
      await pause();
      await pause();
      seen.push('long');
    });
    await long;
    await late;
    expect(seen).toEqual(['long', 'late']);
  });
});
