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
  PostgresEventFeeRepository,
  ensureEventFeeSchema,
} from '../../src/lib/repositories/postgresEventFeeRepository.js';
import { registerFeeRoutes } from '../../src/web/host/feeRoutes.js';
import type { HostResolution } from '../../src/lib/hosts/eligibility.js';
import { registerPayPage } from '../../src/web/host/payRoutes.js';
import {
  askPaymentDetails,
  registerPaymentDetails,
} from '../../src/web/host/paymentDetails.js';
import {
  COHOST_ID,
  EVENT_ID,
  EVENT_START,
  HOST_ID,
  eventFacts,
  fakeRsvps,
} from '../web/host/feeFakes.js';
import {
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithMeetup,
} from '../web/host/hostHarness.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const ANN = '5001';
const STRANGER = '5999';
const HOUR = 60 * 60 * 1000;

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'My payment details, from the page to the pay page',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresEventFeeRepository;
    let slug: string;

    beforeAll(async () => {
      schema = await useIsolatedSchema('payment_details_routes');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 3,
      });
      await ensureEventFeeSchema(pool);
    });

    beforeEach(async () => {
      await pool.query(
        'TRUNCATE host_pay_handles, event_fee_payments, event_fee_events, event_fees RESTART IDENTITY CASCADE',
      );
      repo = new PostgresEventFeeRepository(pool);
      const fee = await repo.setFee(
        {
          meetupEventId: EVENT_ID,
          hostMemberId: HOST_ID,
          amountCents: 1500,
          covers: 'Hot pot and drinks',
          payByDays: 2,
          refundLine: 'until-pay-by',
          methods: ['venmo', 'zelle'],
          eventStart: EVENT_START,
        },
        HOST_ID,
        { venmo: { to: 'sample-dee' }, zelle: { to: 'dee@sample.example' } },
      );
      slug = fee.slug;
      await repo.saveHandles(COHOST_ID, { venmo: 'sample-kit' });
    });

    afterEach(closeServers);
    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    /** One browser, signed in with Meetup as this member. */
    async function browser(
      id: string,
      world: { hoursAfterStart: number; cancelled?: boolean },
    ) {
      const at = new Date(EVENT_START.getTime() + world.hoursAfterStart * HOUR);
      const hosts = id === HOST_ID || id === COHOST_ID;
      const features = {
        decide: async () => true,
        enabled: async () => true,
      };
      const rsvps = fakeRsvps({
        [EVENT_ID]: eventFacts({ cancelled: world.cancelled ?? false }),
      });
      const fees = async () => repo;
      const { req, cache } = await makeHostApp({
        resolve: async (): Promise<HostResolution> => {
          if (hosts) {
            return {
              kind: 'host',
              meetupMemberId: id,
              tier: 'regular',
              hostedCount: 3,
            };
          }
          return {
            kind: 'member',
            meetupMemberId: id,
            discordUserId: '123456789012345678',
            staffRoles: [],
          };
        },
        meetup: {
          buildAuthUrl: (state) =>
            `https://secure.meetup.com/oauth2/authorize?state=${state}`,
          exchangeCode: vi.fn().mockResolvedValue({
            accessToken: 'a',
            refreshToken: 'r',
            expiresAt: Date.now() + HOUR,
          }),
          fetchSelf: async () => ({ id, name: 'Sample Person' }),
        },
        pages: (router) => {
          askPaymentDetails(router, { fees, features });
          registerFeeRoutes(router, {
            fees,
            rsvps,
            names: async () => new Map(),
            features,
            audit: async () => undefined,
            origin: 'https://sample.example',
            now: () => at,
          });
          registerPaymentDetails(router, { fees, features });
        },
        publicPages: (router, tools) =>
          registerPayPage(router, tools, {
            fees,
            rsvps,
            features,
            hostCannotSettle: async () => false,
            now: () => at.getTime(),
          }),
      });
      const sid = await signInWithMeetup(req);
      const raw = [...cache.values.entries()].find(([key]) =>
        key.startsWith('host-session-'),
      )?.[1];
      const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
      return {
        get: (path: string) => req.get(`/host${path}`).set('Cookie', sid),
        post: (path: string, body: Record<string, string>) =>
          req
            .post(`/host${path}`)
            .set('Cookie', sid)
            .set('Origin', ORIGIN)
            .type('form')
            .send({ _csrf: csrfToken, ...body }),
      };
    }

    const shown = {
      venmo: '@sample-dee',
      was_venmo: 'sample-dee',
      paypal: '',
      was_paypal: '',
      zelle: 'dee@sample.example',
      was_zelle: 'dee@sample.example',
      cashapp: '',
      was_cashapp: '',
    };

    it.each([
      ['upcoming', -48],
      ['started', 1],
      ['past', 13 * 24],
    ])(
      'an event that is %s: a correction, then a deletion, reach who is going',
      async (_when, hoursAfterStart) => {
        const host = await browser(HOST_ID, { hoursAfterStart });
        const ann = await browser(ANN, { hoursAfterStart });
        expect((await ann.get(`/pay/${slug}`)).text).toContain('sample-dee');

        await host.post('/payment-details', {
          ...shown,
          venmo: '@sample-right',
        });
        const corrected = (await ann.get(`/pay/${slug}`)).text;
        expect(corrected).toContain('sample-right');
        expect(corrected).not.toContain('sample-dee');

        await host.post('/payment-details/delete', {});
        const { text } = await ann.get(`/pay/${slug}`);
        expect(text).not.toContain('sample-right');
        expect(text).not.toContain('dee@sample.example');
        expect(text).toContain('has not added a way to pay yet');
        // The co-host's own are untouched, and nobody saw them.
        expect(await repo.handlesOf(COHOST_ID)).toEqual({
          venmo: 'sample-kit',
        });
        expect(text).not.toContain('sample-kit');
      },
    );

    it('who sees them: not after 14 days, not when cancelled, not someone not going', async () => {
      const seen = async (
        id: string,
        world: Parameters<typeof browser>[1],
      ): Promise<boolean> =>
        (await (await browser(id, world)).get(`/pay/${slug}`)).text.includes(
          'sample-dee',
        );
      expect(await seen(ANN, { hoursAfterStart: 14 * 24 - 1 })).toBe(true);
      expect(await seen(ANN, { hoursAfterStart: 14 * 24 })).toBe(false);
      expect(await seen(ANN, { hoursAfterStart: -1, cancelled: true })).toBe(
        false,
      );
      expect(await seen(STRANGER, { hoursAfterStart: -1 })).toBe(false);
      expect(await seen(COHOST_ID, { hoursAfterStart: -1 })).toBe(false);
    });

    it('each host sees and deletes their own only', async () => {
      const kit = await browser(COHOST_ID, { hoursAfterStart: 1 });
      const { text } = await kit.get('/payment-details');
      expect(text).toContain('sample-kit');
      expect(text).not.toContain('sample-dee');
      await kit.post('/payment-details/delete', { host: HOST_ID });
      expect(await repo.handlesOf(COHOST_ID)).toEqual({});
      expect(await repo.handlesOf(HOST_ID)).toEqual({
        venmo: 'sample-dee',
        zelle: 'dee@sample.example',
      });
    });
  },
);
