import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { RedisCache } from '../../src/lib/cache/redisCache.js';
import { PostgresWrappedBackfillRepository } from '../../src/lib/repositories/postgresWrappedBackfillRepository.js';
import { PostgresWrappedEntryRepository } from '../../src/lib/repositories/postgresWrappedEntryRepository.js';
import {
  CachedWrapped,
  WRAPPED_STATS_VERSION,
  wrappedBuildLimiter,
  wrappedCacheKey,
} from '../../src/lib/wrapped/cache.js';
import { wrappedPageDeps } from '../../src/web/host/hostDeps.js';
import { createHostRouter } from '../../src/web/host/hostRouter.js';
import { registerWrappedPage } from '../../src/web/host/wrappedPage.js';
import { clientFor, closeServers, listen } from '../setup/loopbackServer.js';
import { makeHostDeps, signInWithDiscord } from '../web/host/hostHarness.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// /host/wrapped with its production wiring (hostDeps.wrappedPageDeps) over a
// real Postgres and Redis. A past year exists only as a wrapped_entries row
// (Redis keeps this year alone), so the page must read that row: before the
// stores were wired it built every past year live and spent the hourly slot.
const AVAILABLE = Boolean(
  process.env.DATABASE_URL && process.env.REDISCLOUD_URL,
);

if (!AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    'Skipping the Wrapped page wiring integration tests: set DATABASE_URL and REDISCLOUD_URL to run them.',
  );
}

const suffix = String(Date.now()).slice(-9);
const USER = `4${suffix}0001`.padEnd(18, '0');
const ME = `6${suffix}`;
const THIS_YEAR = new Date().getUTCFullYear();
const STORED = THIS_YEAR - 1;
const NOT_STORED = THIS_YEAR - 2;

const stored: CachedWrapped = {
  meetupId: ME,
  stats: {
    year: STORED,
    firstEvent: {
      id: '1',
      title: 'Saturday Hike',
      dateTime: `${String(STORED)}-03-02T10:00:00-08:00`,
      eventUrl: 'https://www.meetup.com/e/1/',
    },
    attendedThisYear: 12,
    attendedAllTime: 40,
    topTypes: [],
    hosting: null,
    busiestMonth: null,
    longestStreakMonths: 5,
    activeYears: [NOT_STORED, STORED, THIS_YEAR],
  },
  companions: { named: [], otherCount: 0 },
  builtAt: new Date().toISOString(),
  statsVersion: WRAPPED_STATS_VERSION,
};

const strip = (text: string) => text.replace(/\s+/g, ' ');

(AVAILABLE ? describe : describe.skip)(
  '/host/wrapped with the production wiring (integration)',
  () => {
    let schema: { drop(): Promise<void> };
    let redis: RedisCache;
    let entries: PostgresWrappedEntryRepository;
    let queue: PostgresWrappedBackfillRepository;
    let req: ReturnType<typeof clientFor>;
    let sid: string;
    const years = [NOT_STORED, STORED, THIS_YEAR];

    beforeAll(async () => {
      schema = await useIsolatedSchema('wrapped_page_wiring');
      entries = await PostgresWrappedEntryRepository.instance();
      queue = await PostgresWrappedBackfillRepository.instance();
      redis = await RedisCache.instance();
      await entries.put(USER, STORED, stored, new Date());

      const { deps } = makeHostDeps({
        discord: {
          buildLoginUrl: (state: string) =>
            `https://discord.com/oauth2/authorize?state=${state}`,
          exchangeCode: async () => 'discord-access',
          fetchIdentity: async () => ({ id: USER, username: 'Dee' }),
        },
        resolve: vi.fn().mockResolvedValue({
          kind: 'host',
          meetupMemberId: ME,
          discordUserId: USER,
          tier: 'regular',
          hostedCount: 1,
        }),
        pages: (router) => registerWrappedPage(router, wrappedPageDeps()),
      });
      const app = express();
      app.set('trust proxy', 1);
      app.use('/host', createHostRouter(deps));
      req = clientFor(await listen(app));
      sid = await signInWithDiscord(req);
    });

    afterAll(async () => {
      await closeServers();
      await Promise.all(
        years.map((year) => redis.remove(wrappedCacheKey(USER, year))),
      );
      await schema.drop();
    });

    it('a past year held only in wrapped_entries renders from the row: no build, the hourly slot untouched, no Redis copy', async () => {
      expect(await redis.get(wrappedCacheKey(USER, STORED))).toBeFalsy();

      const res = await req
        .get(`/host/wrapped?year=${String(STORED)}`)
        .set('Cookie', sid);

      expect(res.status).toBe(200);
      expect(strip(res.text)).toContain(
        `Attended in ${String(STORED)}</dt> <dd>12</dd>`,
      );
      expect(wrappedBuildLimiter.isLimited(USER)).toBe(false);
      expect(await redis.get(wrappedCacheKey(USER, STORED))).toBeFalsy();
    });

    it('a member whose slot is spent still gets that stored year, without the hourly-limit notice', async () => {
      wrappedBuildLimiter.take(USER);

      const res = await req
        .get(`/host/wrapped?year=${String(STORED)}`)
        .set('Cookie', sid);

      expect(res.status).toBe(200);
      expect(strip(res.text)).toContain(
        `Attended in ${String(STORED)}</dt> <dd>12</dd>`,
      );
      expect(res.text).not.toContain('less than an hour ago');
      expect(await queue.position(USER)).toBeUndefined();
    });

    it('the same member opening a year with no stored copy is queued in wrapped_queue and told when it will be ready', async () => {
      expect(wrappedBuildLimiter.isLimited(USER)).toBe(true);

      const res = await req
        .get(`/host/wrapped?year=${String(NOT_STORED)}`)
        .set('Cookie', sid);

      expect(res.status).toBe(200);
      expect(res.text).toContain('less than an hour ago');
      expect(strip(res.text)).toContain('Queued — it&#39;ll be ready by about');
      expect((await queue.position(USER))?.row.year).toBe(NOT_STORED);
    });
  },
);
