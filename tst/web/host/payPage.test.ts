import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { payLink } from '../../../src/lib/fees/payLinks.js';
import type { EventRsvpFacts } from '../../../src/lib/fees/rsvpRead.js';
import type { FeePayment } from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import {
  PayRouteDeps,
  registerPayActions,
  registerPayPage,
} from '../../../src/web/host/payRoutes.js';
import { FixedWindowLimiter } from '../../../src/web/rateLimit.js';
import { LoopbackClient } from '../../setup/loopbackServer.js';
import {
  EVENT_ID,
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
    limiter?: FixedWindowLimiter;
  } = {},
) {
  const fake = fakeFeeStore(
    options.seed ?? {
      fees: [sampleFee({ hostMemberId: DEE })],
      handles: { [DEE]: { ...SAMPLE_HANDLES, cashapp: 'samplecash' } },
    },
  );
  const on = options.enabledFor ?? [DEE];
  const enabled = vi.fn(async (_key: string, who: { meetupMemberId: string }) =>
    on.includes(who.meetupMemberId),
  );
  const rsvps =
    options.rsvps ?? fakeRsvps({ [EVENT_ID]: facts(options.me ?? 'going') });
  const deps: PayRouteDeps = {
    fees: async () => fake.store,
    rsvps,
    features: { enabled },
    limiter: options.limiter,
  };
  const app = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? NOT_LINKED),
    attendees: async () => true,
    publicPages: (router, tools) => registerPayPage(router, tools, deps),
    pages: (router) => registerPayActions(router, deps),
  });
  return { ...fake, ...app, deps, rsvps, enabled };
}

/** A Meetup sign-in from the pay link, as the page's button starts it. */
async function signIn(req: LoopbackClient) {
  const start = await req.get(
    `/host/auth/meetup/start?next=${encodeURIComponent(PAY)}`,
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
  const post = (path: string, body: Record<string, string>, csrf = true) =>
    app.req
      .post(`/host/pay/${path}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send(csrf ? { _csrf: csrfToken, ...body } : body);
  return { ...app, done, sid, role, get, post };
}

/** One space for any run of whitespace, and none before a tag's close. */
const squash = (text: string) => text.replace(/\s+/g, ' ').replace(/ >/g, '>');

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

  it('handles the host has deleted: says the host has not added a way to pay', async () => {
    const { get } = await signedIn({
      seed: { fees: [sampleFee({ hostMemberId: DEE })] },
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain('has not added a way to pay yet');
    expect(res.text).not.toContain("I've paid");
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

describe("I've paid, and taking it back", () => {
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
    expect(after).toContain('You said you paid on Dec 6');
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

  it('only ever their own row: the member id comes from the session, not the form', async () => {
    const { get, post, store } = await signedIn();
    await get();
    await post('said', {
      slug: SLUG,
      method: 'venmo',
      meetupMemberId: '5001',
      member: '5001',
    });
    expect(store.sayPaid).toHaveBeenCalledWith('1', ME, 'venmo');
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
