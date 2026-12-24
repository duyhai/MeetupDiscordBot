import { describe, expect, it, vi } from 'vitest';

import {
  PathTickDeps,
  runPathTick,
  startPathScheduler,
} from '../../../src/lib/hostingPath/pathTick.js';
import { FakeCache } from '../../web/fakeCache.js';

const LEASE = { key: 'sample-claim', ttlSec: 300 };
// Wednesday 2026-12-23, noon Pacific.
const NOON = new Date('2026-12-23T20:00:00Z');

function setup(over: Partial<PathTickDeps> = {}) {
  const cache = new FakeCache();
  const work = vi.fn(async (_now: Date) => 'done');
  const deps: PathTickDeps = {
    now: () => NOON,
    cache: async () => cache,
    active: async () => true,
    ...over,
  };
  return { cache, work, run: () => runPathTick(deps, LEASE, work) };
}

describe('runPathTick', () => {
  it('works under the lease, and gives it back', async () => {
    const t = setup();
    t.work.mockImplementation(async () => {
      expect(t.cache.ttls.get(LEASE.key)).toBe(300);
      return 'done';
    });
    expect(await t.run()).toBe('done');
    expect(t.work).toHaveBeenCalledWith(NOON);
    expect(t.cache.values.size).toBe(0);
  });

  it('gives the lease back when the work fails', async () => {
    const t = setup();
    t.work.mockRejectedValue(new Error('down'));
    await expect(t.run()).rejects.toThrow('down');
    expect(t.cache.values.size).toBe(0);
  });

  it('does nothing while another process holds the lease, and leaves it', async () => {
    const t = setup();
    await t.cache.set(LEASE.key, 'someone-else');
    expect(await t.run()).toBeUndefined();
    expect(t.work).not.toHaveBeenCalled();
    expect(t.cache.values.get(LEASE.key)).toBe('someone-else');
  });

  it('leaves the lease of a process that took it over meanwhile', async () => {
    const t = setup();
    t.work.mockImplementation(async () => {
      await t.cache.set(LEASE.key, 'someone-else');
      return 'done';
    });
    await t.run();
    expect(t.cache.values.get(LEASE.key)).toBe('someone-else');
  });

  it('does nothing when the feature is not active', async () => {
    const t = setup({ active: async () => false });
    expect(await t.run()).toBeUndefined();
    expect(t.work).not.toHaveBeenCalled();
    expect(t.cache.values.size).toBe(0);
  });

  it.each([
    ['2026-12-23T17:59:00Z', 0], // 9:59 AM Pacific
    ['2026-12-23T18:00:00Z', 1], // 10:00 AM
    ['2026-12-24T03:59:00Z', 1], // 7:59 PM
    ['2026-12-24T04:00:00Z', 0], // 8:00 PM
  ])('keeps the quiet hours at %s', async (time, calls) => {
    const t = setup({ now: () => new Date(time) });
    await t.run();
    expect(t.work).toHaveBeenCalledTimes(calls);
  });
});

describe('startPathScheduler', () => {
  function start(
    tick: () => Promise<unknown>,
    env: Record<string, string> = { DATABASE_URL: 'postgres://x' },
    everyMs = 10 * 60_000,
  ) {
    let interval: (() => void) | undefined;
    const setIntervalFn = vi.fn((fn: () => void, _ms: number) => {
      interval = fn;
      return 0;
    });
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const fetch = vi.fn(async (_id: string) => null);
    startPathScheduler(
      { channels: { fetch } } as never,
      {
        name: 'Sample',
        everyMs,
        failing: {
          title: 'Sample is failing',
          description: 'Nothing goes out.',
        },
      },
      tick,
      { env, log, setIntervalFn: setIntervalFn as never },
    );
    return { again: () => interval?.(), setIntervalFn, log, fetch };
  }
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it('ticks now and at its interval, skipping a tick while one runs', async () => {
    let release: (() => void) | undefined;
    const tick = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const t = start(tick);
    expect(t.setIntervalFn.mock.calls[0][1]).toBe(10 * 60_000);
    expect(tick).toHaveBeenCalledTimes(1);
    t.again();
    expect(tick).toHaveBeenCalledTimes(1);
    release?.();
    await settle();
    t.again();
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('survives a tick that throws at once, and alerts after an hour of failures', async () => {
    const tick = vi.fn((): Promise<unknown> => {
      throw new Error('secret detail');
    });
    const t = start(tick);
    await settle();
    for (let i = 0; i < 4; i += 1) {
      t.again();
      // eslint-disable-next-line no-await-in-loop -- one tick after another
      await settle();
    }
    expect(t.fetch).not.toHaveBeenCalled();
    t.again();
    await settle();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.log.error).toHaveBeenCalledTimes(6);
    expect(t.log.error).toHaveBeenLastCalledWith('Sample tick failed: Error');
  });

  it('alerts on the first failure when it runs less than hourly', async () => {
    const t = start(
      async () => {
        throw new Error('down');
      },
      undefined,
      24 * 60 * 60_000,
    );
    await settle();
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it('never starts without DATABASE_URL', () => {
    const tick = vi.fn();
    const t = start(tick, {});
    expect(tick).not.toHaveBeenCalled();
    expect(t.setIntervalFn).not.toHaveBeenCalled();
    expect(t.log.warn).toHaveBeenCalledTimes(1);
  });
});
