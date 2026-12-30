import { afterEach, describe, expect, it, vi } from 'vitest';
import { RefundCheckService } from './refund-check.service.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('RefundCheckService timer', () => {
  it.each([
    [undefined, 2],
    ['', 2],
    ['0', 0],
    ['often', 0],
    ['1', 10],
  ])(
    'with REFUND_CHECK_INTERVAL_MINUTES=%s it runs %i times in 10 minutes',
    async (value, times) => {
      vi.useFakeTimers();
      vi.stubEnv('REFUND_CHECK_INTERVAL_MINUTES', value);
      const service = new RefundCheckService({} as never, {} as never);
      const run = vi
        .spyOn(service, 'run')
        .mockResolvedValue({ checked: 0, completed: 0, failed: 0 });
      service.onModuleInit();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(run).toHaveBeenCalledTimes(times);
      service.onModuleDestroy();
    },
  );
});
