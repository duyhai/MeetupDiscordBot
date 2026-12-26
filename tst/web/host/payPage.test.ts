import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { payLink } from '../../../src/lib/fees/payLinks.js';
import { isSlug } from '../../../src/lib/fees/payCode.js';
import {
  EventNotFoundError,
  EventRsvpFacts,
} from '../../../src/lib/fees/rsvpRead.js';
import type { FeePayment } from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import {
  PayRouteDeps,
  registerPayActions,
  registerPayPage,
} from '../../../src/web/host/payRoutes.js';
import { hostLocals } from '../../../src/web/host/hostRouter.js';
import { FixedWindowLimiter } from '../../../src/web/rateLimit.js';
import {
  LoopbackClient,
  LoopbackResponse,
  clientFor,
  listen,
} from '../../setup/loopbackServer.js';
import {
  EVENT_ID,
  EVENT_START,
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
  MEETUP_SELF,
  ORIGIN,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
} from './hostHarness.js';

afterEach(closeServers);

const PAY = `/host/pay/${SLUG}`;
/** The fee's host. The harness signs everyone in as MEETUP_SELF (4242). */
const DEE = '7001';
const ME = MEETUP_SELF.id;
const NOT_LINKED: HostResolution = { kind: 'refused', reason: 'not-linked' };
const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: ME,
  discordUserId: DISCORD_USER.id,
  staffRoles: [],
};

const HANDLE = /sample-?dee|dee@sample|samplecash/i;
const CODE = /1\.5GA|K7Q2|B9HS|M7WG|P4XD/;

type Standing = 'going' | 'guest' | 'unknown-guests' | 'waitlist' | 'none';

const facts = (me: Standing): EventRsvpFacts =>
  eventFacts({
    hosts: [{ meetupMemberId: DEE, name: 'Sample Dee' }],
    rsvps: [
      { meetupMemberId: DEE, name: 'Sample Dee', status: 'going', guests: 0 },
      {
        meetupMemberId: '5001',
        name: 'Sample Ann',
        status: 'going',
        guests: 0,
      },
      ...(me === 'none'
        ? []
        : [
            {
              meetupMemberId: ME,
              name: 'Sample Nia',
              status:
                me === 'waitlist' ? ('waitlist' as const) : ('going' as const),
              guests: me === 'guest' ? 1 : me === 'unknown-guests' ? null : 0,
            },
          ]),
    ],
  });

const paid = (over: Partial<FeePayment> = {}): FeePayment => ({
  feeId: '1',
  meetupMemberId: ME,
  code: 'B9HS',
  state: 'paid',
  method: 'venmo',
  people: 2,
  amountCents: 3000,
  openedAt: new Date('2026-12-02T20:00:00Z'),
  saidAt: new Date('2026-12-03T20:00:00Z'),
  settledAt: new Date('2026-12-06T20:00:00Z'),
  refundedAt: null,
  version: 0,
  ...over,
});

async function setup(
  options: {
    /** Who the dashboard says the signed-in person is. */
    who?: HostResolution;
    me?: Standing;
    seed?: Parameters<typeof fakeFeeStore>[0];
    rsvps?: PayRouteDeps['rsvps'];
    enabledFor?: string[];
    /** The flag itself, when a list of ids is not enough. */
    decide?: PayRouteDeps['features']['decide'];
    limiter?: FixedWindowLimiter;
    attendees?: (memberId: string, payPath: string) => Promise<boolean>;
    now?: () => number;
    /** The pay page's own clock ("14 days after the event"). */
    payNow?: () => number;
    pages?: (router: express.Router) => void;
    /** Behind the gate, ahead of the pay routes. */
    before?: (router: express.Router) => void;
  } = {},
) {
  const fake = fakeFeeStore(
    options.seed ?? {
      fees: [sampleFee({ hostMemberId: DEE })],
      handles: { [DEE]: { ...SAMPLE_HANDLES, cashapp: 'samplecash' } },
    },
  );
  const on = options.enabledFor ?? [DEE];
  const enabled = vi.fn(
    options.decide ??
      (async (_key: string, who: { meetupMemberId: string }) =>
        on.includes(who.meetupMemberId)),
  );
  const rsvps =
    options.rsvps ?? fakeRsvps({ [EVENT_ID]: facts(options.me ?? 'going') });
  const deps: PayRouteDeps = {
    fees: async () => fake.store,
    rsvps,
    features: { decide: enabled },
    hostCannotSettle: async () => false,
    limiter: options.limiter,
    now: options.payNow ?? (() => NOW.getTime()),
  };
  const resolve = vi.fn().mockResolvedValue(options.who ?? NOT_LINKED);
  const app = await makeHostApp({
    resolve,
    attendees: options.attendees ?? (async () => true),
    publicPages: (router, tools) => registerPayPage(router, tools, deps),
    pages: (router) => {
      options.before?.(router);
      registerPayActions(router, deps);
      options.pages?.(router);
    },
    ...(options.now ? { now: options.now } : {}),
  });
  return { ...fake, ...app, deps, rsvps, enabled, resolve };
}

/** A Meetup sign-in from the pay link, as the page's button starts it. */
async function signIn(req: LoopbackClient, from = PAY) {
  const start = await req.get(
    `/host/auth/meetup/start?next=${encodeURIComponent(from)}`,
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
  return { done, sid: setCookie(done, 'host_sid') ?? '' };
}

async function signedIn(options: Parameters<typeof setup>[0] = {}) {
  const app = await setup(options);
  const { done, sid } = await signIn(app.req);
  const raw = [...app.cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken, role } = JSON.parse(raw ?? '{}') as {
    csrfToken: string;
    role: string;
  };
  const get = (path = PAY) => app.req.get(path).set('Cookie', sid);
  const post = (
    path: string,
    body: Record<string, string>,
    csrf: boolean | string = true,
  ) =>
    app.req
      .post(`/host/pay/${path}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send(
        csrf === false
          ? body
          : { _csrf: csrf === true ? csrfToken : csrf, ...body },
      );
  return { ...app, done, sid, role, csrfToken, get, post };
}

/** One space for any run of whitespace, and none before a tag's close. */
const squash = (text: string) => text.replace(/\s+/g, ' ').replace(/ >/g, '>');

describe('after the host pressed "Not received"', () => {
  it('the person is told, sees how to pay, and can say it again', async () => {
    const { get, post, payments } = await signedIn({
      seed: {
        fees: [sampleFee({ hostMemberId: DEE })],
        handles: { [DEE]: SAMPLE_HANDLES },
        payments: [
          paid({
            state: 'unpaid',
            method: null,
            people: 1,
            amountCents: null,
            saidAt: null,
            settledAt: null,
            notReceivedAt: new Date('2026-12-01T19:00:00Z'),
          }),
        ],
      },
    });
    const text = squash((await get()).text);
    expect(text).toContain('did not get your payment yet');
    expect(text).toContain('Check that it was sent.');
    expect(text).toContain('sample-dee');
    const said = { slug: SLUG, method: 'venmo', amount: '1500' };
    expect((await post('said', said)).status).toBe(303);
    expect(payments[0].state).toBe('says_paid');
    const after = squash((await get()).text);
    expect(after).toContain('You said you paid with Venmo');
    expect(after).not.toContain('did not get your payment');
  });
});

describe('the pay page, signed out', () => {
  it('shows the amount and a way to sign in, and nothing to pay with', async () => {
    const { req, store } = await setup();
    const res = await req.get(PAY);
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('<span class="n">$15</span>');
    expect(text).toContain('per person · paid to the host');
    expect(text).toContain('Covers: Hot pot and drinks.');
    expect(text).toContain('Sign in with Meetup to see how to pay');
    expect(text).toContain(
      'href="/host/auth/meetup/start?next=%2Fhost%2Fpay%2Fk3x9mm"',
    );
    expect(text).toContain(
      'We never post or change anything on your Meetup account',
    );
    expect(text).toContain('<h1><bdi>Sample noodle night</bdi></h1>');
    expect(text).toContain('Hosted by <bdi>Sample Dee</bdi>');
    expect(res.text).not.toMatch(HANDLE);
    expect(res.text).not.toMatch(CODE);
    expect(res.text).not.toMatch(/venmo|paypal|zelle|cash app/i);
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  it('never sends the address anywhere: no-store, noindex, no-referrer', async () => {
    const { req } = await setup();
    const res = await req.get(PAY);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toContain('noindex');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    // The link to Meetup carries no referrer either.
    expect(squash(res.text)).toMatch(
      /<a href="https:\/\/www\.meetup\.com\/[^"]+" rel="noopener noreferrer">/,
    );
  });

  it.each([
    ['an unknown slug', `/host/pay/zzzzzz`],
    ['a slug of the wrong shape', '/host/pay/NOPE'],
    ['a slug with a look-alike letter', '/host/pay/k3x9ml'],
  ])('%s: 404, with the three headers', async (_name, path) => {
    const { req, rsvps } = await setup();
    const res = await req.get(path);
    expect(res.status).toBe(404);
    expect(res.text).toContain('No pay page here');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toContain('noindex');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(rsvps).not.toHaveBeenCalled();
  });

  it('fees hidden for the host: the address does not exist', async () => {
    const { req, rsvps } = await setup({ enabledFor: [] });
    const res = await req.get(PAY);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('Sample noodle night');
    expect(rsvps).not.toHaveBeenCalled();
  });

  it('a removed fee says so, with nothing to pay with', async () => {
    const { req } = await setup({
      seed: {
        fees: [sampleFee({ hostMemberId: DEE, state: 'removed' })],
        handles: { [DEE]: SAMPLE_HANDLES },
      },
    });
    const res = await req.get(PAY);
    expect(res.status).toBe(200);
    expect(res.text).toContain('This event has no fee any more');
    expect(res.text).not.toMatch(HANDLE);
    expect(res.text).not.toContain('Sign in with Meetup');
  });

  it('Meetup down: 503, never "no fee" and never a sign-in that would fail', async () => {
    const { req } = await setup({
      rsvps: vi.fn().mockRejectedValue(new Error('meetup down')),
    });
    const res = await req.get(PAY);
    expect(res.status).toBe(503);
    expect(res.text).toContain('We can&#39;t check your RSVP right now');
    expect(res.text).not.toMatch(HANDLE);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('the fee store down: 503', async () => {
    const { req, deps } = await setup();
    deps.fees = async () => {
      throw new Error('postgres down');
    };
    const res = await req.get(PAY);
    expect(res.status).toBe(503);
    expect(res.text).not.toMatch(HANDLE);
  });

  it('a flag that cannot be read is "try again", never "No pay page here"', async () => {
    const { req, rsvps } = await setup({
      decide: async () => {
        throw new Error('postgres down');
      },
    });
    const res = await req.get(PAY);
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('No pay page here');
    expect(res.text).toContain('try again in a few minutes');
    // Nothing about the fee while nobody can say who may see it.
    expect(res.text).not.toContain('$15');
    expect(res.text).not.toContain('Sample noodle night');
    expect(res.text).not.toContain('Sign in with Meetup');
    expect(rsvps).not.toHaveBeenCalled();
  });

  it('an event Meetup no longer has: no pay page, for anyone', async () => {
    const { req } = await setup({
      rsvps: vi.fn().mockRejectedValue(new EventNotFoundError()),
    });
    const res = await req.get(PAY);
    expect(res.status).toBe(404);
    expect(res.text).toContain('No pay page here');
    expect(res.text).not.toContain('$15');
  });

  it('"said" and "unsay" are never slugs, and the page leaves those addresses to the gate', async () => {
    expect(isSlug('said')).toBe(false);
    expect(isSlug('unsay')).toBe(false);
    const reached = vi.fn();
    const { req, enabled } = await setup({
      who: HOST,
      pages: (router) => {
        router.get('/pay/said', (_req, res) => {
          reached();
          res.type('text').send('a gated page');
        });
      },
    });
    for (const name of ['said', 'unsay']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req.get(`/host/pay/${name}`);
      // The gate's answer for a visitor with no session, not this page's 404.
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/host/login');
    }
    expect(enabled).not.toHaveBeenCalled();
    // A gated GET added there later is reached, not shadowed.
    const { sid } = await signIn(req);
    const gated = await req.get('/host/pay/said').set('Cookie', sid);
    expect(gated.text).toBe('a gated page');
    expect(reached).toHaveBeenCalledTimes(1);
  });

  it('?again=1 says they were signed out; only on the signed-out page', async () => {
    const { req } = await setup();
    const res = await req.get(`${PAY}?again=1`);
    expect(res.status).toBe(200);
    expect(squash(res.text)).toContain(
      'You were signed out, and nothing was changed. Sign in again to carry on.',
    );
    expect((await req.get(PAY)).text).not.toContain('You were signed out');
    expect((await req.get(`${PAY}?again=yes`)).text).not.toContain(
      'You were signed out',
    );
  });

  it('views are counted per IP when signed out and per member when signed in', async () => {
    // One a minute, to see the keys: everyone here shares one address.
    const limiter = new FixedWindowLimiter(1, 60_000);
    const { req, get } = await signedIn({ limiter });
    expect((await req.get(PAY)).status).toBe(200);
    expect((await req.get(PAY)).status).toBe(429);
    // Signed in, on the same address: their own count.
    expect((await get()).status).toBe(200);
    expect((await get()).status).toBe(429);
    expect(limiter.take(`member:${ME}`)).toBe(false);
    expect(limiter.take('member:5001')).toBe(true);
  });

  it('the 61st view from one IP inside a minute is 429', async () => {
    const { req, rsvps } = await setup();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await req.get(PAY)).status);
    }
    expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
    const limited = await req.get(PAY);
    expect(limited.headers['retry-after']).toBe('60');
    expect(limited.headers['cache-control']).toBe('no-store');
    expect(limited.text).not.toContain('Sample noodle night');
    // The refused views read nothing.
    expect((rsvps as ReturnType<typeof vi.fn>).mock.calls.length).toBe(60);
  });

  it('a made-up cookie is a signed-out view', async () => {
    const { req } = await setup();
    const res = await req.get(PAY).set('Cookie', 'host_sid=forged.value');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Sign in with Meetup to see how to pay');
    expect(res.text).not.toMatch(HANDLE);
  });
});

describe('signing in from the pay page', () => {
  it('an attendee is sent straight back to the pay page, which now shows how to pay', async () => {
    const { done, role, get } = await signedIn();
    expect(role).toBe('attendee');
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(PAY);
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain('@sample-dee');
  });

  it('a member is sent straight back to the pay page too', async () => {
    const { done, role, get } = await signedIn({ who: MEMBER });
    expect(role).toBe('member');
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(PAY);
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain('@sample-dee');
    expect(res.text).toContain('Host dashboard');
  });

  it('and so is a host', async () => {
    const { done, role } = await signedIn({ who: HOST });
    expect(role).toBe('host');
    expect(done.headers.location).toBe(PAY);
  });
});

describe('the pay page, signed in and going', () => {
  it('three steps, one way to pay shown, the others one plain link away', async () => {
    const { get, store } = await signedIn();
    const res = await get();
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('<i>1</i><b>Pick how you pay</b>');
    expect(text).toContain(
      '<i>2</i><b>Send it, with your code in the note</b>',
    );
    expect(text).toContain('<i>3</i><b>Tell <bdi>Sample</bdi> you sent it</b>');
    expect(text).toContain(
      '<a class="method on" aria-current="true" href="/host/pay/k3x9mm?app=venmo">Venmo</a>',
    );
    expect(text).toContain(
      '<a class="method" href="/host/pay/k3x9mm?app=paypal">PayPal</a>',
    );
    expect(text).toContain(
      '<a class="method" href="/host/pay/k3x9mm?app=zelle">Zelle</a>',
    );
    // Saved on the host's profile, but not ticked for this fee.
    expect(text).not.toMatch(/cash ?app|samplecash/i);
    expect(text).toContain(
      '<span class="v" id="pay-handle">@sample-dee</span>',
    );
    expect(text).toContain('<span class="v" id="pay-code">1.5GA K7Q2</span>');
    expect(text).toContain('<span class="v" id="pay-amount">$15</span>');
    expect(text).toContain('to <bdi>Sample Dee</bdi> · by Wed, Dec 9');
    // Only the picked way to pay is on the page.
    expect(text).not.toContain('paypal.me/sampledee');
    expect(text).not.toContain('dee@sample.example');
    expect(store.openPayment).toHaveBeenCalledWith('1', ME, 1);
  });

  it("the Venmo button is payLink's address, opened without a referrer", async () => {
    const { get } = await signedIn();
    const link = payLink('venmo', 'sample-dee', 1500, '1.5GA K7Q2') ?? '';
    expect(link).toContain('https://venmo.com/');
    const text = squash((await get()).text);
    expect(text).toContain(
      `<a class="button big" href="${link.replace(/&/g, '&amp;')}" rel="noopener noreferrer">Open Venmo with this filled in</a>`,
    );
  });

  it('the note warning', async () => {
    const { get } = await signedIn();
    const text = squash((await get()).text);
    expect(text).toContain('put nothing else in the note');
    expect(text).toContain('Venmo notes can be public.');
  });

  it('?app=paypal shows PayPal, with its link and no note in it', async () => {
    const { get } = await signedIn();
    const text = squash((await get(`${PAY}?app=paypal`)).text);
    expect(text).toContain(
      '<span class="v" id="pay-handle">paypal.me/sampledee</span>',
    );
    expect(text).toContain('href="https://paypal.me/sampledee/15.00USD"');
    expect(text).toContain('Open PayPal with the amount filled in');
    expect(text).toContain('paste your code into the note yourself');
    expect(text).not.toContain('@sample-dee');
    expect(text).toMatch(/name="method" value="paypal"/);
  });

  it('?app=zelle shows no link: "No link exists for Zelle"', async () => {
    const { get } = await signedIn();
    const text = squash((await get(`${PAY}?app=zelle`)).text);
    expect(text).toContain(
      '<span class="v" id="pay-handle">dee@sample.example</span>',
    );
    expect(text).toContain('No link exists for Zelle');
    expect(text).not.toContain('class="button big"');
    expect(text).toContain('data-copy-from="pay-handle"');
  });

  it('Cash App is copy only', async () => {
    const { get } = await signedIn({
      seed: {
        fees: [sampleFee({ hostMemberId: DEE, methods: ['cashapp'] })],
        handles: { [DEE]: { cashapp: 'samplecash' } },
      },
    });
    const text = squash((await get()).text);
    expect(text).toContain(
      '<span class="v" id="pay-handle">$samplecash</span>',
    );
    expect(text).toContain('data-copy-from="pay-handle"');
    expect(text).not.toContain('class="button big"');
    expect(text).not.toMatch(/href="https:\/\/(?!www\.meetup\.com)/);
  });

  it.each(['cashapp', 'bitcoin', '<script>', '../x'])(
    '?app=%s falls back to the first way to pay',
    async (app) => {
      const { get } = await signedIn();
      const res = await get(`${PAY}?app=${encodeURIComponent(app)}`);
      expect(res.status).toBe(200);
      expect(res.text).toContain('@sample-dee');
      expect(res.text).not.toContain('<script>x');
    },
  );

  it('one guest: the amount for two, and it says so', async () => {
    const { get, store } = await signedIn({ me: 'guest' });
    const text = squash((await get()).text);
    expect(text).toContain('<span class="n">$30</span>');
    expect(text).toContain('you + 1 guest');
    expect(text).toContain('amount=30.00');
    expect(store.openPayment).toHaveBeenCalledWith('1', ME, 2);
  });

  it('guest count unknown: the amount for one, and a line about guests', async () => {
    const { get } = await signedIn({ me: 'unknown-guests' });
    const text = squash((await get()).text);
    expect(text).toContain('<span class="n">$15</span>');
    expect(text).toContain('Bringing guests? The fee is per person');
  });

  it('the refund line and the money note are on the page', async () => {
    const { get } = await signedIn();
    const text = squash((await get()).text);
    expect(text).toContain('If you cancel or the event is cancelled');
    expect(text).toContain('refunds you if you cancel before Wed, Dec 9');
    expect(text).toContain('The group does not hold or handle this money');
    expect(text).toContain(
      'Only members going to this event can see this page',
    );
    expect(text).toContain('Signed in as <bdi>Ann</bdi>');
  });

  it('a signed-in page keeps a referrer policy its own forms work with, and is still no-store', async () => {
    const { get } = await signedIn();
    const res = await get();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toContain('noindex');
    // Sends nothing to another site; no-referrer would make the browser
    // post "Origin: null", which the POST guard refuses.
    expect(res.headers['referrer-policy']).toBe('same-origin');
    const out: string[] =
      squash(res.text).match(/<a [^>]*href="https:[^>]*>/g) ?? [];
    expect(out.length).toBeGreaterThan(1);
    expect(out.filter((a) => !a.includes('rel="noopener noreferrer"'))).toEqual(
      [],
    );
  });

  it('handles the host has deleted: nothing to pay with, and who paid before can still say so', async () => {
    const { get, post, payments } = await signedIn({
      seed: { fees: [sampleFee({ hostMemberId: DEE })] },
    });
    const res = await get();
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('has not added a way to pay yet');
    expect(text).toContain('Already paid? Tell');
    for (const name of ['Venmo', 'PayPal', 'Zelle']) {
      expect(text).toContain(`I&#39;ve paid with ${name}`);
    }
    expect(text).not.toContain('I&#39;ve paid with Cash App');
    expect(text).not.toMatch(HANDLE);
    const said = await post('said', {
      slug: SLUG,
      method: 'zelle',
      amount: '1500',
    });
    expect(said.status).toBe(303);
    expect(payments[0]).toMatchObject({ state: 'says_paid', method: 'zelle' });
    const after = squash((await get()).text);
    expect(after).toContain('You said you paid with Zelle');
    expect(after).toContain('Undo');
  });

  it('one of them deleted: it can still be said, and is not offered to pay with', async () => {
    const { get, post, payments } = await signedIn({
      seed: {
        fees: [sampleFee({ hostMemberId: DEE })],
        handles: { [DEE]: { zelle: 'dee@sample.example' } },
      },
    });
    const text = squash((await get()).text);
    expect(text).toContain('I&#39;ve paid with Zelle');
    expect(text).toContain('I&#39;ve paid with Venmo');
    expect(text).not.toContain('?app=venmo');
    // Never a way this fee does not take.
    const other = await post('said', { slug: SLUG, method: 'cashapp' });
    expect(other.status).toBe(422);
    const said = await post('said', { slug: SLUG, method: 'venmo' });
    expect(said.status).toBe(303);
    expect(payments[0]).toMatchObject({ state: 'says_paid', method: 'venmo' });
  });

  it('a title and names from Meetup are text, never markup', async () => {
    const hostile = facts('going');
    hostile.title = '<img src=x onerror=alert(1)>';
    hostile.hosts = [
      { meetupMemberId: DEE, name: '"><script>alert(2)</script>' },
    ];
    const { get } = await signedIn({
      rsvps: fakeRsvps({ [EVENT_ID]: hostile }),
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<img src=x');
    expect(res.text).not.toContain('<script>alert(2)');
  });
});

describe('the pay page, signed in but not going', () => {
  it('waitlist: says not to pay yet, with no handle and no code', async () => {
    const { get, store } = await signedIn({ me: 'waitlist' });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain('You&#39;re on the waitlist. Don&#39;t pay yet');
    expect(res.text).toContain('Signed in as');
    expect(res.text).not.toMatch(HANDLE);
    expect(res.text).not.toMatch(CODE);
    expect(res.text).not.toMatch(/venmo|paypal|zelle/i);
    expect(store.openPayment).not.toHaveBeenCalled();
    expect(store.handlesOf).not.toHaveBeenCalled();
  });

  it('not going: "RSVP on Meetup first", with no handle and no code', async () => {
    const { get, store } = await signedIn({ me: 'none' });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain('RSVP on Meetup first');
    expect(res.text).not.toMatch(HANDLE);
    expect(res.text).not.toMatch(CODE);
    expect(res.text).not.toMatch(/venmo|paypal|zelle/i);
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  it('opened while going, then changed to no: nothing of it is left on the page', async () => {
    let now = facts('going');
    const { get } = await signedIn({
      rsvps: vi.fn(async () => await fakeRsvps({ [EVENT_ID]: now })(EVENT_ID)),
    });
    expect((await get()).text).toContain('1.5GA K7Q2');
    now = facts('none');
    const res = await get();
    expect(res.text).toContain('RSVP on Meetup first');
    expect(res.text).not.toMatch(HANDLE);
    expect(res.text).not.toMatch(CODE);
  });

  it('unavailable: 503 and "We can\'t check your RSVP right now", no handle', async () => {
    const rsvps = vi.fn(fakeRsvps({ [EVENT_ID]: facts('going') }));
    const { get } = await signedIn({ rsvps });
    expect((await get()).status).toBe(200);
    rsvps.mockRejectedValue(new Error('meetup down'));
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.text).toContain('We can&#39;t check your RSVP right now');
    expect(res.text).not.toMatch(HANDLE);
    expect(res.text).not.toMatch(CODE);
    expect(res.text).not.toContain('not on the list');
  });
});

describe('paid, and no longer going', () => {
  const left = (
    over: Partial<FeePayment> = {},
    more: Parameters<typeof setup>[0] & {
      fee?: Parameters<typeof sampleFee>[0];
    } = {},
  ) =>
    signedIn({
      me: 'none',
      seed: {
        fees: [sampleFee({ hostMemberId: DEE, ...more.fee })],
        handles: { [DEE]: { ...SAMPLE_HANDLES, cashapp: 'samplecash' } },
        payments: [paid({ people: 1, amountCents: 1500, ...over })],
      },
      ...more,
    });
  const nothingToPayWith = (text: string) => {
    expect(text).not.toMatch(HANDLE);
    expect(text).not.toContain('venmo.com');
    expect(text).not.toContain('action="/host/pay/said"');
    expect(text).not.toContain('action="/host/pay/unsay"');
  };

  it('ticked off: what they paid, their code, the refund rule and who to ask', async () => {
    const { get, store } = await left();
    const res = await get();
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('<span class="n">$15</span>');
    expect(text).toContain('to <bdi>Sample Dee</bdi>');
    expect(text).toContain('1.5GA B9HS');
    expect(text).toMatch(
      /<bdi>Sample Dee<\/bdi> marked you as paid on Dec 6\./,
    );
    expect(text).toContain('You&#39;re not going to this event any more');
    expect(text).toContain('There is nothing more to pay.');
    expect(text).toContain('Want your money back?');
    expect(text).toMatch(
      /<bdi>Sample<\/bdi> refunds you if you cancel before Wed, Dec 9\. Refunds come from <bdi>Sample<\/bdi>, the same way you paid\./,
    );
    expect(text).toMatch(
      /Message <bdi>Sample<\/bdi> on Meetup and give your code\./,
    );
    expect(text).toMatch(
      /Coming after all\? <a [^>]+>RSVP on Meetup<\/a>, then come back to this link\./,
    );
    nothingToPayWith(text);
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  it('said they paid: says so', async () => {
    const text = squash(
      (await (await left({ state: 'says_paid', settledAt: null })).get()).text,
    );
    expect(text).toContain('You said you paid with Venmo on Dec 3.');
    expect(text).toContain('Want your money back?');
    nothingToPayWith(text);
  });

  it('refunded: says when, and does not ask whether they want their money back', async () => {
    const { get } = await left({
      state: 'refunded',
      refundedAt: new Date('2026-12-08T20:00:00Z'),
    });
    const text = squash((await get()).text);
    expect(text).toMatch(
      /<bdi>Sample Dee<\/bdi> marked your payment as refunded on Dec 8\./,
    );
    expect(text).toContain('1.5GA B9HS');
    expect(text).not.toContain('Want your money back?');
    expect(text).not.toContain('refunds you if');
    expect(text).toMatch(
      /Did the refund not arrive\? Message <bdi>Sample<\/bdi> on Meetup and give your code\./,
    );
    nothingToPayWith(text);
  });

  it('said they paid and the host did not get it: says that, not "refund"', async () => {
    const { get } = await left({
      state: 'unpaid',
      method: null,
      // An old amount can stay on an unpaid row.
      amountCents: 1500,
      saidAt: null,
      settledAt: null,
      notReceivedAt: new Date('2026-12-05T20:00:00Z'),
    });
    const text = squash((await get()).text);
    expect(text).toMatch(/<bdi>Sample Dee<\/bdi> did not get your payment\./);
    expect(text).toMatch(
      /If you did send it, message <bdi>Sample<\/bdi> on Meetup and give your code\./,
    );
    expect(text).not.toContain('$15');
    expect(text).not.toContain('Want your money back?');
    nothingToPayWith(text);
  });

  it('a host who gives no refunds: the rule, and who to ask', async () => {
    const { get } = await left({}, { fee: { refundLine: 'none' } });
    const text = squash((await get()).text);
    expect(text).toContain('does not give refunds if you cancel');
    expect(text).toMatch(
      /Questions\? Message <bdi>Sample<\/bdi> on Meetup and give your code\./,
    );
  });

  it("only opened the page: today's page, with no code", async () => {
    const { get } = await left({
      state: 'unpaid',
      method: null,
      amountCents: null,
      saidAt: null,
      settledAt: null,
    });
    const text = squash((await get()).text);
    expect(text).toContain('You&#39;re not on the list for this event');
    expect(text).not.toMatch(CODE);
  });

  it('now on the waitlist: their payment, and not told to RSVP', async () => {
    const paidWaiting = squash(
      (await (await left({}, { me: 'waitlist' })).get()).text,
    );
    expect(paidWaiting).toContain('You&#39;re on the waitlist now');
    expect(paidWaiting).toContain('There is nothing more to pay.');
    expect(paidWaiting).toContain('1.5GA B9HS');
    expect(paidWaiting).not.toContain('Coming after all?');
    for (const over of [
      { state: 'refunded' },
      { state: 'unpaid', notReceivedAt: new Date('2026-12-05T20:00:00Z') },
    ] as Array<Partial<FeePayment>>) {
      // eslint-disable-next-line no-await-in-loop
      const { get } = await left(over, { me: 'waitlist' });
      // eslint-disable-next-line no-await-in-loop
      const text = squash((await get()).text);
      expect(text).toContain(
        'Don&#39;t pay again yet. If a spot opens for you, this page will show where and how to pay.',
      );
      expect(text).not.toContain('There is nothing more to pay.');
      nothingToPayWith(text);
    }
  });

  it('after the event: the same, without "Coming after all?"', async () => {
    for (const days of [1, 15, 60]) {
      // eslint-disable-next-line no-await-in-loop
      const { get } = await left(
        {},
        { payNow: () => EVENT_START.getTime() + days * 24 * 60 * 60 * 1000 },
      );
      // eslint-disable-next-line no-await-in-loop
      const text = squash((await get()).text);
      expect(text).toContain('1.5GA B9HS');
      expect(text).toContain('Want your money back?');
      expect(text).not.toContain('Coming after all?');
    }
  });

  it('nobody else sees any of it: signed out, and someone else not going', async () => {
    const { req, get } = await left({ meetupMemberId: '5001' });
    for (const res of [await req.get(PAY), await get()]) {
      expect(res.status).toBe(200);
      expect(res.text).not.toMatch(CODE);
      expect(res.text).not.toContain('marked you');
      expect(res.text).not.toContain('Want your money back?');
    }
  });

  it('both buttons are refused, and nothing is written', async () => {
    const { post, store, payments } = await left();
    expect((await post('said', { slug: SLUG, method: 'venmo' })).status).toBe(
      403,
    );
    expect((await post('unsay', { slug: SLUG })).status).toBe(403);
    expect(store.sayPaid).not.toHaveBeenCalled();
    expect(store.unsay).not.toHaveBeenCalled();
    expect(payments[0].state).toBe('paid');
  });
});

describe('already paid', () => {
  it('shows "Paid." and the date, with the details folded away', async () => {
    const { get } = await signedIn({
      me: 'guest',
      seed: {
        fees: [sampleFee({ hostMemberId: DEE })],
        handles: { [DEE]: SAMPLE_HANDLES },
        payments: [paid()],
      },
    });
    const text = squash((await get()).text);
    expect(text).toContain('<span class="n">$30</span>');
    expect(text).toContain('you + 1 guest');
    expect(text).toContain(
      '<strong>Paid. <bdi>Sample</bdi> ticked you off on Dec 6</strong>',
    );
    const fold =
      /<details class="acc"> <summary>Show the payment details again<\/summary>(.*?)<\/details>/.exec(
        text,
      );
    expect(fold?.[1]).toContain('@sample-dee');
    expect(fold?.[1]).toContain('1.5GA B9HS');
    // Nowhere outside the fold, and the fold is closed.
    expect(text.replace(fold?.[0] ?? '', '')).not.toMatch(HANDLE);
    expect(text).not.toContain('<details class="acc" open');
    expect(text).not.toContain("I've paid");
    expect(text).not.toContain('action="/host/pay/said"');
  });
});

describe('refunded, and still going', () => {
  const refunded = paid({
    state: 'refunded',
    people: 1,
    amountCents: 1500,
    settledAt: new Date('2026-12-04T20:00:00Z'),
    refundedAt: new Date('2026-12-06T20:00:00Z'),
  });
  const again = () =>
    signedIn({
      me: 'guest',
      seed: {
        fees: [sampleFee({ hostMemberId: DEE, amountCents: 2000 })],
        handles: { [DEE]: SAMPLE_HANDLES },
        payments: [refunded],
      },
    });
  const foldOf = (text: string) =>
    /<details class="acc"( open)?> ?<summary>Pay again<\/summary>(.*?)<\/details>/.exec(
      text,
    );

  it('says when it was refunded, and folds away how to pay again, at what they owe now', async () => {
    const { get } = await again();
    const text = squash((await get()).text);
    expect(text).toContain('<strong>Refunded on Dec 6</strong>');
    expect(text).toContain('<span class="n">$15</span>');
    const fold = foldOf(text);
    expect(fold?.[1]).toBeUndefined();
    expect(fold?.[2]).toContain('<span class="v" id="pay-amount">$40</span>');
    expect(fold?.[2]).toContain('action="/host/pay/said"');
    // Picking another way to pay reloads the page: the fold stays open.
    const zelle = foldOf(squash((await get(`${PAY}?app=zelle`)).text));
    expect(zelle?.[1]).toBe(' open');
    expect(zelle?.[2]).toContain('paid with Zelle');
  });

  it('they can say they paid again: a new amount, and the page says so', async () => {
    const { get, post, payments } = await again();
    const res = await post('said', {
      slug: SLUG,
      method: 'zelle',
      amount: '4000',
    });
    expect(res.status).toBe(303);
    expect(payments[0]).toMatchObject({
      state: 'says_paid',
      method: 'zelle',
      people: 2,
      amountCents: 4000,
    });
    const text = squash((await get()).text);
    expect(text).toContain('You said you paid with Zelle on Dec 6');
    expect(text).toContain('<span class="n">$40</span>');
  });
});

describe('the pay-by date', () => {
  // The event is on Friday, Dec 11; the fee is due on Wednesday, Dec 9.
  it.each([
    ['on the day itself', '2026-12-10T07:30:00Z', 'by Wed, Dec 9'],
    ['the day after', '2026-12-10T08:30:00Z', 'due now'],
  ])('%s: %s', async (_name, at, says) => {
    const { get } = await signedIn({ payNow: () => Date.parse(at) });
    expect(squash((await get()).text)).toContain(
      `to <bdi>Sample Dee</bdi> · ${says}</span`,
    );
  });

  it('someone who paid, or says so, is never told it is due now', async () => {
    for (const state of ['paid', 'says_paid'] as const) {
      // eslint-disable-next-line no-await-in-loop
      const { get } = await signedIn({
        payNow: () => Date.parse('2026-12-10T20:00:00Z'),
        seed: {
          fees: [sampleFee({ hostMemberId: DEE })],
          handles: { [DEE]: SAMPLE_HANDLES },
          payments: [paid({ state })],
        },
      });
      // eslint-disable-next-line no-await-in-loop
      const text = squash((await get()).text);
      expect(text).toContain('by Wed, Dec 9');
      expect(text).not.toContain('due now');
    }
  });
});

describe("I've paid, and taking it back", () => {
  it.each([
    ['', 'Venmo'],
    ['?app=zelle', 'Zelle'],
    ['?app=paypal', 'PayPal'],
  ])('the button names the app it records (%s)', async (query, name) => {
    const { get } = await signedIn();
    const text = squash((await get(`${PAY}${query}`)).text);
    expect(text).toContain(`I&#39;ve paid with ${name}`);
    expect(text).toContain('name="amount" value="1500"');
  });

  it('when the amount changed since the page was opened: refused, nothing saved', async () => {
    const { get, post, fees, payments } = await signedIn();
    await get();
    const fee = fees.get('1');
    if (fee) {
      fee.amountCents = 2000;
    }
    const res = await post('said', {
      slug: SLUG,
      method: 'venmo',
      amount: '1500',
    });
    expect(res.status).toBe(409);
    expect(res.text).toContain('The amount is now $20');
    expect(payments[0].state).toBe('unpaid');
  });

  it('when the amount changes between the check and the save: refused the same way, nothing saved', async () => {
    const { get, post, fees, payments, store, trail } = await signedIn();
    await get();
    const save = store.sayPaid.getMockImplementation();
    store.sayPaid.mockImplementationOnce(async (...args) => {
      const fee = fees.get('1');
      if (fee) {
        fee.amountCents = 2000;
      }
      return save ? save(...args) : ('none' as const);
    });
    const res = await post('said', {
      slug: SLUG,
      method: 'venmo',
      amount: '1500',
    });
    expect(store.sayPaid).toHaveBeenCalledWith('1', ME, 'venmo', 1, 1500);
    expect(res.status).toBe(409);
    expect(res.text).toContain('The amount is now $20. Nothing was saved.');
    expect(payments[0]).toMatchObject({ state: 'unpaid', amountCents: null });
    expect(trail.map((row) => row.action)).toEqual(['open']);
  });

  it('sets says_paid with how they paid, writes the trail row, and goes back to the page', async () => {
    const { get, post, payments, trail } = await signedIn();
    const page = squash((await get()).text);
    expect(page).toContain('action="/host/pay/said"');
    expect(page).toContain('Not marked paid yet');
    const res = await post('said', { slug: SLUG, method: 'venmo' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(PAY);
    expect(res.headers['clear-site-data']).toBe('"prefetchCache"');
    expect(payments).toEqual([
      expect.objectContaining({
        meetupMemberId: ME,
        state: 'says_paid',
        method: 'venmo',
      }),
    ]);
    expect(trail.map((row) => row.action)).toEqual(['open', 'say_paid']);
    const after = squash((await get()).text);
    expect(after).toContain('You said you paid with Venmo on Dec 6');
    expect(after).toContain('action="/host/pay/unsay"');
  });

  it('taking it back returns the row to unpaid', async () => {
    const { get, post, payments, trail } = await signedIn();
    await get();
    await post('said', { slug: SLUG, method: 'zelle' });
    const res = await post('unsay', { slug: SLUG });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(PAY);
    expect(payments[0]).toMatchObject({ state: 'unpaid', method: null });
    expect(trail.map((row) => row.action)).toEqual([
      'open',
      'say_paid',
      'unsay',
    ]);
  });

  it('after the host confirmed: 409, and nothing changes', async () => {
    const { post, payments, trail } = await signedIn({
      seed: {
        fees: [sampleFee({ hostMemberId: DEE })],
        handles: { [DEE]: SAMPLE_HANDLES },
        payments: [paid({ people: 1, amountCents: 1500 })],
      },
    });
    for (const [path, body] of [
      ['unsay', { slug: SLUG }],
      ['said', { slug: SLUG, method: 'paypal' }],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const res = await post(path, body);
      expect(res.status).toBe(409);
      expect(res.text).toContain('already settled your payment');
    }
    expect(payments[0]).toMatchObject({ state: 'paid', method: 'venmo' });
    expect(trail).toEqual([]);
  });

  it('without the CSRF token: 403, nothing written', async () => {
    const { get, post, payments, store } = await signedIn();
    await get();
    expect(
      (await post('said', { slug: SLUG, method: 'venmo' }, false)).status,
    ).toBe(403);
    expect((await post('unsay', { slug: SLUG }, false)).status).toBe(403);
    expect(payments[0].state).toBe('unpaid');
    expect(store.sayPaid).not.toHaveBeenCalled();
  });

  it.each(['waitlist', 'none'] as const)(
    'when %s: 403 and nothing written',
    async (me) => {
      const { post, store, payments } = await signedIn({ me });
      const res = await post('said', { slug: SLUG, method: 'venmo' });
      expect(res.status).toBe(403);
      expect(res.text).toContain('Only people going to this event');
      expect((await post('unsay', { slug: SLUG })).status).toBe(403);
      expect(store.sayPaid).not.toHaveBeenCalled();
      expect(store.unsay).not.toHaveBeenCalled();
      expect(payments).toEqual([]);
    },
  );

  it('Meetup down: 503 and nothing written', async () => {
    const rsvps = vi.fn(fakeRsvps({ [EVENT_ID]: facts('going') }));
    const { get, post, store } = await signedIn({ rsvps });
    await get();
    rsvps.mockRejectedValue(new Error('meetup down'));
    const res = await post('said', { slug: SLUG, method: 'venmo' });
    expect(res.status).toBe(503);
    expect(res.text).toContain('Nothing was changed');
    expect(store.sayPaid).not.toHaveBeenCalled();
  });

  it('a way to pay the fee does not offer: 422 and nothing written', async () => {
    const { post, store } = await signedIn();
    for (const method of ['cashapp', 'cash', '', 'bitcoin']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await post('said', { slug: SLUG, method });
      expect(res.status).toBe(422);
    }
    expect(store.sayPaid).not.toHaveBeenCalled();
  });

  it.each(['', 'NOPE', 'zzzzzz', '../x'])(
    'a slug of %j: 404 and nothing written',
    async (slug) => {
      const { post, store } = await signedIn();
      expect((await post('said', { slug, method: 'venmo' })).status).toBe(404);
      expect((await post('unsay', { slug })).status).toBe(404);
      expect(store.sayPaid).not.toHaveBeenCalled();
      expect(store.unsay).not.toHaveBeenCalled();
    },
  );

  it('with a WRONG CSRF token: 403, nothing written', async () => {
    const { get, post, payments, store, csrfToken } = await signedIn({
      seed: {
        fees: [sampleFee({ hostMemberId: DEE })],
        handles: { [DEE]: SAMPLE_HANDLES },
        payments: [paid({ state: 'says_paid', settledAt: null })],
      },
    });
    await get();
    const wrong = `${csrfToken.slice(0, -1)}${csrfToken.endsWith('A') ? 'B' : 'A'}`;
    expect(wrong).toHaveLength(csrfToken.length);
    for (const token of [wrong, 'x', csrfToken.toUpperCase() + 'x']) {
      expect(
        // eslint-disable-next-line no-await-in-loop
        (await post('said', { slug: SLUG, method: 'venmo' }, token)).status,
      ).toBe(403);
      // eslint-disable-next-line no-await-in-loop
      expect((await post('unsay', { slug: SLUG }, token)).status).toBe(403);
    }
    expect(payments[0].state).toBe('says_paid');
    expect(store.sayPaid).not.toHaveBeenCalled();
    expect(store.unsay).not.toHaveBeenCalled();
    // The control: the right one works.
    expect((await post('unsay', { slug: SLUG })).status).toBe(303);
    expect(store.unsay).toHaveBeenCalledTimes(1);
  });

  it('signed in and going, fees off for both them and the host: 404 on the page and both buttons, nothing written', async () => {
    const { get, post, store, rsvps, payments, trail } = await signedIn({
      enabledFor: [],
      // Their attendee session exists: this is the routes' own check.
      attendees: async () => true,
    });
    const page = await get();
    expect(page.status).toBe(404);
    expect(page.text).toContain('No pay page here');
    expect(page.text).not.toMatch(HANDLE);
    expect((await post('said', { slug: SLUG, method: 'venmo' })).status).toBe(
      404,
    );
    expect((await post('unsay', { slug: SLUG })).status).toBe(404);
    expect(rsvps).not.toHaveBeenCalled();
    expect(store.openPayment).not.toHaveBeenCalled();
    expect(store.sayPaid).not.toHaveBeenCalled();
    expect(store.unsay).not.toHaveBeenCalled();
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(payments).toEqual([]);
    expect(trail).toEqual([]);
  });

  it('a flag that cannot be read: 503 on both buttons and nothing written', async () => {
    let down = false;
    const { get, post, store, payments } = await signedIn({
      decide: async (_key, who) => {
        if (down) {
          throw new Error('postgres down');
        }
        return who.meetupMemberId === DEE;
      },
    });
    await get();
    down = true;
    const said = await post('said', { slug: SLUG, method: 'venmo' });
    expect(said.status).toBe(503);
    expect(said.text).toContain('Nothing was changed');
    expect((await post('unsay', { slug: SLUG })).status).toBe(503);
    const page = await get();
    expect(page.status).toBe(503);
    expect(page.text).not.toMatch(HANDLE);
    expect(page.text).not.toContain('No pay page here');
    expect(store.sayPaid).not.toHaveBeenCalled();
    expect(payments[0].state).toBe('unpaid');
  });

  it('taking it back is only ever their own row, on the fee of the slug: ids in the form are ignored', async () => {
    const { get, post, store, payments } = await signedIn({
      seed: {
        fees: [sampleFee({ hostMemberId: DEE })],
        handles: { [DEE]: SAMPLE_HANDLES },
        payments: [
          paid({ state: 'says_paid', settledAt: null }),
          paid({
            meetupMemberId: '5001',
            code: 'M7WG',
            state: 'says_paid',
            settledAt: null,
          }),
        ],
      },
    });
    await get();
    const res = await post('unsay', {
      slug: SLUG,
      meetupMemberId: '5001',
      member: '5001',
      memberId: '5001',
      feeId: '999',
      fee: '999',
      id: '999',
    });
    expect(res.status).toBe(303);
    expect(store.unsay).toHaveBeenCalledTimes(1);
    expect(store.unsay).toHaveBeenCalledWith('1', ME);
    expect(
      payments.map((p) => `${p.meetupMemberId} ${p.state}`).sort(),
    ).toEqual([`${ME} unpaid`, '5001 says_paid'].sort());
  });

  it('only ever their own row: the member id comes from the session, not the form', async () => {
    const { get, post, store } = await signedIn();
    await get();
    await post('said', {
      slug: SLUG,
      method: 'venmo',
      meetupMemberId: '5001',
      member: '5001',
    });
    expect(store.sayPaid).toHaveBeenCalledWith('1', ME, 'venmo', 1, 1500);
  });

  it.each([
    ['an attendee', NOT_LINKED, 'attendee'],
    ['a member', MEMBER, 'member'],
    ['a host', HOST, 'host'],
  ] as const)('%s session can post both', async (_name, who, expected) => {
    const { role, get, post, payments } = await signedIn({ who });
    expect(role).toBe(expected);
    await get();
    expect((await post('said', { slug: SLUG, method: 'venmo' })).status).toBe(
      303,
    );
    expect(payments[0].state).toBe('says_paid');
    expect((await post('unsay', { slug: SLUG })).status).toBe(303);
    expect(payments[0].state).toBe('unpaid');
  });

  it('the fee store failing: 503', async () => {
    const { get, post, store } = await signedIn();
    await get();
    store.sayPaid.mockRejectedValueOnce(new Error('postgres down'));
    const res = await post('said', { slug: SLUG, method: 'venmo' });
    expect(res.status).toBe(503);
    expect(res.text).toContain('Nothing was changed');
  });
});

describe('who the page offers the host dashboard to', () => {
  it('not an attendee: they have no dashboard', async () => {
    const { get, role } = await signedIn();
    expect(role).toBe('attendee');
    const text = squash((await get()).text);
    expect(text).toContain('Signed in as');
    expect(text).not.toContain('Host dashboard');
    expect(text).not.toContain('href="/host"');
  });

  it('a member and a host: yes', async () => {
    for (const who of [MEMBER, HOST]) {
      // eslint-disable-next-line no-await-in-loop
      const { get } = await signedIn({ who });
      // eslint-disable-next-line no-await-in-loop
      expect(squash((await get()).text)).toContain(
        '<a href="/host">Host dashboard</a>',
      );
    }
  });
});

describe('leadership on the public page', () => {
  const TEN_MIN = 10 * 60 * 1000;
  const LEADER = {
    ...HOST,
    staffRoles: ['leadership'],
  } as HostResolution;
  /** The flag at its Leadership stage: leadership sessions and nobody else. */
  const leadershipOnly: PayRouteDeps['features']['decide'] = async (
    _key,
    who,
  ) => who.leadership;

  const RECHECK = `/host/recheck?next=${encodeURIComponent(PAY)}`;
  const GUARD = 'host_rc';
  const guardOf = (res: LoopbackResponse) =>
    ((res.headers['set-cookie'] ?? []) as unknown as string[]).find((c) =>
      c.startsWith(`${GUARD}=`),
    );

  /** A leadership session whose role was last checked ten minutes ago. */
  async function staleLeader(options: Parameters<typeof setup>[0] = {}) {
    let now = 1_000;
    const app = await signedIn({
      who: LEADER,
      decide: leadershipOnly,
      ...options,
      now: () => now,
    });
    now += TEN_MIN;
    app.enabled.mockClear();
    app.resolve.mockClear();
    /** A GET that carries the cookies `from` set, as a browser would. */
    const follow = (from: LoopbackResponse, path = from.headers.location) => {
      const guard = setCookie(from, GUARD);
      return app.req
        .get(path)
        .set('Cookie', guard ? `${app.sid}; ${guard}` : app.sid);
    };
    const later = (ms: number) => {
      now += ms;
    };
    return { ...app, follow, later };
  }

  it('a role checked in the last ten minutes counts; after that they go once through the gate and back to the clean address', async () => {
    let now = 1_000;
    const { req, sid, get, enabled, resolve } = await signedIn({
      who: LEADER,
      decide: leadershipOnly,
      now: () => now,
    });
    expect((await get()).status).toBe(200);
    expect(enabled).toHaveBeenCalledWith('event-fees', {
      meetupMemberId: ME,
      leadership: true,
    });
    now += TEN_MIN - 1;
    expect((await get()).status).toBe(200);
    // Ten minutes on. The public page is outside the gate, so nothing has
    // re-checked this session: no 404, and no page on the old role either.
    now += 1;
    resolve.mockClear();
    const bounce = await get();
    expect(bounce.status).toBe(302);
    expect(bounce.headers.location).toBe(RECHECK);
    expect(bounce.text).not.toContain('$15');
    expect(guardOf(bounce)).toBeUndefined();
    // The gated page re-checks the role and sends them back: nothing in
    // the address, and a one-shot cookie for the way.
    const back = await get(bounce.headers.location);
    expect(back.status).toBe(303);
    expect(back.headers.location).toBe(PAY);
    expect(back.headers['cache-control']).toBe('no-store');
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(guardOf(back)).toBe(
      'host_rc=1; Path=/host; HttpOnly; Secure; SameSite=Lax; Max-Age=60',
    );
    const page = await req.get(PAY).set('Cookie', `${sid}; ${GUARD}=1`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('$15');
    // The page takes the cookie away again.
    expect(guardOf(page)).toMatch(/^host_rc=; Path=\/host; .*Max-Age=0/);
    expect((await get()).status).toBe(200);
    expect(guardOf(await get())).toBeUndefined();
  });

  it('a reload ten minutes later goes round again and lands on the page; so does the address pasted to a second leader', async () => {
    const { get, follow, later, resolve } = await staleLeader();
    const land = async () => {
      const bounce = await get();
      expect(bounce.status).toBe(302);
      const back = await follow(bounce);
      expect(back.status).toBe(303);
      const page = await follow(back);
      expect(page.status).toBe(200);
      expect(page.text).toContain('$15');
      return back.headers.location;
    };
    const address = await land();
    expect(address).toBe(PAY);
    later(TEN_MIN);
    expect(await land()).toBe(PAY);
    later(TEN_MIN * 5);
    expect(await land()).toBe(PAY);
    expect(resolve).toHaveBeenCalledTimes(3);
    // Another leader, whose own role is stale, opens what the first one
    // copied from their address bar.
    const second = await staleLeader();
    const bounce = await second.get(address);
    expect(bounce.status).toBe(302);
    expect(bounce.headers.location).toBe(RECHECK);
    const page = await second.follow(await second.follow(bounce));
    expect(page.status).toBe(200);
    expect(page.text).toContain('$15');
  });

  it('an old link that still carries ?rc=1 is treated like any other: the mark does nothing and is not carried on', async () => {
    const { get, follow } = await staleLeader();
    const bounce = await get(`${PAY}?rc=1`);
    expect(bounce.status).toBe(302);
    expect(bounce.headers.location).toBe(RECHECK);
    const back = await follow(bounce, `${RECHECK}&rc=1`);
    expect(back.status).toBe(303);
    expect(back.headers.location).toBe(PAY);
    // With a current role it is simply the page.
    const page = await follow(back, `${PAY}?rc=1`);
    expect(page.status).toBe(200);
    expect((await get(`${PAY}?rc=1`)).status).toBe(200);
  });

  it('someone who is no longer in leadership ends on a 404 after one trip, and is never sent again', async () => {
    const { get, follow, enabled, resolve } = await staleLeader();
    resolve.mockResolvedValue(HOST);
    const bounce = await get();
    expect(bounce.status).toBe(302);
    // Event fees are off for them now: the gated page is not there either.
    const back = await follow(bounce);
    expect(back.status).toBe(404);
    expect(back.headers.location).toBeUndefined();
    expect(guardOf(back)).toBeUndefined();
    enabled.mockClear();
    const page = await get();
    expect(page.status).toBe(404);
    expect(page.text).toContain('No pay page here');
    expect(enabled).not.toHaveBeenCalledWith(
      'event-fees',
      expect.objectContaining({ leadership: true }),
    );
  });

  it('no loop: back from the trip with a role that is still stale, they are not sent again and the role does not count', async () => {
    const { req, sid, get, enabled } = await staleLeader();
    // As if the gate could not stamp the session: the cookie, a stale role.
    const res = await req.get(PAY).set('Cookie', `${sid}; ${GUARD}=1`);
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).toContain('No pay page here');
    expect(guardOf(res)).toMatch(/^host_rc=; .*Max-Age=0/);
    expect(enabled).toHaveBeenCalledWith('event-fees', {
      meetupMemberId: ME,
      leadership: false,
    });
    expect(enabled).not.toHaveBeenCalledWith(
      'event-fees',
      expect.objectContaining({ leadership: true }),
    );
    // One shot: the cookie is gone, so the next visit tries again.
    expect((await get()).status).toBe(302);
  });

  it('only a stale LEADERSHIP session is sent: a plain host, a member and an attendee are answered at once', async () => {
    for (const who of [HOST, MEMBER, NOT_LINKED]) {
      let now = 1_000;
      // eslint-disable-next-line no-await-in-loop
      const { get } = await signedIn({ who, now: () => now });
      now += TEN_MIN * 3;
      // eslint-disable-next-line no-await-in-loop
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.headers.location).toBeUndefined();
    }
  });

  it('sent only when the role would change the answer: not when the page is open to them anyway, nor closed either way', async () => {
    // On for everyone: the page, on the spot, and no role is asked about.
    const open = await staleLeader({ decide: async () => true });
    const page = await open.get();
    expect(page.status).toBe(200);
    expect(page.headers.location).toBeUndefined();
    expect(page.text).toContain('$15');
    expect(open.resolve).not.toHaveBeenCalled();
    // On for leadership and for this event's host: open through the host,
    // so the stale role is not what decides.
    const hosted = await staleLeader({
      decide: async (_key, who) => who.leadership || who.meetupMemberId === DEE,
    });
    const viaHost = await hosted.get();
    expect(viaHost.status).toBe(200);
    expect(viaHost.headers.location).toBeUndefined();
    expect(hosted.resolve).not.toHaveBeenCalled();
    // Off for everyone: the 404, on the spot.
    const shut = await staleLeader({ decide: async () => false });
    const none = await shut.get();
    expect(none.status).toBe(404);
    expect(none.headers.location).toBeUndefined();
    // On for everyone and no fee at this address: the 404 is not the
    // role's doing, so nobody is sent round to find that out.
    const empty = await staleLeader({ decide: async () => true });
    const nothing = await empty.get('/host/pay/zzzzzz');
    expect(nothing.status).toBe(404);
    expect(nothing.headers.location).toBeUndefined();
    // The flag cannot be read: the page says so, and sends nobody anywhere.
    const down = await staleLeader({
      decide: async () => {
        throw new Error('flag store down');
      },
    });
    const sorry = await down.get();
    expect(sorry.status).toBe(503);
    expect(sorry.headers.location).toBeUndefined();
  });

  describe('the role check is down', () => {
    const down = async (options: Parameters<typeof setup>[0] = {}) => {
      const app = await staleLeader(options);
      app.resolve.mockRejectedValue(new Error('discord down'));
      return app;
    };

    it('on for everyone: a stale leader still gets the page, at the pay address and at the gated one, with no redirect', async () => {
      const { get } = await down({ decide: async () => true });
      const direct = await get();
      expect(direct.status).toBe(200);
      const inPlace = await get(`${RECHECK}&app=zelle&x=1`);
      expect(inPlace.status).toBe(200);
      expect(inPlace.headers.location).toBeUndefined();
      expect(guardOf(inPlace)).toBeUndefined();
      expect(inPlace.text).toContain('$15');
      expect(inPlace.text).toContain('dee@sample.example');
      expect(inPlace.headers['cache-control']).toBe('no-store');
      expect(inPlace.headers['x-robots-tag']).toBe('noindex, nofollow');
    });

    it('leadership only: one trip, answered there without the role; a browser that drops the cookie cannot be sent round', async () => {
      const { get, enabled } = await down();
      // Every request carries the session cookie and nothing else, as a
      // browser that refuses host_rc would.
      const bounce = await get();
      expect(bounce.status).toBe(302);
      expect(bounce.headers.location).toBe(RECHECK);
      enabled.mockClear();
      const answer = await get(bounce.headers.location);
      expect(answer.status).toBe(404);
      expect(answer.headers.location).toBeUndefined();
      expect(guardOf(answer)).toBeUndefined();
      expect(answer.text).toContain('No pay page here');
      expect(answer.text).not.toContain('$15');
      expect(enabled).not.toHaveBeenCalledWith(
        'event-fees',
        expect.objectContaining({ leadership: true }),
      );
    });

    it('the session goes on without its staff roles, so nothing before the page can count them; the stored one keeps them', async () => {
      const seen: unknown[] = [];
      const { get, follow, resolve } = await down({
        before: (router) => {
          router.use((_req, res, next) => {
            const { session, roleUnchecked } = hostLocals(res);
            seen.push([roleUnchecked, session.staffRoles, session.userId]);
            next();
          });
        },
      });
      expect((await get(RECHECK)).status).toBe(404);
      expect(seen).toEqual([[true, undefined, ME]]);
      // The outage over: the same session is checked, and still a leader's.
      resolve.mockResolvedValue(LEADER);
      const back = await get(RECHECK);
      expect(back.status).toBe(303);
      expect(seen[1]).toEqual([false, ['leadership'], ME]);
      expect((await follow(back)).status).toBe(200);
    });

    it('event fees off for them: the gated page is the 404 it always is', async () => {
      const { get } = await down({ decide: async () => false });
      const res = await get(RECHECK);
      expect(res.status).toBe(404);
      expect(res.headers.location).toBeUndefined();
      expect(guardOf(res)).toBeUndefined();
    });

    it('it counts against the same page-view limit', async () => {
      const limiter = new FixedWindowLimiter(1, 60_000);
      const { get } = await down({ decide: async () => true, limiter });
      expect((await get(RECHECK)).status).toBe(200);
      expect((await get(RECHECK)).status).toBe(429);
      expect((await get()).status).toBe(429);
    });

    it.each([
      ['no way back', 'get', '/host/recheck'],
      [
        'a way back that is not a pay page',
        'get',
        '/host/recheck?next=%2Fhost',
      ],
      ['another page', 'get', '/host'],
      [
        'a longer path',
        'get',
        `/host/recheck/x?next=${encodeURIComponent(PAY)}`,
      ],
      ['HEAD', 'head', RECHECK],
      ['POST', 'post', RECHECK],
    ] as const)(
      'only a GET of the gated page with a pay page to answer for: %s is the 503 it was',
      async (_name, method, path) => {
        const { req, sid } = await down({ decide: async () => true });
        const res = await req[method](path)
          .set('Cookie', sid)
          .set('Origin', ORIGIN);
        expect(res.status).toBe(503);
        expect(res.headers.location).toBeUndefined();
        expect(guardOf(res)).toBeUndefined();
        expect(res.text ?? '').not.toContain('$15');
      },
    );

    it('an attendee whose admission cannot be asked gets the 503 there too', async () => {
      let now = 1_000;
      const attendees = vi.fn(async () => true);
      const { get, role } = await signedIn({ attendees, now: () => now });
      expect(role).toBe('attendee');
      now += TEN_MIN;
      attendees.mockRejectedValue(new Error('meetup down'));
      const res = await get(RECHECK);
      expect(res.status).toBe(503);
      expect(res.text).not.toContain('$15');
    });
  });

  it('the flag cannot be read at the gated page: back to the pay page, which says so', async () => {
    const { get, follow, enabled } = await staleLeader({
      who: MEMBER,
      decide: async () => true,
    });
    enabled.mockRejectedValue(new Error('flag store down'));
    const back = await get(RECHECK);
    expect(back.status).toBe(303);
    expect(back.headers.location).toBe(PAY);
    const page = await follow(back);
    expect(page.status).toBe(503);
    expect(page.headers.location).toBeUndefined();
  });

  it('a leader whose role is current is never sent, whatever the answer', async () => {
    const { get } = await signedIn({ who: LEADER, decide: leadershipOnly });
    const res = await get('/host/pay/zzzzzz');
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
  });

  it('the cookie is taken away by every answer of the pay page: too many requests, and an address that is not one', async () => {
    const limiter = new FixedWindowLimiter(1, 60_000);
    const { req, sid } = await signedIn({ who: LEADER, limiter });
    const marked = (path: string) =>
      req.get(path).set('Cookie', `${sid}; ${GUARD}=1`);
    const bad = await marked('/host/pay/NOT-A-SLUG');
    expect(bad.status).toBe(404);
    expect(guardOf(bad)).toMatch(/^host_rc=; .*Max-Age=0/);
    const many = await marked(PAY);
    expect(many.status).toBe(429);
    expect(guardOf(many)).toMatch(/^host_rc=; .*Max-Age=0/);
    // Signed out as well.
    const out = await req.get(PAY).set('Cookie', `${GUARD}=1`);
    expect(guardOf(out)).toMatch(/^host_rc=; .*Max-Age=0/);
  });

  it('the trip keeps which app they picked and the "signed out" note, checked as the page checks them, and nothing else', async () => {
    const { get, follow } = await staleLeader();
    const bounce = await get(
      `${PAY}?app=venmo&again=1&x=1&next=%2F%2Fevil.example&rc=1`,
    );
    expect(bounce.status).toBe(302);
    expect(bounce.headers.location).toBe(`${RECHECK}&app=venmo&again=1`);
    const back = await follow(bounce);
    expect(back.status).toBe(303);
    expect(back.headers.location).toBe(`${PAY}?app=venmo&again=1`);
    expect((await follow(back)).status).toBe(200);
    // Values the page would not take are dropped, at both ends.
    const other = await staleLeader();
    const odd = await other.get(
      `${PAY}?app=%2F%2Fevil.example&again=2&app=venmo`,
    );
    expect(odd.headers.location).toBe(RECHECK);
    const forged = await other.follow(
      odd,
      `${RECHECK}&app=https%3A%2F%2Fevil.example&again=yes&to=%2F%2Fevil.example`,
    );
    expect(forged.status).toBe(303);
    expect(forged.headers.location).toBe(PAY);
  });

  it.each([
    ['nothing', ''],
    ['another site', '?next=https%3A%2F%2Fevil.example%2Fhost%2Fpay%2Fk3x9mm'],
    ['a scheme-less site', '?next=%2F%2Fevil.example%2Fhost%2Fpay%2Fk3x9mm'],
    ['another page of ours', '?next=%2Fhost%2Flogin'],
    ['the dashboard', '?next=%2Fhost'],
    [
      'a pay path with more after it',
      `?next=${encodeURIComponent(`${PAY}/../../login`)}`,
    ],
    [
      'a pay path with a query',
      `?next=${encodeURIComponent(`${PAY}?next=//evil.example`)}`,
    ],
    [
      'a pay path with a backslash',
      `?next=${encodeURIComponent(`${PAY}\\evil.example`)}`,
    ],
    [
      'two of them',
      `?next=${encodeURIComponent(PAY)}&next=https%3A%2F%2Fevil.example`,
    ],
    ['itself', '?next=%2Fhost%2Frecheck'],
  ])(
    'the gated page goes back to a pay page and nowhere else: %s is 404',
    async (_name, query) => {
      const { get } = await signedIn({ who: LEADER });
      const res = await get(`/host/recheck${query}`);
      expect(res.status).toBe(404);
      expect(res.headers.location).toBeUndefined();
      expect(guardOf(res)).toBeUndefined();
    },
  );

  it('the gated page is not there for someone event fees are off for', async () => {
    const off = await signedIn({ who: MEMBER, decide: async () => false });
    const res = await off.get(RECHECK);
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(guardOf(res)).toBeUndefined();
    expect(off.enabled).toHaveBeenCalledWith('event-fees', {
      meetupMemberId: ME,
      leadership: false,
    });
    // On for them: it is.
    const on = await signedIn({ who: MEMBER, decide: async () => true });
    const ok = await on.get(RECHECK);
    expect(ok.status).toBe(303);
    expect(ok.headers.location).toBe(PAY);
  });

  it("the gated page is behind the sign-in, and not an attendee's", async () => {
    const { get, role } = await signedIn();
    expect(role).toBe('attendee');
    const res = await get(RECHECK);
    expect(res.status).toBe(403);
    expect(guardOf(res)).toBeUndefined();
  });

  it('signed out at the gated page: to the sign-in, to come back to the PAY page and never to the gated one', async () => {
    const attendees = vi.fn(async () => true);
    const { req } = await setup({ attendees });
    const out = await req.get(`${RECHECK}&app=venmo`);
    expect(out.status).toBe(302);
    expect(out.headers.location).toBe(
      `/host/login?next=${encodeURIComponent(PAY)}`,
    );
    expect(guardOf(out)).toBeUndefined();
    // The sign-in page hands that pay path, and only it, to the sign-in.
    const login = await req.get(out.headers.location);
    expect(login.status).toBe(200);
    expect(login.text).toContain(
      `/host/auth/meetup/start?next=${encodeURIComponent(PAY)}`,
    );
    expect(login.text).not.toContain('recheck');
    // Which seals it and lands them on the pay page.
    const { done } = await signIn(req, PAY);
    expect(done.headers.location).toBe(PAY);
    expect(attendees).toHaveBeenCalledWith(ME, PAY);
    // A session that has ended is sent the same way.
    const ended = await req.get(RECHECK).set('Cookie', 'host_sid=nope');
    expect(ended.headers.location).toBe(
      `/host/login?next=${encodeURIComponent(PAY)}`,
    );
  });

  it.each([
    ['no next', '/host/recheck'],
    ['another site', '/host/recheck?next=https%3A%2F%2Fevil.example'],
    ['another page of ours', '/host/recheck?next=%2Fhost%2Ffee'],
    ['itself', `/host/recheck?next=${encodeURIComponent(RECHECK)}`],
    [
      'a pay path with more after it',
      `/host/recheck?next=${encodeURIComponent(`${PAY}/x`)}`,
    ],
  ])(
    'signed out at the gated page with %s: the plain sign-in, with nothing to come back to',
    async (_name, path) => {
      const { req } = await setup();
      const out = await req.get(path);
      expect(out.status).toBe(302);
      expect(out.headers.location).toBe('/host/login');
    },
  );
});

describe('no-store on the pay page, from two places', () => {
  it('the pay page sets it itself, with nothing around it', async () => {
    const fake = fakeFeeStore({ fees: [sampleFee({ hostMemberId: DEE })] });
    const bare = express();
    const router = express.Router();
    registerPayPage(
      router,
      {
        session: async () => undefined,
        nonce: () => 'n',
        roleIsCurrent: () => false,
      },
      {
        fees: async () => fake.store,
        rsvps: fakeRsvps({ [EVENT_ID]: facts('going') }),
        features: { decide: async () => true },
        hostCannotSettle: async () => false,
        now: () => NOW.getTime(),
      },
    );
    bare.use('/host', router);
    const req = clientFor(await listen(bare));
    for (const [path, status] of [
      [PAY, 200],
      ['/host/pay/zzzzzz', 404],
      ['/host/pay/NOT-A-SLUG', 404],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req.get(path);
      expect(res.status).toBe(status);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    }
  });

  it('the host router sets it on every answer, a public page that says nothing about caching included', async () => {
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(NOT_LINKED),
      publicPages: (router) => {
        router.get('/pay/:slug', (_req, res) => {
          res.send('plain');
        });
      },
    });
    const res = await req.get(PAY);
    expect(res.status).toBe(200);
    expect(res.text).toBe('plain');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('14 days after the event (N26)', () => {
  const HOUR = 60 * 60 * 1000;
  const after = (ms: number) => () => EVENT_START.getTime() + ms;
  const CUT = 14 * 24 * HOUR;
  const seed = (payments: FeePayment[] = []) => ({
    fees: [sampleFee({ hostMemberId: DEE })],
    handles: { [DEE]: { ...SAMPLE_HANDLES, cashapp: 'samplecash' } },
    payments,
  });
  const saidPaid = paid({ state: 'says_paid', settledAt: null });
  const MESSAGE =
    /Message your host, <bdi>Sample Dee<\/bdi>, on Meetup about the fee\./;

  it('13 days 23 hours: the page to pay from, for someone going and for someone who said they paid', async () => {
    const going = await signedIn({ payNow: after(CUT - HOUR) });
    const res = await going.get();
    expect(res.status).toBe(200);
    expect(res.text).toMatch(HANDLE);
    expect(res.text).toContain('action="/host/pay/said"');
    expect(squash(res.text)).not.toMatch(MESSAGE);
    const said = await signedIn({
      payNow: after(CUT - HOUR),
      seed: seed([saidPaid]),
    });
    const kept = await said.get();
    expect(kept.status).toBe(200);
    expect(kept.text).toContain('action="/host/pay/unsay"');
    expect(squash(kept.text)).not.toMatch(MESSAGE);
  });

  it.each([
    ['exactly 14 days', CUT],
    ['15 days', CUT + 24 * HOUR],
  ])(
    '%s, going: no handle anywhere in the page, nothing to press, and it says to message the host',
    async (_name, ms) => {
      const { get, store, payments } = await signedIn({ payNow: after(ms) });
      for (const path of [PAY, `${PAY}?app=venmo`, `${PAY}?app=zelle`]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await get(path);
        expect(res.status).toBe(200);
        const text = squash(res.text);
        expect(text).toContain('This page no longer shows how to pay');
        expect(text).toContain('The event was 14 or more days ago.');
        expect(text).not.toContain('more than 14 days');
        expect(text).toMatch(MESSAGE);
        expect(text).not.toMatch(HANDLE);
        expect(text).not.toMatch(CODE);
        expect(text).not.toContain('venmo.com');
        expect(text).not.toContain('paypal.me');
        expect(text).not.toContain('action="/host/pay/said"');
        expect(text).not.toContain('action="/host/pay/unsay"');
        expect(text).not.toContain('Pick how you pay');
        expect(text).not.toContain('data-copy');
      }
      expect(store.handlesOf).not.toHaveBeenCalled();
      expect(store.openPayment).not.toHaveBeenCalled();
      expect(payments).toHaveLength(0);
    },
  );

  it.each([
    ['exactly 14 days', CUT],
    ['15 days', CUT + 24 * HOUR],
  ])(
    '%s, someone who said they paid: their code and what they said, and still no handle',
    async (_name, ms) => {
      const { get, store } = await signedIn({
        payNow: after(ms),
        seed: seed([saidPaid]),
      });
      const res = await get();
      expect(res.status).toBe(200);
      const text = squash(res.text);
      expect(text).toMatch(MESSAGE);
      expect(text).toContain('1.5GA B9HS');
      expect(text).toContain('You said you paid with Venmo on Dec 3.');
      expect(text).not.toMatch(HANDLE);
      expect(text).not.toContain('venmo.com');
      expect(text).not.toContain('action="/host/pay/unsay"');
      expect(store.handlesOf).not.toHaveBeenCalled();
    },
  );

  it('someone the host ticked off, and someone who opened the page but never paid: each their own line', async () => {
    const ticked = await signedIn({
      payNow: after(CUT),
      seed: seed([paid()]),
    });
    expect(squash((await ticked.get()).text)).toMatch(
      /<bdi>Sample Dee<\/bdi> marked you as paid on Dec 6\./,
    );
    const never = await signedIn({
      payNow: after(CUT),
      seed: seed([
        paid({ state: 'unpaid', method: null, saidAt: null, settledAt: null }),
      ]),
    });
    const text = squash((await never.get()).text);
    expect(text).toContain('You had not marked this as paid.');
    expect(text).toContain('1.5GA B9HS');
    expect(text).not.toMatch(HANDLE);
  });

  it('both buttons are refused with why, and nothing is written', async () => {
    const { post, store, payments } = await signedIn({
      payNow: after(CUT),
      seed: seed([saidPaid]),
    });
    for (const res of [
      await post('unsay', { slug: SLUG }),

      await post('said', { slug: SLUG, method: 'venmo' }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.text).toContain('This event was 14 or more days ago');
      expect(res.text).not.toMatch(HANDLE);
    }
    expect(store.unsay).not.toHaveBeenCalled();
    expect(store.sayPaid).not.toHaveBeenCalled();
    expect(payments[0].state).toBe('says_paid');
  });

  it('the host still sees their own preview, and a signed-out visitor the same page as before', async () => {
    const own = await signedIn({
      who: { ...HOST },
      payNow: after(CUT + 30 * 24 * HOUR),
      seed: {
        fees: [sampleFee({ hostMemberId: ME })],
        handles: { [ME]: SAMPLE_HANDLES },
      },
      rsvps: fakeRsvps({
        [EVENT_ID]: eventFacts({
          hosts: [{ meetupMemberId: ME, name: 'Sample Dee' }],
        }),
      }),
      enabledFor: [ME],
    });
    const preview = squash((await own.get()).text);
    expect(preview).toContain('a preview of what people going see');
    expect(preview).toContain('@sample-dee');
    const out = await setup({ payNow: after(CUT + 30 * 24 * HOUR) });
    const res = await out.req.get(PAY);
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(HANDLE);
  });
});

describe('an event cancelled on Meetup', () => {
  const cancelled = () =>
    fakeRsvps({ [EVENT_ID]: { ...facts('going'), cancelled: true } });
  const seed = (
    payments: FeePayment[],
    state: 'active' | 'removed' = 'active',
  ) => ({
    fees: [sampleFee({ hostMemberId: DEE, state })],
    handles: { [DEE]: { ...SAMPLE_HANDLES, cashapp: 'samplecash' } },
    payments,
  });

  it('someone who said they paid: cancelled, ask the host, their code and what they said; no handle and no buttons', async () => {
    const { get, store } = await signedIn({
      rsvps: cancelled(),
      seed: seed([paid({ state: 'says_paid', settledAt: null })]),
    });
    const res = await get();
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('This event was cancelled');
    expect(text).toMatch(
      /Ask your host, <bdi>Sample Dee<\/bdi>, about a refund\./,
    );
    expect(text).toContain('1.5GA B9HS');
    expect(text).toContain('You said you paid with Venmo on Dec 3.');
    expect(text).not.toMatch(HANDLE);
    expect(text).not.toContain('action="/host/pay/said"');
    expect(text).not.toContain('action="/host/pay/unsay"');
    expect(text).not.toContain('venmo.com');
    expect(text).not.toContain('Pick how you pay');
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  it('someone who had not paid: the same page, says there is nothing to pay, and still no handle', async () => {
    const { get } = await signedIn({
      rsvps: cancelled(),
      seed: seed([
        paid({ state: 'unpaid', method: null, saidAt: null, settledAt: null }),
      ]),
    });
    const text = squash((await get()).text);
    expect(text).toContain('This event was cancelled');
    expect(text).toContain('1.5GA B9HS');
    expect(text).toContain('You had not marked this as paid.');
    expect(text).not.toMatch(HANDLE);
    expect(text).not.toContain('action="/host/pay/said"');
  });

  it('someone the host ticked off: says so', async () => {
    const { get } = await signedIn({
      rsvps: cancelled(),
      seed: seed([paid()]),
    });
    expect(squash((await get()).text)).toMatch(
      /<bdi>Sample Dee<\/bdi> marked you as paid on Dec 6\./,
    );
  });

  it('after the host removed the fee: still their cancelled page', async () => {
    const { get } = await signedIn({
      rsvps: cancelled(),
      seed: seed([paid({ state: 'says_paid', settledAt: null })], 'removed'),
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain('This event was cancelled');
  });

  it('both buttons are refused with why, and nothing is written', async () => {
    const { post, store, payments } = await signedIn({
      rsvps: cancelled(),
      seed: seed([paid({ state: 'says_paid', settledAt: null })]),
    });
    for (const res of [
      await post('unsay', { slug: SLUG }),

      await post('said', { slug: SLUG, method: 'venmo' }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.text).toContain('This event was cancelled');
    }
    expect(store.unsay).not.toHaveBeenCalled();
    expect(store.sayPaid).not.toHaveBeenCalled();
    expect(payments[0].state).toBe('says_paid');
  });

  it('signed out: that it was cancelled, and a sign-in to see their code; nothing about any payment', async () => {
    const { req, store } = await setup({
      rsvps: cancelled(),
      seed: seed([paid({ state: 'says_paid', settledAt: null })]),
    });
    const res = await req.get(PAY);
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('<h1><bdi>Sample noodle night</bdi></h1>');
    expect(text).toContain('This event was cancelled');
    expect(text).toContain('There is nothing to pay any more.');
    expect(text).toContain('Did you already pay?');
    expect(text).toMatch(
      /Sign in to see your code and what is noted about your payment\. Then ask your host, <bdi>Sample Dee<\/bdi>, about a refund\./,
    );
    expect(text).toContain(
      'href="/host/auth/meetup/start?next=%2Fhost%2Fpay%2Fk3x9mm"',
    );
    expect(text).toContain('Sign in with Meetup to see your code');
    expect(text).toContain(
      'This works if you opened this page while you were going. We never post or change anything on your Meetup account.',
    );
    expect(text).not.toMatch(HANDLE);
    expect(text).not.toMatch(CODE);
    expect(text).not.toContain('$');
    expect(text).not.toMatch(/you said|marked you|venmo|paypal|zelle/i);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toContain('noindex');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(store.paymentOf).not.toHaveBeenCalled();
    expect(store.handlesOf).not.toHaveBeenCalled();
    // The same page whoever paid, or nobody.
    const none = await setup({ rsvps: cancelled(), seed: seed([]) });
    const plain = (page: string) => page.replace(/nonce="[^"]*"/g, '');
    expect(plain((await none.req.get(PAY)).text)).toBe(plain(res.text));
  });

  it('signed out after the host removed the fee: what to do, and no sign-in that would be refused', async () => {
    const { req } = await setup({
      rsvps: cancelled(),
      seed: seed([paid()], 'removed'),
    });
    const res = await req.get(PAY);
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('There is nothing to pay any more.');
    expect(text).toMatch(
      /Message your host, <bdi>Sample Dee<\/bdi>, on Meetup\. Say how and when you paid, and give the code from your payment note, if/,
    );
    expect(text).toMatch(
      /Any refund would come from <bdi>Sample<\/bdi>, the same way you paid\./,
    );
    expect(text).toContain('Open the event on Meetup');
    expect(text).not.toContain('auth/meetup/start');
    expect(text).not.toMatch(HANDLE);
    expect(text).not.toMatch(CODE);
  });

  it('fees hidden for the host: signed out, the address does not exist', async () => {
    const { req } = await setup({
      rsvps: cancelled(),
      seed: seed([paid()]),
      enabledFor: [],
    });
    const res = await req.get(PAY);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('Sample noodle night');
  });

  it('signed in without a payment row: that it was cancelled, no sign-in, and nothing about who paid', async () => {
    const { get, post, store, payments } = await signedIn({
      rsvps: cancelled(),
      seed: seed([paid({ meetupMemberId: '5001', state: 'says_paid' })]),
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain('This event was cancelled');
    expect(res.text).toContain('Did you already pay?');
    expect(res.text).not.toContain('auth/meetup/start');
    expect(res.text).not.toMatch(CODE);
    expect(res.text).not.toMatch(HANDLE);
    const said = await post('said', { slug: SLUG, method: 'venmo' });
    expect(said.status).toBe(409);
    expect(said.text).toContain('This event was cancelled');
    expect(said.text).not.toContain('refund');
    expect(store.sayPaid).not.toHaveBeenCalled();
    expect(store.openPayment).not.toHaveBeenCalled();
    expect(payments).toHaveLength(1);
  });

  it('a cancelled event with no fee, and an event that is gone: 404', async () => {
    const none = await signedIn({ rsvps: cancelled(), seed: { fees: [] } });
    expect((await none.get()).status).toBe(404);
    const gone = await signedIn({
      rsvps: vi.fn().mockRejectedValue(new EventNotFoundError()),
      seed: seed([paid({ state: 'says_paid', settledAt: null })]),
    });
    const res = await gone.get();
    expect(res.status).toBe(404);
    expect(res.text).not.toMatch(CODE);
  });
});

describe('an attendee whose first pay link lapses', () => {
  const TEN_MIN = 10 * 60 * 1000;
  const OTHER_SLUG = 'p4w7nn';
  const OTHER_EVENT = '312000002';
  const OTHER = `/host/pay/${OTHER_SLUG}`;

  async function lapsed() {
    let now = 1_000;
    // Going to both events; the first one's fee is then removed.
    const admitted = new Set([PAY, OTHER]);
    const attendees = vi.fn(async (_id: string, payPath: string) =>
      admitted.has(payPath),
    );
    const app = await signedIn({
      seed: {
        fees: [
          sampleFee({ hostMemberId: DEE }),
          sampleFee({
            id: '2',
            slug: OTHER_SLUG,
            meetupEventId: OTHER_EVENT,
            hostMemberId: DEE,
          }),
        ],
        handles: { [DEE]: SAMPLE_HANDLES },
      },
      rsvps: fakeRsvps({
        [EVENT_ID]: facts('going'),
        [OTHER_EVENT]: facts('going'),
      }),
      attendees,
      now: () => now,
    });
    expect(app.role).toBe('attendee');
    await app.get(OTHER);
    admitted.delete(PAY);
    now += TEN_MIN;
    const sessions = () =>
      [...app.cache.values.keys()].filter((key) =>
        key.startsWith('host-session-'),
      );
    return { ...app, attendees, sessions };
  }

  it('pressing "I\'ve paid" on another event they are going to: sent back to that page to sign in again, nothing written', async () => {
    const { post, req, store, sessions, payments, attendees } = await lapsed();
    const res = await post('said', { slug: OTHER_SLUG, method: 'venmo' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${OTHER}?again=1`);
    expect(setCookie(res, 'host_sid')).toBe('host_sid=');
    expect(sessions()).toEqual([]);
    expect(store.sayPaid).not.toHaveBeenCalled();
    expect(payments.every((p) => p.state === 'unpaid')).toBe(true);
    // Not re-admitted on the way: only the link they signed in from was asked.
    expect(attendees.mock.calls.every(([, path]) => path === PAY)).toBe(true);
    // The page they land on says what happened and offers the sign-in.
    const page = await req.get(res.headers.location);
    expect(page.status).toBe(200);
    expect(squash(page.text)).toContain(
      'You were signed out, and nothing was changed. Sign in again to carry on.',
    );
    expect(page.text).toContain('Sign in with Meetup to see how to pay');
    expect(page.text).not.toMatch(HANDLE);
    // Signing in from there asks about THAT event, and they carry on.
    const again = await signIn(req, OTHER);
    expect(attendees).toHaveBeenLastCalledWith(ME, OTHER);
    expect(again.done.status).toBe(302);
    expect(again.done.headers.location).toBe(OTHER);
    const shown = await req.get(OTHER).set('Cookie', again.sid);
    expect(shown.text).toContain('action="/host/pay/said"');
  });

  it('the same for taking it back', async () => {
    const { post, store } = await lapsed();
    const res = await post('unsay', { slug: OTHER_SLUG });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${OTHER}?again=1`);
    expect(store.unsay).not.toHaveBeenCalled();
  });

  it.each([
    ['no slug', {}],
    ['a slug that is not one', { slug: '../../login' }],
    ['an address', { slug: 'https://evil.example' }],
    ['a longer path', { slug: `${OTHER_SLUG}/x` }],
  ])(
    '%s: the plain 403, and never a redirect built from the form',
    async (_name, body) => {
      const { post, sessions } = await lapsed();
      const res = await post('said', { ...body, method: 'venmo' });
      expect(res.status).toBe(403);
      expect(res.headers.location).toBeUndefined();
      expect(sessions()).toEqual([]);
    },
  );

  it.each([
    '/host/attendee',
    '/host/logout/x',
    '/host/fee',
    '/host/pay',
    '/host/pay/said/x',
    '/host/pay/SAID',
    '/host/recheck',
  ])(
    'a POST to %s carrying a slug gets the plain 403: only the two pay buttons are sent back to a page',
    async (path) => {
      const { req, sid, csrfToken, sessions } = await lapsed();
      const res = await req
        .post(path)
        .set('Cookie', sid)
        .set('Origin', ORIGIN)
        .type('form')
        .send({ _csrf: csrfToken, slug: OTHER_SLUG, method: 'venmo' });
      expect(res.status).toBe(403);
      expect(res.headers.location).toBeUndefined();
      expect(sessions()).toEqual([]);
    },
  );

  it('nor a GET of a pay button address with the slug in its query', async () => {
    const { req, sid } = await lapsed();
    const res = await req
      .get(`/host/pay/said?slug=${OTHER_SLUG}`)
      .set('Cookie', sid);
    expect(res.status).toBe(403);
    expect(res.headers.location).toBeUndefined();
  });

  it('on any other request the session just ends, as before', async () => {
    const { req, sid, sessions } = await lapsed();
    const res = await req.get('/host/attendee').set('Cookie', sid);
    expect(res.status).toBe(403);
    expect(res.headers.location).toBeUndefined();
    expect(sessions()).toEqual([]);
  });
});

describe('the host looking at their own pay page', () => {
  const OWN: HostResolution = { ...HOST };

  it('the owner sees a preview with a sample code, no payment row, and no "I\'ve paid"', async () => {
    const { get, store } = await signedIn({
      who: OWN,
      seed: {
        fees: [sampleFee({ hostMemberId: ME })],
        handles: { [ME]: SAMPLE_HANDLES },
      },
      rsvps: fakeRsvps({
        [EVENT_ID]: eventFacts({
          hosts: [{ meetupMemberId: ME, name: 'Sample Dee' }],
        }),
      }),
      enabledFor: [ME],
    });
    const res = await get();
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('a preview of what people going see');
    expect(text).toContain('1.5GA K7Q2');
    expect(text).toContain('@sample-dee');
    expect(text).toContain(`href="/host/fee?event=${EVENT_ID}"`);
    expect(text).not.toContain('action="/host/pay/said"');
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  it("a co-host sees the terms but not the owner's handles", async () => {
    const { get, post, store } = await signedIn({
      who: OWN,
      rsvps: fakeRsvps({
        [EVENT_ID]: eventFacts({
          hosts: [
            { meetupMemberId: DEE, name: 'Sample Dee' },
            { meetupMemberId: ME, name: 'Sample Kit' },
          ],
        }),
      }),
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain('Your co-host set this fee');
    expect(res.text).not.toMatch(HANDLE);
    expect(res.text).not.toMatch(CODE);
    expect(store.openPayment).not.toHaveBeenCalled();
    expect((await post('said', { slug: SLUG, method: 'venmo' })).status).toBe(
      403,
    );
  });
});
