import { describe, expect, it, vi } from 'vitest';

import {
  FEE_PURGE_EVERY_MS,
  startFeePurge,
} from '../../../src/lib/fees/feePurge.js';

const flush = () => new Promise((r) => setImmediate(r));

describe('the daily fee purge', () => {
  const setup = (
    env: Record<string, string | undefined>,
    purge = vi.fn().mockResolvedValue({ fees: 0, auditRows: 0 }),
  ) => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    startFeePurge(async () => ({ purge }), {
      env,
      log,
      now: () => new Date('2027-06-01T00:00:00Z'),
      setIntervalFn: ((fn: () => void, ms: number) => {
        timers.push({ fn, ms });
        return 0;
      }) as unknown as typeof setInterval,
    });
    return { timers, log, purge };
  };

  it('never starts without a database', () => {
    const { timers, purge } = setup({});
    expect(timers).toEqual([]);
    expect(purge).not.toHaveBeenCalled();
  });

  it('runs once at start and then once a day', async () => {
    const { timers, purge } = setup({ DATABASE_URL: 'postgres://x' });
    await flush();
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge).toHaveBeenCalledWith(new Date('2027-06-01T00:00:00Z'));
    expect(timers.map((t) => t.ms)).toEqual([FEE_PURGE_EVERY_MS]);
    expect(FEE_PURGE_EVERY_MS).toBe(24 * 60 * 60 * 1000);
    timers[0].fn();
    await flush();
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it('logs counts only when something went, and never throws', async () => {
    const purge = vi
      .fn()
      .mockResolvedValueOnce({ fees: 2, auditRows: 5 })
      .mockRejectedValueOnce(new Error('postgres down'));
    const { timers, log } = setup({ DATABASE_URL: 'postgres://x' }, purge);
    await flush();
    expect(log.info).toHaveBeenCalledWith(
      'Event fee purge: 2 fees and 5 trail rows deleted',
    );
    timers[0].fn();
    await flush();
    expect(log.error).toHaveBeenCalledWith('Event fee purge failed: Error');
  });
});
