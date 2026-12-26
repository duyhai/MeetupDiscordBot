import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  EventFee,
  PostgresEventFeeRepository,
  ensureEventFeeSchema,
} from '../../src/lib/repositories/postgresEventFeeRepository.js';
import {
  PostgresBanRepository,
  ensureBanSchema,
} from '../../src/lib/repositories/postgresBanRepository.js';
import { dashboardPool } from '../../src/lib/repositories/dashboardPool.js';
import { feeHostCannotSettle } from '../../src/web/host/hostDeps.js';
import {
  PayRouteDeps,
  registerPayActions,
  registerPayPage,
} from '../../src/web/host/payRoutes.js';
import {
  EVENT_ID,
  EVENT_START,
  NOW,
  eventFacts,
  fakeRsvps,
} from '../web/host/feeFakes.js';
import {
  ORIGIN,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
} from '../web/host/hostHarness.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const STAFF = '123456789012345678';
const DEE = '7001';
const DEE_DISCORD = '111111111111111111';
const KIT = '7002';
const ANN = '5001';
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** The pay page over a real database, with the look-up production uses. */
(POSTGRES_AVAILABLE ? describe : describe.skip)(
  "the pay page when the host can't settle the fee",
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let fees: PostgresEventFeeRepository;
    let bans: PostgresBanRepository;
    let fee: EventFee;

    beforeAll(async () => {
      schema = await useIsolatedSchema('pay_away');
      pool = await dashboardPool();
      await ensureEventFeeSchema(pool);
      await ensureBanSchema(pool);
      await pool.query(`CREATE TABLE members (
        discord_user_id TEXT PRIMARY KEY,
        meetup_id TEXT UNIQUE
      )`);
    });

    beforeEach(async () => {
      await pool.query(
        'TRUNCATE members, host_pay_handles, event_fee_payments, event_fee_events, event_fees RESTART IDENTITY CASCADE',
      );
      fees = new PostgresEventFeeRepository(pool);
      bans = new PostgresBanRepository(pool);
      await bans.deleteAllForTest();
      fee = await fees.setFee(
        {
          meetupEventId: EVENT_ID,
          hostMemberId: DEE,
          amountCents: 1500,
          covers: 'Hot pot and drinks',
          payByDays: 2,
          refundLine: 'until-pay-by',
          methods: ['venmo'],
          eventStart: EVENT_START,
        },
        DEE,
      );
      await fees.saveHandles(DEE, { venmo: 'sample-dee' });
    });

    afterEach(closeServers);
    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    const ban = async (memberId: string) => {
      const outcome = await bans.record({
        memberId,
        memberName: 'Sample Person',
        bannedOn: null,
        notes: '',
        recordedBy: STAFF,
      });
      if (!outcome.ok) throw new Error('test ban was refused');
      return outcome.ban.id;
    };

    /** Someone going, signed in from the pay link. */
    async function ann() {
      const deps: PayRouteDeps = {
        fees: async () => fees,
        rsvps: fakeRsvps({
          [EVENT_ID]: eventFacts({
            hosts: [
              { meetupMemberId: DEE, name: 'Sample Dee' },
              { meetupMemberId: KIT, name: 'Sample Kit' },
            ],
          }),
        }),
        features: { decide: async () => true },
        hostCannotSettle: feeHostCannotSettle,
        now: () => NOW.getTime(),
      };
      const { req } = await makeHostApp({
        resolve: vi
          .fn()
          .mockResolvedValue({ kind: 'refused', reason: 'not-linked' }),
        meetup: {
          buildAuthUrl: (state: string) =>
            `https://secure.meetup.com/oauth2/authorize?state=${state}`,
          exchangeCode: vi.fn().mockResolvedValue({
            accessToken: 'a',
            refreshToken: 'r',
            expiresAt: Date.now() + 60 * 60 * 1000,
          }),
          fetchSelf: vi.fn().mockResolvedValue({ id: ANN, name: 'Sample Ann' }),
        },
        attendees: async () => true,
        publicPages: (router, tools) => registerPayPage(router, tools, deps),
        pages: (router) => registerPayActions(router, deps),
      });
      const pay = `/host/pay/${fee.slug}`;
      const start = await req.get(
        `/host/auth/meetup/start?next=${encodeURIComponent(pay)}`,
      );
      const state = locationOf(start).searchParams.get('state') ?? '';
      const done = await req
        .get(`/host/auth/meetup/complete?state=${state}&code=m`)
        .set(
          'Cookie',
          `${setCookie(start, 'host_oauth_meetup')}; ${setCookie(start, 'host_next')}`,
        );
      const sid = setCookie(done, 'host_sid') ?? '';
      const page = async () => (await req.get(pay).set('Cookie', sid)).text;
      const press = async (path: string, body: Record<string, string> = {}) => {
        const csrf = /name="_csrf" value="([^"]+)"/.exec(await page())?.[1];
        return req
          .post(`/host/pay/${path}`)
          .set('Cookie', sid)
          .set('Origin', ORIGIN)
          .type('form')
          .send({ _csrf: csrf ?? '', slug: fee.slug, ...body });
      };
      return { page, press };
    }

    it('on: no details, but code, "I\'ve paid" and Undo; off: all back at once', async () => {
      const { page, press } = await ann();
      expect(await page()).toContain('sample-dee');
      const code = (await fees.paymentOf(fee.id, ANN))?.code ?? 'none';

      const id = await ban(DEE);
      const held = await page();
      expect(held).not.toContain('sample-dee');
      expect(held).toContain('pay here right now');
      expect(held).toContain(`1.5GA ${code}`);
      // Kept as they were.
      expect(await fees.handlesOf(DEE)).toEqual({ venmo: 'sample-dee' });
      const said = await press('said', { method: 'venmo', amount: '1500' });
      expect(said.status).toBe(303);
      expect((await fees.paymentOf(fee.id, ANN))?.state).toBe('says_paid');
      expect((await press('unsay')).status).toBe(303);
      expect((await fees.paymentOf(fee.id, ANN))?.state).toBe('unpaid');

      await bans.lift(id, STAFF, 'test lift');
      const back = await page();
      expect(back).toContain('sample-dee');
      expect(back).toContain(`1.5GA ${code}`);
      expect(back).not.toContain('pay here right now');
    });

    it('the linked Discord account counts; a co-host does not', async () => {
      const { page } = await ann();
      await ban(KIT);
      expect(await page()).toContain('sample-dee');
      const other = await ban('9001');
      await bans.addIdentity(other, 'discord', DEE_DISCORD, STAFF);
      expect(await page()).toContain('sample-dee');
      await pool.query('INSERT INTO members VALUES ($1, $2)', [
        DEE_DISCORD,
        DEE,
      ]);
      expect(await page()).not.toContain('sample-dee');
    });

    it('a table that hangs: many views hold one connection, and it comes back within seconds', async () => {
      const locker = new pg.Client({
        connectionString: process.env.DATABASE_URL,
      });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query('LOCK TABLE member_bans IN ACCESS EXCLUSIVE MODE');
        const from = Date.now();
        const views = Array.from({ length: 12 }, () =>
          feeHostCannotSettle(DEE).catch(() => 'failed'),
        );
        // A pool of three: with a look-up for each view this would wait.
        await fees.feeBySlug(fee.slug);
        expect(Date.now() - from).toBeLessThan(1_000);
        expect(new Set(await Promise.all(views))).toEqual(new Set(['failed']));
        expect(Date.now() - from).toBeLessThan(4_500);
        // Ended in the database too, not only given up on here.
        const { rows } = await locker.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_locks
            WHERE relation = 'member_bans'::regclass AND NOT granted`,
        );
        expect(rows[0].n).toBe('0');
        // Three hosts at once take every connection, for about two seconds.
        const three = ['7101', '7102', '7103'].map((id) =>
          feeHostCannotSettle(id).catch(() => 'failed'),
        );
        await sleep(200);
        const again = Date.now();
        await fees.feeBySlug(fee.slug);
        expect(Date.now() - again).toBeLessThan(3_000);
        expect(new Set(await Promise.all(three))).toEqual(new Set(['failed']));
      } finally {
        await locker.query('ROLLBACK');
        await locker.end();
      }
      expect(await feeHostCannotSettle(DEE)).toBe(false);
    });
  },
);
