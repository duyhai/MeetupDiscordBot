import { Mock, expect, vi } from 'vitest';

/**
 * Waits until `fn` has been called `times` times, and until everything that
 * follows that call without waiting on something else has run too. For "the
 * second request has arrived and is waiting": a fixed sleep is a guess that
 * a busy machine proves wrong. There is no limit of its own to tune: the
 * test's time limit ends it first.
 */
export async function untilCalled(fn: Mock, times: number): Promise<void> {
  await vi.waitFor(
    () => expect(fn.mock.calls.length).toBeGreaterThanOrEqual(times),
    { timeout: 60_000, interval: 5 },
  );
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}
