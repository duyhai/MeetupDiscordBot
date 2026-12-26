import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { payView } from '../../../src/lib/fees/payView.js';
import type {
  EventFee,
  FeePayment,
} from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import { payPageBody } from '../../../src/web/host/payPage.js';
import {
  PayRouteDeps,
  registerPayActions,
  registerPayPage,
} from '../../../src/web/host/payRoutes.js';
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
  ORIGIN,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
} from './hostHarness.js';
import { payment } from './paidListWorld.js';

/** While the host whose payment details a fee uses can't settle it. */
const ANN = '5001';
const at = (day: string) => new Date(`2026-12-${day}T20:00:00Z`);
const PAID = {
  state: 'paid',
  method: 'venmo',
  amountCents: 1500,
  saidAt: at('03'),
  settledAt: at('04'),
} as const;
const REFUNDED = { ...PAID, state: 'refunded', refundedAt: at('06') } as const;
type Row =
  | 'none'
  | 'opened'
  | 'said'
  | 'paid'
  | 'refunded'
  | 'missing'
  | 'later missing';
const ROWS: Record<Row, Partial<FeePayment> | undefined> = {
  none: undefined,
  opened: {},
  said: { ...PAID, state: 'says_paid', settledAt: null },
  paid: PAID,
  refunded: REFUNDED,
  missing: { notReceivedAt: at('05') },
  'later missing': { ...REFUNDED, notReceivedAt: at('07') },
};
const SITUATIONS = [
  'going',
  'left',
  'waitlist',
  'cancelled',
  'closed',
  'removed',
  'cancelled, removed',
] as const;
type Situation = (typeof SITUATIONS)[number];
type CannotSettle = (id: string) => Promise<boolean>;

const LEADERS =
  'href="https://www.meetup.com/1-5genasians/members/?op=leaders"';
const HANDLE = /sample-?dee|dee@sample|venmo\.com|paypal\.me/i;
const OTHER_HANDLE = /samplecash/i;
const TO_HOST =
  /(message|ask|refunds? (come|you)|from) (your host|the host|dee)\b/i;

async function world(
  situation: Situation,
  row: Row,
  options: {
    viewer?: string;
    hostCannotSettle?: CannotSettle;
    covers?: string;
    cashapp?: string;
    refundLine?: EventFee['refundLine'];
  } = {},
) {
  const status = { going: 'going', closed: 'going', waitlist: 'waitlist' }[
    situation as string
  ] as 'going' | 'waitlist' | undefined;
  const stored = ROWS[row];
  const mine = stored ? payment(ANN, stored) : undefined;
  const hostCannotSettle = vi.fn(
    options.hostCannotSettle ?? (async (id: string) => id === HOST_ID),
  );
  const handlesOf = vi.fn(async () => ({
    ...SAMPLE_HANDLES,
    cashapp: options.cashapp ?? 'samplecash',
  }));
  const now = new Date(
    EVENT_START.getTime() + (situation === 'closed' ? 15 : -2) * 86_400_000,
  );
  const { viewer = ANN } = options;
  const view = await payView(
    {
      fees: {
        feeBySlug: async () =>
          sampleFee({
            state: situation.includes('removed') ? 'removed' : 'active',
            refundLine: options.refundLine ?? 'until-pay-by',
            covers: options.covers ?? 'Hot pot and drinks',
          }),
        handlesOf,
        openPayment: async () => mine ?? payment(ANN, {}),
        paymentOf: async (_fee, id) => {
          return id === ANN ? mine : undefined;
        },
      },
      rsvps: async () =>
        fakeRsvps({
          [EVENT_ID]: eventFacts({
            cancelled: situation.includes('cancelled'),
            rsvps: status
              ? [{ meetupMemberId: ANN, name: 'Sample Ann', status, guests: 0 }]
              : [],
            hosts: [
              { meetupMemberId: HOST_ID, name: 'Dee Sample' },
              { meetupMemberId: COHOST_ID, name: 'Kit Sample' },
            ],
          }),
        })(EVENT_ID),
      visible: async () => true,
      hostCannotSettle,
      now: () => now.getTime(),
    },
    SLUG,
    viewer === 'nobody'
      ? undefined
      : { meetupMemberId: viewer, leadership: false },
  );
  if (view.kind === 'not-found') {
    throw new Error('no page');
  }
  const page = payPageBody({ slug: SLUG, view, now }).value;
  const text = page
    .replace(/<\/?(bdi|a|b|i|u|span)\b[^>]*>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ');
  return { view, page, text, hostCannotSettle, handlesOf };
}

const each = (Object.keys(ROWS) as Row[]).flatMap((row) =>
  SITUATIONS.map((situation) => [situation, row] as const),
);

describe("the pay page when the host can't settle the fee", () => {
  it.each(each)(
    '%s, %s: no way to pay, and the organizers instead of the host',
    async (s, row) => {
      for (const viewer of [ANN, 'nobody', COHOST_ID, '5999']) {
        for (const refundLine of [
          'until-pay-by',
          'none',
          'case-by-case',
        ] as const) {
          // eslint-disable-next-line no-await-in-loop
          const seen = await world(s, row, { viewer, refundLine });
          expect(seen.page).not.toMatch(HANDLE);
          expect(seen.page).not.toContain('data-copy-from');
          expect(seen.page).not.toMatch(OTHER_HANDLE);
          expect(seen.text).not.toMatch(TO_HOST);
          expect(seen.text).not.toContain('show where and how to pay');
          expect(seen.text).not.toContain('has not added a way to pay');
          expect(seen.hostCannotSettle.mock.calls.length).toBeLessThanOrEqual(
            1,
          );
        }
      }
    },
  );

  it.each(each.filter(([, row]) => row !== 'none'))(
    '%s, %s: their code stays wherever it was',
    async (s, row) => {
      const before = await world(s, row, {
        hostCannotSettle: async () => false,
      });
      const now = await world(s, row);
      if (before.text.includes('1.5GA K7Q2')) {
        expect(now.text).toContain('1.5GA K7Q2');
      }
    },
  );

  it('going, not paid: cannot pay here, who to message and where', async () => {
    const { page, text } = await world('going', 'none');
    expect(text).toContain("You can't pay here right now");
    expect(text).toContain(
      "Message the group's organizers on Meetup about the fee.",
    );
    expect(page).toContain(LEADERS);
    expect(text).toContain('1.5GA K7Q2');
    expect(text).toContain('Already paid?');
    // Every way this fee takes, by name only.
    for (const name of ['Venmo', 'PayPal', 'Zelle']) {
      expect(text).toContain(`I've paid with ${name}`);
    }
    expect(text).not.toContain('Cash App');
    expect(text).not.toContain('to Dee Sample');
  });

  it.each([
    ['said', 'You said you paid with Venmo on Dec 3', 'Undo'],
    ['paid', 'Paid. Dee ticked you off on Dec 4', 'Nothing else to do.'],
    ['missing', 'Dee did not get your payment yet', "I've paid with Venmo"],
    ['refunded', 'Refunded on Dec 6', "I've paid with Venmo"],
    ['later missing', 'did not get your later payment', "I've paid with Venmo"],
  ] as const)('going, %s: what is noted stays', async (row, line, button) => {
    const { text } = await world('going', row);
    expect(text).toContain(line);
    expect(text).toContain(button);
    expect(text).toContain("the group's organizers");
    expect(text.includes("You can't pay here right now")).toBe(
      !['said', 'paid'].includes(row),
    );
  });

  it.each([
    ['left', 'paid'],
    ['left', 'said'],
    ['waitlist', 'paid'],
    ['cancelled', 'said'],
    ['cancelled', 'paid'],
  ] as const)('%s, %s: the organizers, about a refund', async (s, row) => {
    const { page, text } = await world(s, row);
    expect(text).toContain("the group's organizers");
    expect(text).toContain('say how and when you paid, and give your code');
    expect(page).toContain(LEADERS);
  });

  it('cancelled, signed out: the organizers, and no promise', async () => {
    const open = await world('cancelled', 'paid', { viewer: 'nobody' });
    expect(open.text).toContain(
      "Then ask the group's organizers about a refund.",
    );
    const gone = await world('cancelled, removed', 'paid', {
      viewer: 'nobody',
    });
    expect(gone.text).toContain("Message the group's organizers on Meetup.");
    expect(gone.text).not.toContain('Any refund would come');
    expect(gone.page).toContain(LEADERS);
  });

  it.each([ANN, 'nobody'])(
    'the fee removed, seen by %s: the organizers',
    async (viewer) => {
      const { page, text } = await world('removed', 'paid', { viewer });
      expect(text).toContain('This event has no fee any more');
      expect(text).toContain(
        "If you already paid, message the group's organizers on Meetup about it.",
      );
      expect(page).toContain(LEADERS);
    },
  );

  it('signed out, not cancelled: the same page, and no look-up', async () => {
    const now = await world('going', 'none', { viewer: 'nobody' });
    const before = await world('going', 'none', {
      viewer: 'nobody',
      hostCannotSettle: async () => false,
    });
    expect(now.page).toBe(before.page);
    expect(now.hostCannotSettle).not.toHaveBeenCalled();
  });

  it('a co-host sees that nobody can pay here; the host sees no details', async () => {
    const cohost = await world('going', 'none', { viewer: COHOST_ID });
    expect(cohost.text).toContain('Your co-host set this fee');
    expect(cohost.text).toContain("People going can't pay here right now.");
    const own = await world('going', 'none', { viewer: HOST_ID });
    expect(own.view.kind).toBe('unavailable');
    expect(own.page).not.toMatch(HANDLE);
  });

  it.each([
    [ANN, 'Dinner. Venmo @Sample-Dee'],
    [ANN, 'food, pay S A M P L E D E E'],
    [ANN, 'food (DEE @ sample . example)'],
    // Saved, but not ticked for this fee.
    [ANN, 'food, cash app $sample_cash'],
    [COHOST_ID, 'Dinner. Venmo sample\u2013dee'],
  ])(
    'seen by %s, a saved detail in "%s": what it covers is left out',
    async (viewer, covers) => {
      const held = await world('going', 'opened', { viewer, covers });
      expect(held.text).not.toContain('Covers');
      expect(held.view).toMatchObject({ fee: { covers: '' } });
      // toMatchObject would take any handles for {}.
      expect((held.view as { handles?: unknown }).handles).toEqual({});
      expect(held.page).not.toContain(covers.slice(0, 6));
      const usual = await world('going', 'opened', {
        viewer,
        covers,
        hostCannotSettle: async () => false,
      });
      expect(usual.view).toMatchObject({ fee: { covers } });
    },
  );

  it('what it covers stays without a detail in it', async () => {
    for (const viewer of [ANN, COHOST_ID]) {
      // eslint-disable-next-line no-await-in-loop
      const { text } = await world('going', 'opened', { viewer });
      expect(text).toContain('Covers: Hot pot and drinks.');
    }
    // A saved detail of dashes alone has nothing to look for.
    const dashes = await world('going', 'opened', { cashapp: '-----' });
    expect(dashes.text).toContain('Covers: Hot pot and drinks.');
  });

  it.each(['going', 'closed', 'left', 'cancelled', 'removed'] as const)(
    '%s, and it cannot be told: try again, no details',
    async (s) => {
      const { view, text, page, handlesOf } = await world(s, 'paid', {
        hostCannotSettle: async () => {
          throw new Error('postgres down');
        },
      });
      expect(view).toEqual({ kind: 'unavailable', cannotOpen: true });
      expect(text).toContain("We can't open this page right now");
      expect(text).not.toMatch(/RSVP/);
      expect(text).toContain('Please try again in a few minutes.');
      expect(page).not.toMatch(HANDLE);
      expect(handlesOf).not.toHaveBeenCalled();
    },
  );

  it.each(each)(
    "%s, %s: only a co-host can't: nothing changes",
    async (s, row) => {
      const other = await world(s, row, {
        hostCannotSettle: async (id) => id === COHOST_ID,
      });
      const nobody = await world(s, row, {
        hostCannotSettle: async () => false,
      });
      expect(other.page).toBe(nobody.page);
      expect(other.hostCannotSettle).toHaveBeenCalledWith(HOST_ID);
    },
  );
});

describe("the pay routes when the host can't settle the fee", () => {
  afterEach(closeServers);

  async function app(over: { payments?: FeePayment[]; now?: number } = {}) {
    const fake = fakeFeeStore({
      fees: [sampleFee()],
      handles: { [HOST_ID]: SAMPLE_HANDLES },
      payments: over.payments,
    });
    const hostCannotSettle = vi.fn(async () => true);
    const deps: PayRouteDeps = {
      fees: async () => fake.store,
      rsvps: fakeRsvps(),
      features: { decide: async () => true },
      hostCannotSettle,
      now: () => over.now ?? NOW.getTime(),
    };
    const outside: HostResolution = { kind: 'refused', reason: 'not-linked' };
    const made = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(outside),
      attendees: async () => true,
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
      publicPages: (router, tools) => registerPayPage(router, tools, deps),
      pages: (router) => registerPayActions(router, deps),
    });
    const start = await made.req.get(
      `/host/auth/meetup/start?next=${encodeURIComponent(`/host/pay/${SLUG}`)}`,
    );
    const state = locationOf(start).searchParams.get('state') ?? '';
    const done = await made.req
      .get(`/host/auth/meetup/complete?state=${state}&code=m`)
      .set(
        'Cookie',
        `${setCookie(start, 'host_oauth_meetup')}; ${setCookie(start, 'host_next')}`,
      );
    const sid = setCookie(done, 'host_sid') ?? '';
    const page = async () =>
      (await made.req.get(`/host/pay/${SLUG}`).set('Cookie', sid)).text;
    const csrf = /name="_csrf" value="([^"]+)"/.exec(await page())?.[1] ?? '';
    const post = (path: 'said' | 'unsay', body: Record<string, string> = {}) =>
      made.req
        .post(`/host/pay/${path}`)
        .set('Cookie', sid)
        .set('Origin', ORIGIN)
        .type('form')
        .send({ _csrf: csrf, slug: SLUG, ...body });
    return { ...fake, page, post, hostCannotSettle };
  }

  it('"I\'ve paid" and Undo work, one look-up each, and no copy script', async () => {
    const { page, post, payments, hostCannotSettle } = await app();
    const first = await page();
    expect(first).toContain("I've paid with Zelle".replace("'", '&#39;'));
    expect(first).not.toContain('data-copy-from');
    hostCannotSettle.mockClear();
    const said = await post('said', { method: 'zelle', amount: '1500' });
    expect(said.status).toBe(303);
    expect(hostCannotSettle).toHaveBeenCalledTimes(1);
    expect(payments[0]).toMatchObject({ state: 'says_paid', method: 'zelle' });
    expect(await page()).toContain('You said you paid with Zelle');
    expect((await post('unsay')).status).toBe(303);
    expect(payments[0].state).toBe('unpaid');
  });

  it('it cannot be told: one plain log line, 503 and nothing changed', async () => {
    const { page, post, payments, hostCannotSettle } = await app();
    await page();
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      hostCannotSettle.mockRejectedValue(new Error('secret reason 4242'));
      expect((await page()).replace(/&#39;/g, "'")).toContain(
        "We can't open this page right now",
      );
      const logged = JSON.stringify(out.mock.calls);
      expect(logged.split('Pay page check failed')).toHaveLength(2);
      expect(logged).not.toMatch(/secret reason|4242|5001/);
      const res = await post('said', { method: 'venmo', amount: '1500' });
      expect(res.status).toBe(503);
      expect(res.text.replace(/&#39;/g, "'")).toContain(
        "We can't open this page right now. Please try again in a few minutes. Nothing was changed.",
      );
      expect(payments[0].state).toBe('unpaid');
    } finally {
      out.mockRestore();
    }
  });

  it('a way this fee does not take is refused', async () => {
    const { post, payments } = await app();
    const res = await post('said', { method: 'cashapp', amount: '1500' });
    expect(res.status).toBe(422);
    expect(payments[0].state).toBe('unpaid');
  });

  it('long over: the refusal names the organizers', async () => {
    const { post } = await app({
      now: EVENT_START.getTime() + 15 * 86_400_000,
    });
    const res = await post('said', { method: 'venmo', amount: '1500' });
    expect(res.status).toBe(409);
    expect(res.text.replace(/&#39;/g, "'")).toContain(
      "Message the group's organizers on Meetup about the fee.",
    );
    expect(res.text).not.toContain('your host');
  });
});
