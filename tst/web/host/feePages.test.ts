import express, { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import {
  FEE_VIEWS_PER_MINUTE,
  FeeRouteDeps,
  feesOnHome,
  registerFeeRoutes,
} from '../../../src/web/host/feeRoutes.js';
import { FixedWindowLimiter } from '../../../src/web/rateLimit.js';
import { clientFor, listen } from '../../setup/loopbackServer.js';
import { feeTemplates, tellBody } from '../../../src/web/host/feePages.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import {
  COHOST_ID,
  EVENT_ID,
  EVENT_START,
  HOST_ID,
  NOW,
  SAMPLE_HANDLES,
  SLUG,
  eventFacts,
  fakeFeeStore,
  fakeRsvps,
  sampleFee,
} from './feeFakes.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: HOST_ID,
  discordUserId: DISCORD_USER.id,
  staffRoles: [],
};

const GOOD = {
  event: EVENT_ID,
  amount: '15',
  covers: 'Hot pot and drinks',
  payBy: '2',
  refund: 'until-pay-by',
  venmo_on: 'on',
  venmo: '@sample-dee',
  was_venmo: '',
  paypal_on: 'on',
  paypal: 'paypal.me/sampledee',
  was_paypal: '',
};

const PATHS = {
  get: [`/fee?event=${EVENT_ID}`, `/fee/tell?event=${EVENT_ID}`],
  post: ['/fee', '/fee/remove', '/fee/handles/delete'],
};

const squash = (text: string) => text.replace(/\s+/g, ' ');

async function setup(
  options: {
    who?: HostResolution;
    enabled?: boolean;
    seed?: Parameters<typeof fakeFeeStore>[0];
    rsvps?: FeeRouteDeps['rsvps'];
    now?: Date;
    home?: boolean;
    viewLimiter?: FixedWindowLimiter;
    /** Who Home's event says hosts it. */
    homeHosts?: string[];
  } = {},
) {
  const fake = fakeFeeStore(options.seed);
  const enabled = vi.fn(async () => options.enabled ?? true);
  const audit = vi.fn().mockResolvedValue(true);
  const rsvps = options.rsvps ?? fakeRsvps();
  const deps: FeeRouteDeps = {
    fees: async () => fake.store,
    rsvps,
    names: async () => new Map(),
    features: { enabled, decide: enabled },
    audit,
    origin: 'https://sample.example',
    now: () => options.now ?? NOW,
    viewLimiter: options.viewLimiter,
  };
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? HOST),
    pages: (router) => {
      registerFeeRoutes(router, deps);
      if (options.home) {
        registerHostPages(router, {
          events: {
            fetchGroupEvents: async () => [
              {
                id: EVENT_ID,
                title: 'Sample noodle night',
                dateTime: '2026-12-11T18:00:00-08:00',
                eventUrl: `https://www.meetup.com/sample-group/events/${EVENT_ID}/`,
                type: 'social',
                counted: true,
                hosts: (options.homeHosts ?? [HOST_ID]).map((id) => ({
                  id,
                  name: 'Sample Dee',
                })),
              },
            ],
            now: () => NOW,
          },
          fees: (res, hosting) => feesOnHome(deps, res, hosting),
        });
      }
    },
  });
  const sid = await signInWithDiscord(req);
  const raw = [...cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
  const get = (path: string) => req.get(`/host${path}`).set('Cookie', sid);
  const post = (path: string, body: Record<string, string>, csrf = true) =>
    req
      .post(`/host${path}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send(csrf ? { _csrf: csrfToken, ...body } : body);
  return { ...fake, req, get, post, enabled, audit, rsvps, deps };
}

describe('who reaches the fee pages', () => {
  it('404 without the flag, for all five routes, and nothing is read', async () => {
    const { get, post, rsvps, store } = await setup({ enabled: false });
    for (const path of PATHS.get) {
      // eslint-disable-next-line no-await-in-loop
      expect((await get(path)).status).toBe(404);
    }
    for (const path of PATHS.post) {
      // eslint-disable-next-line no-await-in-loop
      expect((await post(path, GOOD)).status).toBe(404);
    }
    expect(rsvps).not.toHaveBeenCalled();
    expect(store.setFee).not.toHaveBeenCalled();
    expect(store.deleteHandles).not.toHaveBeenCalled();
  });

  it('the flag is asked about this person, as leadership only when they are', async () => {
    const { get, enabled } = await setup();
    await get(`/fee?event=${EVENT_ID}`);
    expect(enabled).toHaveBeenCalledWith('event-fees', {
      meetupMemberId: HOST_ID,
      leadership: false,
    });
  });

  it('a host who does not host the event gets 404, GET and POST, and nothing is saved', async () => {
    const { get, post, store, audit } = await setup({
      rsvps: fakeRsvps({
        [EVENT_ID]: eventFacts({
          hosts: [{ meetupMemberId: COHOST_ID, name: 'Sample Kit' }],
        }),
      }),
      seed: { fees: [sampleFee({ hostMemberId: COHOST_ID })] },
    });
    expect((await get(`/fee?event=${EVENT_ID}`)).status).toBe(404);
    expect((await get(`/fee/tell?event=${EVENT_ID}`)).status).toBe(404);
    expect((await post('/fee', GOOD)).status).toBe(404);
    expect((await post('/fee/remove', { event: EVENT_ID })).status).toBe(404);
    expect(store.setFee).not.toHaveBeenCalled();
    expect(store.saveHandles).not.toHaveBeenCalled();
    expect(store.removeFee).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it.each(['', 'abc', '1 OR 1=1', '../x', '9'.repeat(21)])(
    'an event id of %j is a 404 without a read',
    async (event) => {
      const { get, post, rsvps } = await setup();
      expect(
        (await get(`/fee?event=${encodeURIComponent(event)}`)).status,
      ).toBe(404);
      expect((await post('/fee', { ...GOOD, event })).status).toBe(404);
      expect(rsvps).not.toHaveBeenCalled();
    },
  );

  it('a member gets 403 everywhere', async () => {
    const { get, post, store, rsvps } = await setup({ who: MEMBER });
    for (const path of PATHS.get) {
      // eslint-disable-next-line no-await-in-loop
      expect((await get(path)).status).toBe(403);
    }
    for (const path of PATHS.post) {
      // eslint-disable-next-line no-await-in-loop
      expect((await post(path, GOOD)).status).toBe(403);
    }
    expect(rsvps).not.toHaveBeenCalled();
    expect(store.setFee).not.toHaveBeenCalled();
  });

  it('an attendee gets 403 everywhere', async () => {
    const fake = fakeFeeStore();
    const deps: FeeRouteDeps = {
      fees: async () => fake.store,
      rsvps: fakeRsvps(),
      names: async () => new Map(),
      features: { enabled: async () => true, decide: async () => true },
      audit: vi.fn(),
      origin: 'https://sample.example',
    };
    const { req, cache } = await makeHostApp({
      resolve: vi
        .fn()
        .mockResolvedValue({ kind: 'refused', reason: 'not-linked' }),
      attendees: async () => true,
      pages: (router) => registerFeeRoutes(router, deps),
    });
    const start = await req.get(
      `/host/auth/meetup/start?next=${encodeURIComponent(`/host/pay/${SLUG}`)}`,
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
    const sid = setCookie(done, 'host_sid') ?? '';
    expect(sid).not.toBe('');
    const raw = [...cache.values.entries()].find(([key]) =>
      key.startsWith('host-session-'),
    )?.[1];
    const { csrfToken, role } = JSON.parse(raw ?? '{}') as {
      csrfToken: string;
      role: string;
    };
    expect(role).toBe('attendee');
    for (const path of PATHS.get) {
      // eslint-disable-next-line no-await-in-loop
      expect((await req.get(`/host${path}`).set('Cookie', sid)).status).toBe(
        403,
      );
    }
    for (const path of PATHS.post) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req
        .post(`/host${path}`)
        .set('Cookie', sid)
        .set('Origin', ORIGIN)
        .type('form')
        .send({ _csrf: csrfToken, ...GOOD });
      expect(res.status).toBe(403);
    }
    expect(fake.store.setFee).not.toHaveBeenCalled();
    expect(fake.store.deleteHandles).not.toHaveBeenCalled();
  });

  it("an event Meetup does not have, another group's, cancelled or a draft: 404 everywhere, not 503", async () => {
    const { get, post, store, audit } = await setup({
      rsvps: vi.fn().mockRejectedValue(new EventNotFoundError()),
      seed: { fees: [sampleFee()] },
    });
    for (const path of PATHS.get) {
      // eslint-disable-next-line no-await-in-loop
      expect((await get(path)).status).toBe(404);
    }
    expect((await post('/fee', GOOD)).status).toBe(404);
    expect((await post('/fee/remove', { event: EVENT_ID })).status).toBe(404);
    expect(store.feeForEvent).not.toHaveBeenCalled();
    expect(store.setFee).not.toHaveBeenCalled();
    expect(store.removeFee).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('a host may open 30 fee pages a minute; the 31st is 429 and reads nothing', async () => {
    const { get, post, rsvps } = await setup();
    const statuses: number[] = [];
    for (let i = 0; i < FEE_VIEWS_PER_MINUTE; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await get(
        i % 2 ? `/fee?event=${EVENT_ID}` : `/fee?event=${400000000 + i}`,
      );
      statuses.push(res.status);
    }
    expect(new Set(statuses)).toEqual(new Set([200, 404]));
    const reads = (rsvps as ReturnType<typeof vi.fn>).mock.calls.length;
    for (const path of PATHS.get) {
      // eslint-disable-next-line no-await-in-loop
      const res = await get(path);
      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBe('60');
    }
    expect((rsvps as ReturnType<typeof vi.fn>).mock.calls.length).toBe(reads);
    // Saving is the action limiter's, not this one's.
    expect((await post('/fee', GOOD)).status).toBe(303);
  });

  it('the limit is per host, and is not spent by people the pages are hidden from', async () => {
    const limiter = new FixedWindowLimiter(1, 60_000);
    const hidden = await setup({ enabled: false, viewLimiter: limiter });
    expect((await hidden.get(`/fee?event=${EVENT_ID}`)).status).toBe(404);
    expect(limiter.size).toBe(0);
    const seen = await setup({ viewLimiter: limiter });
    expect((await seen.get(`/fee?event=${EVENT_ID}`)).status).toBe(200);
    expect((await seen.get(`/fee?event=${EVENT_ID}`)).status).toBe(429);
    // Someone else is not held up by them.
    expect(limiter.take('4999')).toBe(true);
  });

  it('Meetup unreachable: 503, nothing saved, and no "0 going"', async () => {
    const { get, post, store } = await setup({
      rsvps: vi.fn().mockRejectedValue(new Error('meetup down')),
    });
    const page = await get(`/fee?event=${EVENT_ID}`);
    expect(page.status).toBe(503);
    expect(page.text).not.toContain('0 going');
    expect((await post('/fee', GOOD)).status).toBe(503);
    expect((await post('/fee/remove', { event: EVENT_ID })).status).toBe(503);
    expect(store.setFee).not.toHaveBeenCalled();
    expect(store.saveHandles).not.toHaveBeenCalled();
    expect(store.removeFee).not.toHaveBeenCalled();
  });

  it('the store unreachable: 503 and nothing half-saved', async () => {
    const { get, post, deps, audit } = await setup();
    deps.fees = async () => {
      throw new Error('postgres down');
    };
    expect((await get(`/fee?event=${EVENT_ID}`)).status).toBe(503);
    expect((await post('/fee', GOOD)).status).toBe(503);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('the role check on the fee routes themselves', () => {
  // The router's member and attendee gates answer 403 before these routes
  // run (the tests above). This mounts the routes with no gate in front,
  // so the 403 here can only be the routes' own.
  async function bare(role: string) {
    const fake = fakeFeeStore({ fees: [sampleFee()] });
    const rsvps = fakeRsvps();
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use((_req, res, next) => {
      res.locals = {
        nonce: 'n',
        sid: 's',
        session: {
          userId: HOST_ID,
          username: 'Sample Dee',
          role,
          tier: 'regular',
          staffRoles: [],
          csrfToken: 't',
        },
      };
      next();
    });
    const router = express.Router();
    registerFeeRoutes(router, {
      fees: async () => fake.store,
      rsvps,
      names: async () => new Map(),
      features: { enabled: async () => true, decide: async () => true },
      audit: vi.fn().mockResolvedValue(true),
      origin: 'https://sample.example',
      now: () => NOW,
    });
    app.use('/host', router);
    return { req: clientFor(await listen(app)), fake, rsvps };
  }

  it.each(['member', 'attendee', 'staff', ''])(
    'a %j session is refused on all five, and nothing is read or written',
    async (role) => {
      const { req, fake, rsvps } = await bare(role);
      for (const path of PATHS.get) {
        // eslint-disable-next-line no-await-in-loop
        const res = await req.get(`/host${path}`);
        expect(res.status).toBe(403);
        expect(res.text).toContain('Fees are set by the hosts of an event.');
      }
      for (const path of PATHS.post) {
        // eslint-disable-next-line no-await-in-loop
        const res = await req.post(`/host${path}`).type('form').send(GOOD);
        expect(res.status).toBe(403);
      }
      expect(rsvps).not.toHaveBeenCalled();
      expect(fake.store.setFee).not.toHaveBeenCalled();
      expect(fake.store.removeFee).not.toHaveBeenCalled();
      expect(fake.store.deleteHandles).not.toHaveBeenCalled();
      expect(fake.store.handlesOf).not.toHaveBeenCalled();
    },
  );

  it('the control: a host session on the same bare mount is let in', async () => {
    const { req } = await bare('host');
    expect((await req.get(`/host/fee?event=${EVENT_ID}`)).status).toBe(200);
  });
});

describe('an event cancelled on Meetup', () => {
  const cancelled = (
    hosts = [{ meetupMemberId: HOST_ID, name: 'Sample Dee' }],
  ) => fakeRsvps({ [EVENT_ID]: { ...eventFacts({ hosts }), cancelled: true } });

  it('with a fee: the page still opens, says so, and offers only to remove it', async () => {
    const { get } = await setup({
      rsvps: cancelled(),
      seed: { fees: [sampleFee()], handles: { [HOST_ID]: SAMPLE_HANDLES } },
    });
    const res = await get(`/fee?event=${EVENT_ID}`);
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('This event was cancelled on Meetup.');
    expect(text).toContain('action="/host/fee/remove"');
    expect(text).toContain('Remove this fee');
    // Told before the button: removing closes the pay page to payers.
    const warning =
      'Sort out refunds before you remove the fee. Once it is removed, ' +
      'people who are signed out can no longer open the pay page to find their code.';
    expect(text).toContain(warning);
    expect(text.indexOf(warning)).toBeLessThan(
      text.indexOf('action="/host/fee/remove"'),
    );
    // No form to set or change it.
    expect(text).not.toContain('action="/host/fee"');
    expect(text).not.toContain('name="amount"');
    expect(text).not.toContain('/host/fee/tell');
  });

  it('removing it works, is logged, and the page then says it is removed', async () => {
    const { get, post, fees, audit, trail } = await setup({
      rsvps: cancelled(),
      seed: { fees: [sampleFee()] },
    });
    const res = await post('/fee/remove', { event: EVENT_ID });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/host/fee?event=${EVENT_ID}&removed=1`);
    expect(fees.get('1')?.state).toBe('removed');
    expect(trail.map((row) => row.action)).toEqual(['remove']);
    expect(audit).toHaveBeenCalledTimes(1);
    const after = await get(`/fee?event=${EVENT_ID}&removed=1`);
    expect(after.status).toBe(200);
    const text = squash(after.text);
    expect(text).toContain('Fee removed.');
    expect(text).toContain('This event was cancelled on Meetup.');
    expect(text).not.toContain('Sort out refunds');
    expect(text).not.toContain('action="/host/fee/remove"');
    expect(text).not.toContain('action="/host/fee"');
  });

  it('setting or changing a fee is refused, with a fee and after removing it', async () => {
    for (const state of ['active', 'removed'] as const) {
      // eslint-disable-next-line no-await-in-loop
      const { post, store, fees, audit } = await setup({
        rsvps: cancelled(),
        seed: { fees: [sampleFee({ state })] },
      });
      // eslint-disable-next-line no-await-in-loop
      const res = await post('/fee', { ...GOOD, amount: '99' });
      expect(res.status).toBe(409);
      expect(res.text).toContain('This event was cancelled on Meetup.');
      expect(res.text).toContain('Nothing was saved.');
      expect(store.setFee).not.toHaveBeenCalled();
      expect(fees.get('1')).toMatchObject({ amountCents: 1500, state });
      expect(audit).not.toHaveBeenCalled();
    }
  });

  it('the text to paste is not offered: back to the fee page', async () => {
    const { get } = await setup({
      rsvps: cancelled(),
      seed: { fees: [sampleFee()], handles: { [HOST_ID]: SAMPLE_HANDLES } },
    });
    const res = await get(`/fee/tell?event=${EVENT_ID}`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/host/fee?event=${EVENT_ID}`);
    expect(res.text).not.toMatch(/sample-?dee/);
  });

  it('with no fee row: 404 everywhere, as for any cancelled event, and nothing is made', async () => {
    const { get, post, store } = await setup({ rsvps: cancelled() });
    expect((await get(`/fee?event=${EVENT_ID}`)).status).toBe(404);
    expect((await get(`/fee/tell?event=${EVENT_ID}`)).status).toBe(404);
    expect((await post('/fee', GOOD)).status).toBe(404);
    expect((await post('/fee/remove', { event: EVENT_ID })).status).toBe(404);
    expect(store.setFee).not.toHaveBeenCalled();
  });

  it('someone who does not host it: 404, fee or not', async () => {
    const { get, post, store } = await setup({
      rsvps: cancelled([{ meetupMemberId: COHOST_ID, name: 'Sample Kit' }]),
      seed: { fees: [sampleFee({ hostMemberId: COHOST_ID })] },
    });
    expect((await get(`/fee?event=${EVENT_ID}`)).status).toBe(404);
    expect((await post('/fee/remove', { event: EVENT_ID })).status).toBe(404);
    expect(store.removeFee).not.toHaveBeenCalled();
  });

  it("a co-host sees that it was cancelled, and cannot remove the owner's fee", async () => {
    const { get, post, store } = await setup({
      rsvps: cancelled([
        { meetupMemberId: COHOST_ID, name: 'Sample Kit' },
        { meetupMemberId: HOST_ID, name: 'Sample Dee' },
      ]),
      seed: {
        fees: [sampleFee({ hostMemberId: COHOST_ID })],
        handles: { [COHOST_ID]: SAMPLE_HANDLES },
      },
    });
    const res = await get(`/fee?event=${EVENT_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('This event was cancelled on Meetup.');
    expect(res.text).not.toContain('action="/host/fee/remove"');
    expect(res.text).not.toMatch(/sample-?dee/);
    expect((await post('/fee/remove', { event: EVENT_ID })).status).toBe(403);
    expect(store.removeFee).not.toHaveBeenCalled();
  });
});

describe('the fee page limit, through the routes', () => {
  // Two hosts on one mount and one limiter: the routes must key it by who
  // is asking, or one host's pages would count against the other's.
  it('is counted per host: one host at the limit does not hold up another', async () => {
    const fake = fakeFeeStore();
    const rsvps = fakeRsvps({
      [EVENT_ID]: eventFacts({
        hosts: [
          { meetupMemberId: HOST_ID, name: 'Sample Dee' },
          { meetupMemberId: COHOST_ID, name: 'Sample Kit' },
        ],
      }),
    });
    const app = express();
    app.use((req, res, next) => {
      res.locals = {
        nonce: 'n',
        sid: 's',
        session: {
          userId: String(req.headers['x-test-user']),
          username: 'Sample',
          role: 'host',
          tier: 'regular',
          staffRoles: [],
          csrfToken: 't',
        },
      };
      next();
    });
    const router = express.Router();
    registerFeeRoutes(router, {
      fees: async () => fake.store,
      rsvps,
      names: async () => new Map(),
      features: { enabled: async () => true, decide: async () => true },
      audit: vi.fn().mockResolvedValue(true),
      origin: 'https://sample.example',
      now: () => NOW,
      viewLimiter: new FixedWindowLimiter(2, 60_000),
    });
    app.use('/host', router);
    const req = clientFor(await listen(app));
    const as = (user: string, path: string) =>
      req.get(`/host${path}`).set('X-Test-User', user);
    expect((await as(HOST_ID, `/fee?event=${EVENT_ID}`)).status).toBe(200);
    expect((await as(HOST_ID, `/fee/tell?event=${EVENT_ID}`)).status).toBe(303);
    // Dee has had her two, across both pages.
    expect((await as(HOST_ID, `/fee?event=${EVENT_ID}`)).status).toBe(429);
    expect((await as(HOST_ID, `/fee/tell?event=${EVENT_ID}`)).status).toBe(429);
    // Kit has not.
    expect((await as(COHOST_ID, `/fee?event=${EVENT_ID}`)).status).toBe(200);
    expect((await as(COHOST_ID, `/fee/tell?event=${EVENT_ID}`)).status).toBe(
      303,
    );
    expect((await as(COHOST_ID, `/fee?event=${EVENT_ID}`)).status).toBe(429);
  });
});

describe('an event the host moved on Meetup', () => {
  it('the stored start follows the live one, for the purge', async () => {
    const moved = new Date('2026-12-19T02:00:00Z');
    const { get, store, fees } = await setup({
      seed: { fees: [sampleFee()] },
      rsvps: fakeRsvps({ [EVENT_ID]: eventFacts({ startsAt: moved }) }),
    });
    expect((await get(`/fee?event=${EVENT_ID}`)).status).toBe(200);
    expect(store.refreshEventStart).toHaveBeenCalledWith('1', moved);
    expect(fees.get('1')?.eventStart).toEqual(moved);
  });

  it('not touched when it has not moved, and a failed refresh does not fail the page', async () => {
    const same = await setup({ seed: { fees: [sampleFee()] } });
    await same.get(`/fee?event=${EVENT_ID}`);
    expect(same.store.refreshEventStart).not.toHaveBeenCalled();
    const failing = await setup({
      seed: { fees: [sampleFee()] },
      rsvps: fakeRsvps({
        [EVENT_ID]: eventFacts({ startsAt: new Date('2026-12-19T02:00:00Z') }),
      }),
    });
    failing.store.refreshEventStart.mockRejectedValue(new Error('down'));
    expect((await failing.get(`/fee?event=${EVENT_ID}`)).status).toBe(200);
  });
});

describe('the set-fee page', () => {
  it('shows the event, an empty form with the defaults, and the rules', async () => {
    const { get } = await setup();
    const res = await get(`/fee?event=${EVENT_ID}`);
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('Fee for <bdi>Sample noodle night</bdi>');
    // Three members besides the host; the waitlist is not going.
    expect(text).toContain('Fri, Dec 11 · 3 going');
    expect(text).toContain(
      '<option value="2" selected>Wed, Dec 9 (2 days before)</option>',
    );
    expect(text).toContain(
      '<option value="0">Fri, Dec 11 (the day of the event)</option>',
    );
    expect(text).toContain('Refund until the pay-by date');
    expect(text).toContain('The group never holds it');
    expect(text).toContain('shared costs');
    expect(text).toContain('only signed-in members who RSVP');
    expect(text).toContain('action="/host/fee"');
    // No fee yet: nothing to remove or tell.
    expect(text).not.toContain('/host/fee/remove');
    expect(text).not.toContain('/host/fee/tell');
  });

  it('a pay-by date that is over is not offered, and the latest one is picked instead', async () => {
    // Thursday, Dec 10, the day before the event: "2 days before" is over.
    const now = new Date('2026-12-10T20:00:00Z');
    const { get } = await setup({ now });
    const text = squash((await get(`/fee?event=${EVENT_ID}`)).text);
    expect(text).toContain(
      '<option value="0" selected>Fri, Dec 11 (the day of the event)</option>',
    );
    // Today still counts.
    expect(text).toContain('<option value="1">Thu, Dec 10 (1 day before)');
    expect(text).not.toMatch(/<option value="[237]"/);
    // The same for a fee whose own date has passed.
    const saved = await setup({ now, seed: { fees: [sampleFee()] } });
    expect(squash((await saved.get(`/fee?event=${EVENT_ID}`)).text)).toContain(
      '<option value="0" selected>',
    );
  });

  it('a pay-by date that ended while the form was open is not saved', async () => {
    const { post, store } = await setup({
      now: new Date('2026-12-10T20:00:00Z'),
    });
    const res = await post('/fee', { ...GOOD, amount: '18' });
    expect(res.status).toBe(422);
    expect(squash(res.text)).toContain(
      'That pay-by date is over. Pick another one.',
    );
    expect(res.text).toContain('value="18"');
    expect(store.setFee).not.toHaveBeenCalled();
    expect((await post('/fee', { ...GOOD, payBy: '1' })).status).toBe(303);
  });

  it('pre-fills saved handles, ticked', async () => {
    const { get } = await setup({
      seed: { handles: { [HOST_ID]: SAMPLE_HANDLES } },
    });
    const text = squash((await get(`/fee?event=${EVENT_ID}`)).text);
    expect(text).toContain('name="venmo" value="@sample-dee"');
    expect(text).toContain('name="paypal" value="paypal.me/sampledee"');
    expect(text).toContain('name="zelle" value="dee@sample.example"');
    expect(text).toContain('name="cashapp" value=""');
    expect(text).toMatch(/name="venmo_on"[^>]* checked/);
    expect(text).not.toMatch(/name="cashapp_on"[^>]* checked/);
    expect(text).toContain('Delete my saved payment details');
  });

  it('pre-fills the fee that is set, with only its own methods ticked', async () => {
    const { get } = await setup({
      seed: {
        fees: [
          sampleFee({
            amountCents: 2050,
            methods: ['paypal'],
            payByDays: 7,
            refundLine: 'none',
          }),
        ],
        handles: { [HOST_ID]: SAMPLE_HANDLES },
      },
    });
    const text = squash((await get(`/fee?event=${EVENT_ID}`)).text);
    expect(text).toContain('name="amount" value="20.50"');
    expect(text).toMatch(/name="paypal_on"[^>]* checked/);
    expect(text).not.toMatch(/name="venmo_on"[^>]* checked/);
    expect(text).toContain('<option value="7" selected>');
    expect(text).toContain('<option value="none" selected>');
    expect(text).toContain(`/host/fee/tell?event=${EVENT_ID}`);
    expect(text).toContain('action="/host/fee/remove"');
  });

  it('the preview shows the saved values without any script, and a sample code only', async () => {
    const { get } = await setup({
      seed: { fees: [sampleFee()], handles: { [HOST_ID]: SAMPLE_HANDLES } },
    });
    const text = squash((await get(`/fee?event=${EVENT_ID}`)).text);
    expect(text).toContain('<span class="n" data-preview-amount>$15</span>');
    expect(text).toContain('to <bdi>Sample Dee</bdi>');
    expect(text).toContain('1.5GA K7Q2');
    expect(text).toMatch(/data-preview-method="venmo">Venmo/);
    expect(text).toMatch(/data-preview-method="cashapp" hidden>Cash App/);
  });

  it('a title from Meetup is text, never markup', async () => {
    const { get } = await setup({
      rsvps: fakeRsvps({
        [EVENT_ID]: eventFacts({
          title: '<script>alert(1)</script>\u202Enoodles',
        }),
      }),
    });
    const res = await get(`/fee?event=${EVENT_ID}`);
    expect(res.text).not.toContain('<script>alert');
    expect(res.text).toContain('<bdi>&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('an event that has started cannot get or change a fee', async () => {
    const { get, post, store } = await setup({
      now: new Date(EVENT_START.getTime() + 1000),
    });
    const page = await get(`/fee?event=${EVENT_ID}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('This event has already started');
    expect(page.text).not.toContain('action="/host/fee"');
    const res = await post('/fee', GOOD);
    expect(res.status).toBe(409);
    expect(store.setFee).not.toHaveBeenCalled();
  });
});

describe('saving a fee', () => {
  it('stores the fee and the handles, writes an audit line without the handle, and goes to the text to paste', async () => {
    const { post, store, audit, fees, handles, trail } = await setup();
    const res = await post('/fee', GOOD);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      `/host/fee/tell?event=${EVENT_ID}&saved=1`,
    );
    expect(res.headers['clear-site-data']).toBe('"prefetchCache"');
    expect(store.setFee).toHaveBeenCalledWith(
      {
        meetupEventId: EVENT_ID,
        hostMemberId: HOST_ID,
        amountCents: 1500,
        covers: 'Hot pot and drinks',
        payByDays: 2,
        refundLine: 'until-pay-by',
        methods: ['venmo', 'paypal'],
        eventStart: EVENT_START,
      },
      HOST_ID,
      // With the fee, in the store's one transaction: only the ticked ones.
      { venmo: { to: 'sample-dee' }, paypal: { to: 'sampledee' } },
    );
    expect(store.saveHandles).not.toHaveBeenCalled();
    expect([...fees.values()]).toHaveLength(1);
    expect(handles.get(HOST_ID)).toEqual({
      venmo: 'sample-dee',
      paypal: 'sampledee',
    });
    expect(trail.map((row) => row.action)).toEqual(['set']);
    expect(audit).toHaveBeenCalledTimes(1);
    const entry = JSON.stringify(audit.mock.calls[0][0]);
    expect(entry).toContain('$15');
    expect(entry).toContain('Sample noodle night');
    expect(entry).toContain(HOST_ID);
    expect(entry).not.toMatch(/sample-?dee/i);
    expect(entry).not.toContain('paypal.me');
  });

  it('a save that fails saves nothing, says so, and writes no activity line', async () => {
    const { post, store, audit, fees, handles } = await setup({
      seed: { handles: { [HOST_ID]: { zelle: 'dee@sample.example' } } },
    });
    store.setFee.mockRejectedValueOnce(new Error('postgres down'));
    const res = await post('/fee', GOOD);
    expect(res.status).toBe(503);
    expect(res.text).toContain('Nothing was changed.');
    expect(fees.size).toBe(0);
    expect(handles.get(HOST_ID)).toEqual({ zelle: 'dee@sample.example' });
    expect(audit).not.toHaveBeenCalled();
  });

  it('saving one fee leaves the handles of other methods as they were', async () => {
    // Zelle is what another of this host's fees shows. This form does not
    // tick it, clears its field and types nonsense into Cash App.
    const { post, store, handles } = await setup({
      seed: {
        handles: {
          [HOST_ID]: { zelle: 'dee@sample.example', paypal: 'oldname' },
        },
      },
    });
    const res = await post('/fee', {
      ...GOOD,
      was_paypal: 'oldname',
      zelle: '',
      cashapp: 'not a cashtag!',
    });
    expect(res.status).toBe(303);
    expect(store.setFee.mock.calls[0][2]).toEqual({
      venmo: { to: 'sample-dee' },
      paypal: { from: 'oldname', to: 'sampledee' },
    });
    expect(handles.get(HOST_ID)).toEqual({
      zelle: 'dee@sample.example',
      venmo: 'sample-dee',
      paypal: 'sampledee',
    });
  });

  it('a change is recorded as a change', async () => {
    const { post, audit, trail } = await setup({
      seed: { fees: [sampleFee()] },
    });
    expect((await post('/fee', { ...GOOD, amount: '20' })).status).toBe(303);
    expect(trail.map((row) => row.action)).toEqual(['change']);
    expect(audit.mock.calls[0][0]).toMatchObject({
      title: 'Event fee changed',
    });
  });

  it('a bad form re-renders with the message beside its field and keeps what was typed', async () => {
    const { post, store, audit } = await setup();
    const res = await post('/fee', {
      ...GOOD,
      amount: '500',
      covers: 'Karaoke room <b>',
      venmo: 'a b',
      zelle: 'kept@sample.example',
    });
    expect(res.status).toBe(422);
    const text = squash(res.text);
    expect(text).toContain('Enter an amount from $1 to $200');
    expect(text).toContain('That does not look like a Venmo name');
    expect(text).toContain('name="amount" value="500"');
    expect(text).toContain('name="covers" value="Karaoke room &lt;b&gt;"');
    expect(text).toContain('name="venmo" value="a b"');
    expect(text).toContain('name="zelle" value="kept@sample.example"');
    expect(text).toMatch(/name="paypal_on"[^>]* checked/);
    expect(text).toMatch(/name="amount"[^>]*aria-invalid="true"/);
    expect(store.setFee).not.toHaveBeenCalled();
    expect(store.saveHandles).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('no way to pay ticked: says so', async () => {
    const { post } = await setup();
    const { venmo_on: _v, paypal_on: _p, ...none } = GOOD;
    const res = await post('/fee', none);
    expect(res.status).toBe(422);
    expect(res.text).toContain('Tick at least one way people can pay you.');
  });

  it("a co-host cannot change the owner's fee", async () => {
    const { get, post, store, audit } = await setup({
      seed: {
        fees: [sampleFee({ hostMemberId: COHOST_ID })],
        handles: { [COHOST_ID]: SAMPLE_HANDLES },
      },
    });
    const page = await get(`/fee?event=${EVENT_ID}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain(
      'Only the host who set this fee can change it.',
    );
    expect(page.text).not.toContain('action="/host/fee"');
    // Nor see where the owner is paid.
    expect(page.text).not.toMatch(/sample-?dee/);
    const res = await post('/fee', GOOD);
    expect(res.status).toBe(403);
    expect(res.text).toContain('Only the host who set this fee can change it.');
    expect((await post('/fee/remove', { event: EVENT_ID })).status).toBe(403);
    const tell = await get(`/fee/tell?event=${EVENT_ID}`);
    expect(tell.status).toBe(403);
    expect(tell.text).not.toMatch(/sample-?dee/);
    // The owner's handles are never loaded for a co-host, on any route:
    // nor the co-host's own, which have no place on these pages.
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(store.setFee).not.toHaveBeenCalled();
    expect(store.saveHandles).not.toHaveBeenCalled();
    expect(store.removeFee).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses without the CSRF token', async () => {
    const { post, store } = await setup();
    expect((await post('/fee', GOOD, false)).status).toBe(403);
    expect((await post('/fee/remove', { event: EVENT_ID }, false)).status).toBe(
      403,
    );
    expect((await post('/fee/handles/delete', {}, false)).status).toBe(403);
    expect(store.setFee).not.toHaveBeenCalled();
  });
});

describe('removing a fee and deleting handles', () => {
  it('the owner removes the fee: recorded, audited, and said', async () => {
    const { post, get, fees, audit, trail } = await setup({
      seed: { fees: [sampleFee()], handles: { [HOST_ID]: SAMPLE_HANDLES } },
    });
    const res = await post('/fee/remove', { event: EVENT_ID });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/host/fee?event=${EVENT_ID}&removed=1`);
    expect(fees.get('1')?.state).toBe('removed');
    expect(trail.map((row) => row.action)).toEqual(['remove']);
    expect(audit.mock.calls[0][0]).toMatchObject({
      title: 'Event fee removed',
    });
    const page = await get(`/fee?event=${EVENT_ID}&removed=1`);
    expect(page.text).toContain('Fee removed.');
    // The form is offered again, as for an event with no fee.
    expect(page.text).toContain('action="/host/fee"');
    expect(page.text).not.toContain('/host/fee/remove');
  });

  it('nothing to remove: 404', async () => {
    const { post, audit } = await setup();
    expect((await post('/fee/remove', { event: EVENT_ID })).status).toBe(404);
    expect(audit).not.toHaveBeenCalled();
  });

  it('deleting handles removes them and records handles_delete', async () => {
    const { post, handles, trail, store } = await setup({
      seed: {
        handles: { [HOST_ID]: SAMPLE_HANDLES, [COHOST_ID]: SAMPLE_HANDLES },
      },
    });
    const res = await post('/fee/handles/delete', { event: EVENT_ID });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      `/host/fee?event=${EVENT_ID}&handles=deleted`,
    );
    expect(store.deleteHandles).toHaveBeenCalledWith(HOST_ID);
    expect(handles.has(HOST_ID)).toBe(false);
    // Only their own.
    expect(handles.has(COHOST_ID)).toBe(true);
    expect(trail).toEqual([
      {
        feeId: null,
        action: 'handles_delete',
        actor: HOST_ID,
        meetupMemberId: null,
      },
    ]);
  });

  it('deleting handles without an event goes Home', async () => {
    const { post } = await setup({
      seed: { handles: { [HOST_ID]: SAMPLE_HANDLES } },
    });
    const res = await post('/fee/handles/delete', { event: 'nonsense' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/host');
  });
});

describe('feeTemplates', () => {
  const texts = feeTemplates({
    fee: sampleFee(),
    handles: { ...SAMPLE_HANDLES, cashapp: 'samplecash' },
    payUrl: `https://sample.example/pay/${SLUG}`,
    payBy: 'Wed, Dec 9',
    title: 'Sample noodle night',
  });

  it('link only: the address and the amount, and no handle', () => {
    expect(texts.linkOnly).toBe(
      '💵 This event has a $15 fee (hot pot and drinks), paid directly to the host by Wed, Dec 9.\n\n' +
        'See where and how to pay:\n' +
        `https://sample.example/pay/${SLUG}`,
    );
    expect(texts.linkOnly).not.toMatch(
      /sample-?dee|samplecash|sample\.example\/(?!pay)/,
    );
  });

  it('everything: each ticked handle and the address, and no handle that is not ticked', () => {
    expect(texts.everything).toBe(
      '💵 This event has a $15 fee (hot pot and drinks), paid directly to the host by Wed, Dec 9.\n\n' +
        'Venmo: @sample-dee\n' +
        'PayPal: paypal.me/sampledee\n' +
        'Zelle: dee@sample.example\n' +
        'In the note, put only your code. Get your code here:\n' +
        `https://sample.example/pay/${SLUG}`,
    );
    // The note is the code and nothing else (N29): no event name, no name.
    expect(texts.everything).not.toContain('Sample noodle night');
    expect(texts.everything).not.toMatch(/Meetup name|write:/);
    expect(texts.everything).not.toContain('samplecash');
  });

  it('the page says of "everything" that the code still comes from the link, and no longer that there is none', () => {
    const page = tellBody({
      event: {
        id: EVENT_ID,
        title: 'Sample noodle night',
        eventUrl: 'https://www.meetup.com/sample-group/events/1/',
      },
      texts,
      hasHandles: true,
      saved: false,
    }).toString();
    expect(page.replace(/\s+/g, ' ')).toContain(
      'Your handle becomes public on Meetup. People still open the link to get their code for the note.',
    );
    expect(page).not.toContain('no personal code');
  });

  it('the reminder: the address, and no name', () => {
    expect(texts.reminder).toBe(
      `Reminder: Sample noodle night has a $15 fee, due Wed, Dec 9. Pay here: https://sample.example/pay/${SLUG}`,
    );
    expect(texts.reminder).not.toMatch(/Dee|sample-dee/);
  });

  it('once the pay page shows no way to pay, the reminder does not send people there', () => {
    const late = feeTemplates({
      fee: sampleFee(),
      handles: {},
      payUrl: `https://sample.example/pay/${SLUG}`,
      payBy: 'Wed, Dec 9',
      title: 'Sample noodle night',
      payPageClosed: true,
    });
    expect(late.reminder).toBe(
      'Reminder: Sample noodle night has a $15 fee, due Wed, Dec 9. Message me on Meetup to pay it.',
    );
  });

  it('keeps a first word that is all capitals', () => {
    expect(
      feeTemplates({
        fee: sampleFee({ covers: 'BBQ supplies' }),
        handles: {},
        payUrl: 'https://sample.example/pay/k3x9mm',
        payBy: 'Wed, Dec 9',
        title: 'T',
      }).linkOnly,
    ).toContain('(BBQ supplies)');
  });
});

describe('the text to paste', () => {
  it('marks Link only as Recommended and warns that the other makes the handle public', async () => {
    const { get } = await setup({
      seed: { fees: [sampleFee()], handles: { [HOST_ID]: SAMPLE_HANDLES } },
    });
    const res = await get(`/fee/tell?event=${EVENT_ID}&saved=1`);
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('Fee saved.');
    expect(text).toMatch(
      /Link only <span class="badge ok">Recommended<\/span>/,
    );
    expect(text).toContain('Your handle becomes public on Meetup');
    expect(text).toContain(`https://sample.example/pay/${SLUG}`);
    expect(text).toContain('paid directly to the host by Wed, Dec 9.');
    expect(text).toContain('Venmo: @sample-dee');
    expect(text).toContain(
      `href="https://www.meetup.com/sample-group/events/${EVENT_ID}/"`,
    );
    // Copy buttons stay hidden until the script finds a clipboard.
    expect(text).toMatch(
      /<button type="button" data-copy-from="fee-tpl-link" hidden>Copy<\/button>/,
    );
  });

  it('no fee: back to the set-fee page', async () => {
    const { get } = await setup();
    const res = await get(`/fee/tell?event=${EVENT_ID}`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/host/fee?event=${EVENT_ID}`);
  });

  it('handles deleted since: says so instead of an empty list', async () => {
    const { get } = await setup({ seed: { fees: [sampleFee()] } });
    const res = await get(`/fee/tell?event=${EVENT_ID}`);
    expect(res.text).toContain('You have no saved payment details');
  });
});

describe('the fee line on Home', () => {
  it('an event with no fee offers to add one; with one, shows it', async () => {
    const none = await setup({ home: true });
    const home = squash((await none.get('')).text);
    expect(home).toContain('No fee');
    expect(home).toContain(`href="/host/fee?event=${EVENT_ID}">Add a fee</a>`);

    const some = await setup({ home: true, seed: { fees: [sampleFee()] } });
    const withFee = squash((await some.get('')).text);
    expect(withFee).toContain('<strong>$15 fee</strong>');
    expect(withFee).toContain(
      `href="/host/fee/tell?event=${EVENT_ID}">Text to paste</a>`,
    );
    expect(withFee).toContain(`href="/host/fee?event=${EVENT_ID}">Change</a>`);
    expect(withFee).toContain(
      `href="/host/fee/paid?event=${EVENT_ID}">Paid list</a>`,
    );
  });

  it("a co-host's fee is shown without links to change it", async () => {
    const { get } = await setup({
      home: true,
      seed: { fees: [sampleFee({ hostMemberId: COHOST_ID })] },
    });
    const home = squash((await get('')).text);
    expect(home).toContain('<strong>$15 fee</strong>');
    expect(home).not.toContain('/host/fee/tell');
    expect(home).not.toContain('/host/fee/paid');
  });

  it('a fee a co-host removed: no offer to add one, since the slot is still theirs', async () => {
    const { get } = await setup({
      home: true,
      homeHosts: [HOST_ID, COHOST_ID],
      seed: {
        fees: [sampleFee({ hostMemberId: COHOST_ID, state: 'removed' })],
      },
    });
    const home = (await get('')).text;
    expect(home).not.toContain('Add a fee');
    expect(home).not.toContain('/host/fee');
    expect(home).not.toContain('$15');
  });

  it('their own removed fee: offered again', async () => {
    const { get } = await setup({
      home: true,
      seed: { fees: [sampleFee({ state: 'removed' })] },
    });
    const home = squash((await get('')).text);
    expect(home).toContain(`href="/host/fee?event=${EVENT_ID}">Add a fee</a>`);
    expect(home).not.toContain('$15');
  });

  it('only for an event the event itself lists them as hosting', () => {
    const session = { userId: HOST_ID, role: 'host', staffRoles: [] };
    const res = {
      locals: { session, sid: 's', nonce: 'n' },
    } as unknown as Response;
    const event = (hosts: string[]) =>
      ({
        id: EVENT_ID,
        title: 'Sample noodle night',
        hosts: hosts.map((id) => ({ id, name: 'Sample' })),
      }) as unknown as HostEvent;
    const lineFor = async (hosts: string[], seed = [sampleFee()]) => {
      const fake = fakeFeeStore({ fees: seed });
      const found = await feesOnHome(
        {
          fees: async () => fake.store,
          rsvps: fakeRsvps(),
          features: { enabled: async () => true, decide: async () => true },
        },
        res,
        [event(hosts)],
      );
      return String(found?.line(event(hosts)) ?? 'undefined');
    };
    return Promise.all([
      lineFor([HOST_ID]),
      lineFor([COHOST_ID]),
      lineFor([]),
      lineFor([COHOST_ID], []),
    ]).then(([mine, theirs, nobody, theirsNoFee]) => {
      expect(mine).toContain('$15 fee');
      expect(theirs).toBe('');
      expect(nobody).toBe('');
      expect(theirsNoFee).toBe('');
    });
  });

  it('nothing without the flag, and nothing when the store cannot answer', async () => {
    const off = await setup({ home: true, enabled: false });
    expect((await off.get('')).text).not.toContain('/host/fee');
    const down = await setup({ home: true });
    down.deps.fees = async () => {
      throw new Error('postgres down');
    };
    const res = await down.get('');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('/host/fee');
  });
});
