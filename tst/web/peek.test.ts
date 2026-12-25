import { describe, expect, it, vi } from 'vitest';

import { singleFlight } from '../../src/lib/hosts/promotionCandidates.js';
import { createRetentionLoader } from '../../src/lib/retention/retention.js';

describe('looking at a slow list without starting it', () => {
  it('singleFlight.peek never reads, and gives the last value kept', async () => {
    let clock = 0;
    const read = vi.fn(async () => 7);
    const get = singleFlight(read, 1000, { now: () => clock });
    expect(get.peek()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    await get();
    clock = 5000;
    expect(get.peek()).toBe(7);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('the retention loader too', async () => {
    const aggregates = vi.fn(async () => ({
      cohorts: [],
      months: [],
      years: [],
      dormancy: [],
      hosts: [],
      hostsOutside: 0,
    }));
    const snapshot = vi.fn(async () => ({
      hasFinishedFull: async () => true,
      lastFinishedRun: async () => undefined,
    }));
    const loader = createRetentionLoader({
      store: async () => ({ aggregates }),
      snapshot,
      now: () => new Date('2026-10-05T18:00:00Z'),
    });
    expect(loader.peek()).toBeUndefined();
    expect(snapshot).not.toHaveBeenCalled();
    await loader.load();
    expect(loader.peek()?.asOf).toBe('2026-10-05');
    expect(aggregates).toHaveBeenCalledTimes(1);
  });
});
