import express from 'express';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { HostResolution } from '../../src/lib/hosts/eligibility.js';
import { RedisCache } from '../../src/lib/cache/redisCache.js';
import {
  PostgresEventRequestRepository,
  ensureEventRequestSchema,
} from '../../src/lib/repositories/postgresEventRequestRepository.js';
import { createDashboardRouter } from '../../src/web/dashboardRouter.js';
import {
  HostRouterDeps,
  createHostRouter,
} from '../../src/web/host/hostRouter.js';
import { publicRoutes } from '../../src/web/publicRoutes.js';
import { makeDeps, signIn } from '../web/dashboardHarness.js';
import {
  DISCORD_USER,
  makeHostDeps,
  signInWithDiscord,
} from '../web/host/hostHarness.js';
import {
  LoopbackClient,
  clientFor,
  closeServers,
  listen,
} from '../setup/loopbackServer.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Real Redis sessions and the real request store on an isolated schema;
// skipped without the throwaway stack.
const AVAILABLE = Boolean(
  process.env.DATABASE_URL && process.env.REDISCLOUD_URL,
);

const OTHER_HOST: HostResolution = {
  kind: 'host',
  meetupMemberId: '5353',
  discordUserId: DISCORD_USER.id,
  tier: 'regular',
  hostedCount: 2,
};

(AVAILABLE ? describe : describe.skip)(
  "a request post's Dashboard button, end to end",
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresEventRequestRepository;
    let id: string;

    beforeAll(async () => {
      schema = await useIsolatedSchema('request_link');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 3,
      });
      await ensureEventRequestSchema(pool);
      repo = new PostgresEventRequestRepository(pool);
      const created = await repo.create({
        meetupMemberId: '4242',
        discordUserId: DISCORD_USER.id,
        hostName: 'Hana',
        tier: 'regular',
        kind: 'fresh',
        sourceEventId: null,
        title: 'Board game night',
        description: 'Bring a game.',
        startLocal: '2026-12-05T19:00',
        duration: 'PT2H',
        rsvpLimit: 12,
        guestLimit: 1,
        featuredPhotoId: null,
        venueId: null,
        howToFindUs: null,
      });
      if (!created) {
        throw new Error('no request');
      }
      id = created.id;
    });

    afterEach(closeServers);

    afterAll(async () => {
      await pool.end();
      await schema.drop();
    });

    /** The three routers mounted as production mounts them, on real Redis. */
    async function site(
      host: Partial<HostRouterDeps> = {},
    ): Promise<LoopbackClient> {
      const cache = await RedisCache.instance();
      const app = express();
      app.set('trust proxy', 1);
      app.use(publicRoutes());
      app.use(
        '/dashboard',
        createDashboardRouter(makeDeps({ cache: async () => cache }).deps),
      );
      app.use(
        '/host',
        createHostRouter(
          makeHostDeps({
            cache: async () => cache,
            requestHost: async (requestId) =>
              (await repo.get(requestId))?.meetupMemberId,
            ...host,
          }).deps,
        ),
      );
      return clientFor(await listen(app));
    }

    /** Follows 302s from `path` with `cookie`; the last response and the hops. */
    async function follow(req: LoopbackClient, path: string, cookie = '') {
      const hops: string[] = [path];
      let res = await req.get(path).set('Cookie', cookie);
      while (res.status === 302 && hops.length < 6) {
        const next = String(res.headers.location);
        hops.push(next);
        if (!next.includes('request-link') && !next.startsWith('/requests/')) {
          break;
        }
        // eslint-disable-next-line no-await-in-loop -- each hop needs the last
        res = await req.get(next).set('Cookie', cookie);
      }
      return { res, hops };
    }

    it('signed out: three hops to the chooser, no cookie written', async () => {
      const req = await site();
      const { res, hops } = await follow(req, `/requests/${id}`);
      expect(hops).toEqual([
        `/requests/${id}`,
        `/dashboard/request-link/${id}`,
        `/host/request-link/${id}`,
      ]);
      expect(res.status).toBe(200);
      expect(res.text).toContain(`Request #${id}`);
      expect(res.text).not.toContain('Board game night');
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('a staff session ends at the queue card', async () => {
      const req = await site();
      const cookie = await signIn(req);
      const { hops } = await follow(req, `/requests/${id}`, cookie);
      expect(hops.at(-1)).toBe(`/dashboard/hosts/requests#request-${id}`);
    });

    it("the request's own host ends at their request page", async () => {
      const req = await site();
      const cookie = await signInWithDiscord(req);
      const { hops } = await follow(req, `/requests/${id}`, cookie);
      expect(hops.at(-1)).toBe(`/host/requests/${id}`);
    });

    it('another host gets the chooser, for a real and a missing id alike', async () => {
      const req = await site({
        resolve: vi.fn().mockResolvedValue(OTHER_HOST),
      });
      const cookie = await signInWithDiscord(req);
      const real = await follow(req, `/requests/${id}`, cookie);
      const missing = await follow(req, '/requests/987654', cookie);
      expect(real.res.status).toBe(200);
      expect(missing.res.status).toBe(200);
      expect(real.res.text).toContain(`Request #${id}`);
      expect(missing.res.text).toContain('Request #987654');
    });
  },
);
