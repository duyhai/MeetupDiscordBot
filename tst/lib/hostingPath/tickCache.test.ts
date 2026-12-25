import { describe, expect, it } from 'vitest';

import { DAILY_POST_LEASE_TTL_SEC } from '../../../src/lib/hostingPath/dailyPost.js';
import { FEEDBACK_LEASE_TTL_SEC } from '../../../src/lib/hostingPath/feedbackTick.js';
import { REMINDER_LEASE_TTL_SEC } from '../../../src/lib/hostingPath/reminderTick.js';
import {
  LEASE_WAIT_MS,
  tickCache,
} from '../../../src/lib/hostingPath/tickCache.js';
import { ANNOUNCE_LEASE_TTL_SEC } from '../../../src/lib/hosts/announceTick.js';
import { OutageCache } from '../../web/fakeCache.js';

describe('tickCache', () => {
  it.each([
    ['daily post', DAILY_POST_LEASE_TTL_SEC],
    ['feedback', FEEDBACK_LEASE_TTL_SEC],
    ['reminder', REMINDER_LEASE_TTL_SEC],
    ['announcement', ANNOUNCE_LEASE_TTL_SEC],
  ])('waits far less than the %s lease lasts', (_name, ttlSec) => {
    // A lease answered at the last moment still covers most of the work.
    expect(LEASE_WAIT_MS * 5).toBeLessThan(ttlSec * 1000);
  });

  it('names the cache, also when giving the lease back takes too long', async () => {
    const redis = new OutageCache();
    const { cache, release } = await tickCache(async () => redis, 10);
    await cache.exclusive_set('sample-claim', 'mine', 60);
    redis.goDown();
    await expect(release('sample-claim', 'mine')).rejects.toMatchObject({
      name: 'CacheTimeoutError',
    });
    redis.comeBack();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(redis.values.size).toBe(0);
  });
});
