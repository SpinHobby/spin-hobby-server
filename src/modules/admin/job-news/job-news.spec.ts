import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobChanged, waitForJobNews, type JobKind, type JobNewsWait } from './job-news.js';

const versionOf = (kind: JobKind) => waitForJobNews(kind, { since: null, seconds: 200, quiet: 0 });

/** A wait, and what it has answered so far (null while it waits). */
function waiting(kind: JobKind, options: JobNewsWait) {
  const wait = { answer: null as number | null };
  void waitForJobNews(kind, options).then((version) => (wait.answer = version));
  return wait;
}

describe('waiting for news of the photo computer’s jobs', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('answers at once when the screen has shown nothing, or a version from before a restart', async () => {
    const version = await versionOf('photos');
    expect(version).toBeGreaterThan(0);
    const wait = { seconds: 200, quiet: 15 };
    expect(await waitForJobNews('photos', { ...wait, since: version - 1000 })).toBe(version);
    expect(await waitForJobNews('photos', { ...wait, since: version + 1000 })).toBe(version);
  });

  it('says the same version when nothing happens in time', async () => {
    const since = await versionOf('photos');
    const wait = waiting('photos', { since, seconds: 200, quiet: 15 });
    await vi.advanceTimersByTimeAsync(199_000);
    expect(wait.answer).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wait.answer).toBe(since);
  });

  it('answers a finished job at once, and only for its own kind', async () => {
    const photos = await versionOf('photos');
    const descriptions = await versionOf('descriptions');
    const mine = waiting('photos', { since: photos, seconds: 200, quiet: 15 });
    const other = waiting('descriptions', { since: descriptions, seconds: 200, quiet: 15 });
    jobChanged('photos', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(mine.answer).toBe(photos + 1);
    expect(other.answer).toBeNull();
  });

  it('holds small news back while it is quiet, then tells it once', async () => {
    const since = await versionOf('photos');
    const wait = waiting('photos', { since, seconds: 200, quiet: 15 });
    jobChanged('photos', false);
    await vi.advanceTimersByTimeAsync(10_000);
    jobChanged('photos', false);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(wait.answer).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wait.answer).toBe(since + 2);
  });

  it('answers small news at once when it is not quiet, or no longer', async () => {
    const since = await versionOf('photos');
    const loud = waiting('photos', { since, seconds: 200, quiet: 0 });
    const later = waiting('photos', { since, seconds: 200, quiet: 15 });
    await vi.advanceTimersByTimeAsync(20_000);
    jobChanged('photos', false);
    await vi.advanceTimersByTimeAsync(0);
    expect(loud.answer).toBe(since + 1);
    expect(later.answer).toBe(since + 1);
  });

  it('tells a job that finished between two waits, also when small news came after it', async () => {
    const since = await versionOf('descriptions');
    jobChanged('descriptions', true);
    jobChanged('descriptions', false);
    const wait = waiting('descriptions', { since, seconds: 200, quiet: 15 });
    await vi.advanceTimersByTimeAsync(0);
    expect(wait.answer).toBe(since + 2);
  });
});
