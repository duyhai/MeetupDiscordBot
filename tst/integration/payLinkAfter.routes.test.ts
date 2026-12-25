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

import { featureService } from '../../src/lib/features/service.js';
import type { HostResolution } from '../../src/lib/hosts/eligibility.js';
import {
  EventFee,
  PostgresEventFeeRepository,
  Tick,
  ensureEventFeeSchema,
} from '../../src/lib/repositories/postgresEventFeeRepository.js';
import {
  PostgresFeatureFlagRepository,
  ensureFeatureFlagSchema,
} from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { attendeeAdmission } from '../../src/web/host/hostDeps.js';
import {
  registerPayActions,
  registerPayPage,
} from '../../src/web/host/payRoutes.js';
import type { LoopbackClient } from '../setup/loopbackServer.js';
import {
  EVENT_ID,
  EVENT_START,
  eventFacts,
  fakeRsvps,
} from '../web/host/feeFakes.js';
import {
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
} from '../web/host/hostHarness.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const DAY = 24 * 60 * 60 * 1000;
const DEE = '7001';
const KIT = '7002';
const LEADER = '6001';
const PAID = '5001';
const SAID = '5002';
const REFUNDED = '5003';
const MISSING = '5004';
const OPENED = '5005';
const NEVER = '5006';
const BANNED = '5007';
const PAYERS = [PAID, SAID, REFUNDED, MISSING, OPENED, BANNED];

/** What a page says about someone's payment, or where a host is paid. */
const PRIVATE =
  /1\.5GA|You said you paid|marked you|marked your|did not get|sample-dee/;

/**
 * The pay link after someone paid, over the real store, flag, admission and
 * routes; only Meetup's answer and the two sign-in providers are made up.
 */
(POSTGRES_AVAILABLE ? describe : describe.skip)('the pay link, after', () => {
  let schema: { drop(): Promise<void> };
  let pool: pg.Pool;
  let repo: PostgresEventFeeRepository;
  let flags: PostgresFeatureFlagRepository;
  let fee: EventFee;

  beforeAll(async () => {
    schema = await useIsolatedSchema('pay_after');
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: 3,
    });
    await ensureEventFeeSchema(pool);
    await ensureFeatureFlagSchema(pool);
  });

  const flag = async (stage: 'on' | 'off') => {
    const now = await flags.get('event-fees');
    await flags.set(
      'event-fees',
      { stage, percent: 0 },
      now.version,
      '123456789012345678',
    );
  };

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE host_pay_handles, event_fee_payments, event_fee_events, event_fees RESTART IDENTITY CASCADE',
    );
    repo = new PostgresEventFeeRepository(pool);
    flags = new PostgresFeatureFlagRepository(pool);
    if ((await flags.get('event-fees')).stage !== 'on') {
      await flag('on');
    }
    fee = await repo.setFee(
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
      { venmo: { to: 'sample-dee' } },
    );
    for (const id of PAYERS) {
      // eslint-disable-next-line no-await-in-loop
      await repo.openPayment(fee.id, id, 1);
      if (id !== OPENED) {
        // eslint-disable-next-line no-await-in-loop
        await repo.sayPaid(fee.id, id, 'venmo', 1, 1500);
      }
    }
    const tick = async (
      id: string,
      action: Tick['action'],
      expected: Tick['expect'],
    ) => {
      const row = await repo.paymentOf(fee.id, id);
      await repo.tick({
        feeId: fee.id,
        meetupMemberId: id,
        actor: DEE,
        action,
        expect: expected,
        people: 1,
        amountCents: 1500,
        version: row?.version ?? 0,
      });
    };
    await tick(PAID, 'confirm', 'says_paid');
    await tick(REFUNDED, 'confirm', 'says_paid');
    await tick(REFUNDED, 'refund', 'paid');
    await tick(MISSING, 'not-received', 'says_paid');
  });

  afterEach(closeServers);
  afterAll(async () => {
    await pool?.end();
    await schema?.drop();
  });

  /** Nobody is going any more. */
  const world = (over: { cancelled?: boolean; now?: Date } = {}) => {
    const rsvps = fakeRsvps({
      [EVENT_ID]: {
        ...eventFacts({
          hosts: [
            { meetupMemberId: DEE, name: 'Sample Dee' },
            { meetupMemberId: KIT, name: 'Sample Kit' },
          ],
          rsvps: [],
        }),
        cancelled: over.cancelled ?? false,
      },
    });
    const features = featureService(async () => flags);
    const deps = {
      fees: async () => repo,
      rsvps,
      features,
      hostCannotSettle: async () => false,
      now: () => (over.now ?? new Date('2026-12-08T20:00:00Z')).getTime(),
    };
    return async (memberId?: string) => {
      const staff: HostResolution = {
        kind: 'member',
        meetupMemberId: memberId ?? '',
        discordUserId: '123456789012345678',
        staffRoles: memberId === LEADER ? ['leadership'] : [],
      };
      const outside: HostResolution = {
        kind: 'refused',
        reason: memberId === BANNED ? 'banned' : 'not-linked',
      };
      const { req } = await makeHostApp({
        resolve: vi
          .fn()
          .mockResolvedValue(memberId === LEADER ? staff : outside),
        meetup: {
          buildAuthUrl: (state: string) =>
            `https://secure.meetup.com/oauth2/authorize?state=${state}`,
          exchangeCode: vi.fn().mockResolvedValue({
            accessToken: 'a',
            refreshToken: 'r',
            expiresAt: Date.now() + 60 * 60 * 1000,
          }),
          fetchSelf: vi
            .fn()
            .mockResolvedValue({ id: memberId, name: 'Sample Ann' }),
        },
        attendees: attendeeAdmission(deps),
        publicPages: (router, tools) => registerPayPage(router, tools, deps),
        pages: (router) => registerPayActions(router, deps),
      });
      const pay = `/host/pay/${fee.slug}`;
      if (memberId === undefined) {
        const page = await req.get(pay);
        return { req, sid: '', admitted: false, page };
      }
      const { sid, status } = await signIn(req, pay);
      const page = await req.get(pay).set('Cookie', sid);
      return { req, sid, admitted: status === 302 && sid !== '', page };
    };
  };

  async function signIn(req: LoopbackClient, pay: string) {
    const start = await req.get(
      `/host/auth/meetup/start?next=${encodeURIComponent(pay)}`,
    );
    const state = locationOf(start).searchParams.get('state') ?? '';
    const done = await req
      .get(`/host/auth/meetup/complete?state=${state}&code=m`)
      .set(
        'Cookie',
        [
          setCookie(start, 'host_oauth_meetup'),
          setCookie(start, 'host_next'),
        ].join('; '),
      );
    return { status: done.status, sid: setCookie(done, 'host_sid') ?? '' };
  }

  const codeOf = async (id: string) =>
    (await repo.paymentOf(fee.id, id))?.code ?? 'none';

  it.each([
    ['paid', PAID, 'marked you as paid'],
    ['said they paid', SAID, 'You said you paid with Venmo'],
    ['refunded', REFUNDED, 'marked your payment as'],
    ['not received', MISSING, 'did not get your payment'],
  ])(
    'no longer going, %s: signs in from the link and sees their own code',
    async (_name, id, line) => {
      const { req, sid, admitted, page } = await world()(id);
      expect(admitted).toBe(true);
      expect(page.status).toBe(200);
      expect(page.text).toContain(line);
      expect(page.text).toContain(`1.5GA ${await codeOf(id)}`);
      expect(page.text).toContain('not going to this event any more');
      expect(page.text).not.toContain('sample-dee');
      for (const other of PAYERS.filter((p) => p !== id)) {
        // eslint-disable-next-line no-await-in-loop
        expect(page.text).not.toContain(await codeOf(other));
      }
      // The session opens nothing else.
      const calendar = await req.get('/host/calendar').set('Cookie', sid);
      expect(calendar.status).toBe(403);
      const home = await req.get('/host').set('Cookie', sid);
      expect(home.status).toBe(303);
      expect(home.headers.location).toBe('/host/attendee');
    },
  );

  it.each([
    ['only opened the page', OPENED],
    ['never opened it', NEVER],
    ['paid, and banned since', BANNED],
  ])('no longer going, %s: not let in', async (_name, id) => {
    const { admitted, page } = await world()(id);
    expect(admitted).toBe(false);
    expect(page.text).not.toMatch(PRIVATE);
  });

  it('the host, a co-host, a leader and a visitor: as before, and nothing about who paid', async () => {
    const as = world();
    expect((await as(DEE)).page.text).toContain('This is your own event');
    expect((await as(KIT)).page.text).toContain('Your co-host set this fee');
    expect((await as(LEADER)).page.text).toContain('not on the list');
    const { page } = await as();
    expect(page.text).toContain('Sign in with Meetup to see how to pay');
    expect(page.text).not.toMatch(PRIVATE);
  });

  it('15 days after the event: still their code, and no way to pay', async () => {
    const now = new Date(EVENT_START.getTime() + 15 * DAY);
    const { page } = await world({ now })(PAID);
    expect(page.text).toContain(`1.5GA ${await codeOf(PAID)}`);
    expect(page.text).not.toContain('sample-dee');
  });

  it('91 days after: the fee is deleted, so there is no page and no sign-in, cancelled or not', async () => {
    const now = new Date(EVENT_START.getTime() + 91 * DAY);
    await repo.purge(now);
    for (const cancelled of [false, true]) {
      const as = world({ cancelled, now });
      // eslint-disable-next-line no-await-in-loop
      const [mine, visitor] = [await as(PAID), await as()];
      expect(mine.admitted).toBe(false);
      expect(mine.page.status).toBe(404);
      expect(visitor.page.status).toBe(404);
    }
  });

  describe('cancelled on Meetup', () => {
    it('signed out: the event, that it was cancelled, a sign-in; nothing about a payment', async () => {
      const { page } = await world({ cancelled: true })();
      expect(page.status).toBe(200);
      expect(page.text).toContain('This event was cancelled');
      expect(page.text).toContain('Sign in with Meetup to see your code');
      expect(page.text).not.toMatch(PRIVATE);
      expect(page.text).not.toContain('$');
    });

    it('everyone who opened the page signs in to their code; others do not', async () => {
      const as = world({ cancelled: true });
      for (const id of [PAID, SAID, REFUNDED, MISSING, OPENED]) {
        // eslint-disable-next-line no-await-in-loop
        const { admitted, page } = await as(id);
        expect(admitted).toBe(true);
        expect(page.text).toContain('This event was cancelled');
        // eslint-disable-next-line no-await-in-loop
        expect(page.text).toContain(`1.5GA ${await codeOf(id)}`);
      }
      for (const id of [NEVER, BANNED, DEE, KIT]) {
        // eslint-disable-next-line no-await-in-loop
        const { admitted, page } = await as(id);
        expect(admitted).toBe(false);
        expect(page.text).not.toMatch(PRIVATE);
      }
      const leader = await as(LEADER);
      expect(leader.page.status).toBe(200);
      expect(leader.page.text).toContain('Did you already pay?');
      expect(leader.page.text).not.toContain('auth/meetup/start');
      expect(leader.page.text).not.toMatch(PRIVATE);
    });
  });

  it('the fee removed: nobody is let in; a cancelled event says who to ask, without a sign-in', async () => {
    await repo.removeFee(fee.id, DEE);
    const going = world();
    expect((await going(PAID)).admitted).toBe(false);
    expect((await going()).page.text).toContain('has no fee any more');
    const as = world({ cancelled: true });
    expect((await as(PAID)).admitted).toBe(false);
    const { page } = await as();
    expect(page.text).toContain('Did you already pay?');
    expect(page.text).toContain('Open the event on Meetup');
    expect(page.text).not.toContain('auth/meetup/start');
    expect(page.text).not.toMatch(PRIVATE);
  });

  it('the switch Off: no page and no sign-in for anyone', async () => {
    await flag('off');
    for (const cancelled of [false, true]) {
      const as = world({ cancelled });
      for (const id of [undefined, PAID, LEADER]) {
        // eslint-disable-next-line no-await-in-loop
        const { page } = await as(id);
        expect(page.status).toBe(404);
        expect(page.text).not.toContain('Sample noodle night');
      }
      // eslint-disable-next-line no-await-in-loop
      expect((await as(PAID)).admitted).toBe(false);
    }
  });
});
