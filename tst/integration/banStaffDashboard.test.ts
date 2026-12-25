import { randomInt } from 'node:crypto';

import express from 'express';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import { RedisCache } from '../../src/lib/cache/redisCache.js';
import {
  ensureBanSchema,
  PostgresBanRepository,
} from '../../src/lib/repositories/postgresBanRepository.js';
import { createDashboardRouter } from '../../src/web/dashboardRouter.js';
import { ROLE_RECHECK_MS } from '../../src/web/session.js';
import { staffBanCheck } from '../../src/web/staffBan.js';
import {
  closeServers,
  listen,
  makeDeps,
  setCookie,
  signIn,
  startSignIn,
} from '../web/dashboardHarness.js';
import { clientFor } from '../setup/loopbackServer.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Real Redis sessions and the real ban list on an isolated schema; skipped
// without the throwaway stack.
const AVAILABLE = Boolean(
  process.env.DATABASE_URL && process.env.REDISCLOUD_URL,
);
const STAFF = '223456789012345678';
const LINKED_MEETUP = '1044';

(AVAILABLE ? describe : describe.skip)('a ban and the staff dashboard', () => {
  let schema: { drop(): Promise<void> };
  let pool: pg.Pool;
  let repo: PostgresBanRepository;

  const ban = async (memberId: string) => {
    const outcome = await repo.record({
      memberId,
      memberName: 'Sample Moderator',
      bannedOn: null,
      notes: '',
      recordedBy: STAFF,
    });
    if (!outcome.ok) throw new Error('test ban was refused');
    return outcome.ban.id;
  };

  beforeAll(async () => {
    schema = await useIsolatedSchema('banstaff');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    await ensureBanSchema(pool);
    repo = new PostgresBanRepository(pool);
  });
  beforeEach(() => repo.deleteAllForTest());
  afterEach(closeServers);
  afterAll(async () => {
    await pool?.end();
    await schema?.drop();
  });

  async function dashboard() {
    const cache = await RedisCache.instance();
    const clock = { now: Date.now() };
    // Someone new each time: "sessions ended" marks stay in the shared Redis,
    // and these are ahead of the real time.
    const user = {
      id: `9${String(randomInt(1e12)).padStart(16, '0')}`,
      username: 'Sample Moderator',
    };
    const base = makeDeps();
    const { deps } = makeDeps({
      oauth: { ...base.deps.oauth, fetchIdentity: async () => user },
      cache: async () => cache,
      now: () => clock.now,
      isBanned: staffBanCheck({
        isBanned: (accounts) => repo.isBanned(accounts),
        meetupIdForDiscord: async () => LINKED_MEETUP,
      }),
    });
    const app = express();
    app.use('/dashboard', createDashboardRouter(deps));
    return { req: clientFor(await listen(app)), clock, user };
  }

  it.each(['the linked Meetup account', 'the Discord account'])(
    'on %s: sessions end, sign-in is refused, and lifting it opens the door',
    async (which) => {
      const { req, clock, user } = await dashboard();
      const cookie = await signIn(req);
      const open = async (c: string) =>
        (await req.get('/dashboard').set('Cookie', c)).status;
      expect(await open(cookie)).toBe(200);

      let id: number;
      if (which === 'the Discord account') {
        id = await ban('2001');
        await repo.addIdentity(id, 'discord', user.id, STAFF);
      } else {
        id = await ban(LINKED_MEETUP);
      }
      clock.now += ROLE_RECHECK_MS;
      expect(await open(cookie)).toBe(403);
      const { state, oauthCookie } = await startSignIn(req);
      const refused = await req
        .get(`/dashboard/auth/callback?state=${state}&code=c`)
        .set('Cookie', oauthCookie);
      expect(refused.status).toBe(403);
      expect(setCookie(refused, 'dash_sid')).toBeUndefined();

      await repo.lift(id, STAFF, 'test lift');
      clock.now += 1;
      expect(await open(await signIn(req))).toBe(200);
      clock.now += ROLE_RECHECK_MS;
    },
  );

  it('a ban that only shares the name changes nothing', async () => {
    const { req } = await dashboard();
    await ban('2002');
    expect(await signIn(req)).toMatch(/^dash_sid=/);
  });
});
