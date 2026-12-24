import { withDeadline } from '../../util/deadline.js';
import { timedCache } from '../../web/timedCache.js';
import type { KeyValueCache } from '../cache/base.js';
import { releaseOwnedKey } from '../reports/buildLease.js';

/** How long a tick waits for one answer from Redis. Well under every tick's lease time. */
export const LEASE_WAIT_MS = 30 * 1000;

export interface TickCache {
  cache: KeyValueCache;
  /**
   * Gives a lease back if it is still this tick's. Rejects after the limit;
   * the lease is then still given back once Redis answers.
   */
  release: (key: string, value: string) => Promise<boolean>;
}

/**
 * The cache for one scheduler tick, with a time limit on connecting and on
 * each command. The real client waits while Redis is unreachable; without a
 * limit the tick never ends, later ticks are skipped and nobody is told. A
 * key won after its limit (the lease, a once-a-day key) is given back: the
 * tick that asked for it is over.
 */
export async function tickCache(
  getCache: () => Promise<KeyValueCache>,
  waitMs = LEASE_WAIT_MS,
): Promise<TickCache> {
  const inner = await withDeadline(waitMs, getCache);
  return {
    cache: timedCache(inner, waitMs, {
      onLateExclusiveSet: (key, value) => {
        // One that fails leaves a key that runs out by itself.
        releaseOwnedKey(inner, key, value).catch(() => undefined);
      },
    }),
    release: (key, value) =>
      withDeadline(waitMs, () => releaseOwnedKey(inner, key, value)),
  };
}
