/**
 * The way back to the paid list after an event (D93, answer A), through the
 * routes: Home's "Needs you", My hosting, and the note on the list itself.
 */
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import { EventRsvpFacts } from '../../../src/lib/fees/rsvpRead.js';
import {
  FeeRouteDeps,
  FeesOnHome,
  HOME_RSVP_DEADLINE_MS,
  feesOnHome,
  paidListLinks,
  registerFeeRoutes,
} from '../../../src/web/host/feeRoutes.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import {
  COHOST_ID,
  EVENT_ID,
  HOST_ID,
  fakeFeeStore,
  fakeRsvps,
  sampleFee,
} from './feeFakes.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';
import { PAID_EVENT, PAID_PAYMENTS } from './paidListWorld.js';

afterEach(closeServers);

const LATER = new Date('2026-12-14T21:00:00Z');
const OVER: EventRsvpFacts = { ...PAID_EVENT, ended: true };
const PAGE = `/fee/paid?event=${EVENT_ID}`;
const LINK = `/host/fee/paid?event=${EVENT_ID}`;
const words = (markup: string) =>
  markup
    .replace(/<(svg|script|style).*?<\/\1>/gs, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');
const needs = (text: string) =>
  words(/<section class="card needs".*?<\/section>/s.exec(text)?.[0] ?? '');
/** The number on Home in the menu; 0 without one. */
const badge = (text: string) =>
  Number(
    /<h1>Hi.*?<p class="muted">\s*(\d+) things? need/s.exec(text)?.[1] ?? 0,
  );
const note = (text: string) =>
  words(/<div data-pl-note.*?<div class="card">/s.exec(text)?.[0] ?? '').trim();

const hostEvent = (over: Partial<HostEvent> = {}): HostEvent => ({
  id: EVENT_ID,
  title: 'Sample noodle night',
  dateTime: '2026-12-11T18:00:00-08:00',
  eventUrl: `https://www.meetup.com/sample-group/events/${EVENT_ID}/`,
  type: 'social',
  counted: true,
  hosts: [{ id: HOST_ID, name: 'Sample Dee' }],
  ...over,
});

async function setup(
  options: {
    who?: HostResolution;
    enabled?: boolean;
    fee?: Parameters<typeof sampleFee>[0] | null;
    event?: EventRsvpFacts;
    rsvps?: FeeRouteDeps['rsvps'];
    now?: Date;
    payments?: typeof PAID_PAYMENTS;
    upcoming?: HostEvent[];
    past?: HostEvent[];
  } = {},
) {
  const fake = fakeFeeStore({
    fees: options.fee === null ? [] : [sampleFee(options.fee)],
    payments: options.payments ?? PAID_PAYMENTS,
  });
  const clock = { now: options.now ?? LATER };
  const deps: FeeRouteDeps = {
    fees: async () => fake.store,
    rsvps: options.rsvps ?? fakeRsvps({ [EVENT_ID]: options.event ?? OVER }),
    names: async () => new Map([['6012', 'Sample Pat']]),
    features: {
      enabled: vi.fn(async () => options.enabled ?? true),
      decide: vi.fn(async () => options.enabled ?? true),
    },
    audit: vi.fn().mockResolvedValue(true),
    origin: 'https://sample.example',
    now: () => clock.now,
  };
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? HOST),
    pages: (router) => {
      registerFeeRoutes(router, deps);
      registerHostPages(router, {
        events: {
          fetchGroupEvents: async ({ status, hostId }) => {
            if (hostId === undefined) {
              return [];
            }
            return status?.includes('PAST')
              ? (options.past ?? [hostEvent()])
              : (options.upcoming ?? []);
          },
          now: () => clock.now,
        },
        fees: (res, hosting) => feesOnHome(deps, res, hosting),
        paidLists: (res) => paidListLinks(deps, res),
      });
    },
  });
  const sid = await signInWithDiscord(req);
  const raw = [...cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
  const get = async (path = '') => {
    const res = await req.get(`/host${path}`).set('Cookie', sid);
    return { status: res.status, text: res.text };
  };
  const post = (path: string, body: Record<string, string>) =>
    req
      .post(`/host${path}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrfToken, event: EVENT_ID, ...body });
  /** Presses "Take it off Home" as the page `text` has it. */
  const takeOff = (text: string) =>
    post('/fee/paid/off-home', {
      seen: /name="seen"\s+value="(\d+)"/.exec(text)?.[1] ?? '',
    });
  return { ...fake, deps, get, post, takeOff, clock };
}

/** The sign-in behind setup needs the real clock; the test goes on with its own. */
async function setupWithRealTimers() {
  vi.useRealTimers();
  const app = await setup();
  vi.useFakeTimers();
  return app;
}

/** A request of the host's, for feesOnHome without a page around it. */
const hostRes = {
  locals: { sid: 'sample', session: { userId: HOST_ID, role: 'host' } },
} as unknown as Response;
const homeOf = (app: Awaited<ReturnType<typeof setup>>) => app.get('');

describe('"Needs you" on Home after an event', () => {
  it('one row for the event, counted once, with the way to the list', async () => {
    const { text } = await homeOf(await setup());
    expect(needs(text)).toContain(
      'Event money 2 say they paid, 3 not paid yet, 1 may need a refund Sample noodle night · Fri, Dec 11 Open paid list',
    );
    expect(text).toContain(`<a class="button" href="${LINK}"`);
    expect(badge(text)).toBe(1);
    expect(words(text)).toContain('1 thing needs you');
  });

  it('a cancelled event is there too, before its day', async () => {
    const { text } = await homeOf(
      await setup({
        event: { ...PAID_EVENT, cancelled: true },
        now: new Date('2026-12-08T20:00:00Z'),
        past: [],
      }),
    );
    expect(needs(text)).toContain(
      'Cancelled: 2 say they paid, 8 people to refund',
    );
  });

  it('a removed fee with people who paid is there, one without is not', async () => {
    const some = await homeOf(await setup({ fee: { state: 'removed' } }));
    expect(needs(some.text)).toContain('may need a refund');
    const none = await homeOf(
      await setup({ fee: { state: 'removed' }, payments: [] }),
    );
    expect(none.text).not.toContain('Event money');
  });

  it('gone when all are settled, after 30 days, and for one still on that nobody says they paid for', async () => {
    const gone = async (options: Parameters<typeof setup>[0]) =>
      (await homeOf(await setup(options))).text.includes('Event money');
    expect(await gone({ now: new Date('2027-01-11T02:00:01Z') })).toBe(false);
    // Still on, and nobody says they paid.
    expect(await gone({ event: PAID_EVENT, payments: [] })).toBe(false);
    expect(
      await gone({
        payments: [],
        event: { ...OVER, rsvps: [] },
      }),
    ).toBe(false);
  });

  it('never for a co-host, someone who no longer hosts it, or with the switch Off', async () => {
    for (const options of [
      { fee: { hostMemberId: COHOST_ID } },
      { event: { ...OVER, hosts: [] } },
      { enabled: false },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup(options);
      // eslint-disable-next-line no-await-in-loop
      const pages = [await app.get(''), await app.get('/history')];
      expect(pages[0].text).not.toContain('Event money');
      expect(badge(pages[0].text)).toBe(0);
    }
    const off = await setup({ enabled: false });
    expect((await off.get('')).text).not.toContain('/fee');
    expect((await off.get('/history')).text).not.toContain('/fee');
    expect(off.store.feesToSettle).not.toHaveBeenCalled();
  });

  it('Meetup down: Home loads with what is stored; the store down: Home loads without it', async () => {
    const rsvps = vi.fn(async () => {
      throw new Error('meetup down');
    });
    const { status, text } = await homeOf(await setup({ rsvps }));
    expect(status).toBe(200);
    expect(needs(text)).toContain('2 say they paid Your event · Fri, Dec 11');
    expect(needs(text)).not.toContain('not paid yet');

    const app = await setup();
    app.deps.fees = async () => {
      throw new Error('postgres down');
    };
    const down = await app.get('');
    expect(down.status).toBe(200);
    expect(down.text).not.toContain('Event money');
    expect((await app.get('/history')).status).toBe(200);
  });

  it('Meetup never answers: Home waits 3 seconds, then shows what is stored', async () => {
    const app = await setup({ rsvps: () => new Promise(() => {}) });
    vi.useFakeTimers();
    try {
      let home: FeesOnHome | undefined;
      const done = feesOnHome(app.deps, hostRes, []).then((answer) => {
        home = answer;
      });
      await vi.advanceTimersByTimeAsync(HOME_RSVP_DEADLINE_MS - 1);
      expect(home).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(HOME_RSVP_DEADLINE_MS).toBe(3_000);
      expect(home?.rows.map((row) => words(row.value)).join()).toContain(
        '2 say they paid',
      );
      await done;
    } finally {
      vi.useRealTimers();
    }
  });

  it('who paid for one fee cannot be read: says so, which hides "All caught up"', async () => {
    const settled = { payments: [], event: { ...OVER, rsvps: [] } };
    const known = await setup(settled);
    expect(await feesOnHome(known.deps, hostRes, [])).toMatchObject({
      rows: [],
      read: true,
    });
    const app = await setup(settled);
    app.store.paymentsOf.mockRejectedValue(new Error('postgres down'));
    expect(await feesOnHome(app.deps, hostRes, [])).toMatchObject({
      rows: [],
      read: false,
    });
    expect((await homeOf(app)).status).toBe(200);
  });

  it('less time left on the page: it waits only for that, and still shows what is stored', async () => {
    const app = await setup({ rsvps: () => new Promise(() => {}) });
    vi.useFakeTimers();
    try {
      for (const [left, waits] of [
        [2_000, 2_000],
        // Nothing left: half a second for our own store, none for Meetup.
        [-5_000, 500],
      ]) {
        let home: FeesOnHome | undefined;
        const done = feesOnHome(app.deps, hostRes, [], left).then((answer) => {
          home = answer;
        });
        // eslint-disable-next-line no-await-in-loop
        await vi.advanceTimersByTimeAsync(waits);
        expect(home?.rows).toHaveLength(1);
        // eslint-disable-next-line no-await-in-loop
        await done;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('our own store never answers: given up at the limit, and "not read"', async () => {
    const never = () => new Promise<never>(() => {});
    vi.useFakeTimers();
    try {
      for (const slow of ['store', 'one fee'] as const) {
        // eslint-disable-next-line no-await-in-loop
        const app = await setupWithRealTimers();
        if (slow === 'store') {
          app.deps.fees = never;
        } else {
          app.store.paymentsOf.mockImplementation(never);
        }
        let home: FeesOnHome | undefined;
        const done = feesOnHome(app.deps, hostRes, [hostEvent()], 1_000).then(
          (answer) => {
            home = answer;
          },
        );
        // eslint-disable-next-line no-await-in-loop
        await vi.advanceTimersByTimeAsync(1_000);
        expect(home).toMatchObject({ rows: [], read: false });
        // The fee itself is known when only who paid is not.
        expect(words(String(home?.line(hostEvent()) || ''))).toEqual(
          slow === 'store' ? '' : expect.stringContaining('$15 fee'),
        );
        // eslint-disable-next-line no-await-in-loop
        await done;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('Meetup down and nothing stored to show: that is not "nothing waits"', async () => {
    const rsvps = vi.fn(async () => {
      throw new Error('meetup down');
    });
    const now = new Date('2026-12-07T21:00:00Z');
    const app = await setup({ rsvps, now, payments: [] });
    // Before the event it may have been cancelled: we cannot tell.
    expect(await feesOnHome(app.deps, hostRes, [])).toMatchObject({
      rows: [],
      read: false,
    });
    // Taken off Home by the host: that is known without Meetup.
    const off = await setup({
      rsvps,
      payments: [],
      fee: { offHomeAt: LATER },
    });
    expect(await feesOnHome(off.deps, hostRes, [])).toMatchObject({
      rows: [],
      read: true,
    });
  });

  it('a check-in-only or a first-time sign-in gets nothing, and no fee is read', async () => {
    const app = await setup();
    for (const role of ['leader', 'member', 'attendee']) {
      const res = {
        locals: { sid: 'sample', session: { userId: HOST_ID, role } },
      } as unknown as Response;
      // eslint-disable-next-line no-await-in-loop
      expect(await feesOnHome(app.deps, res, [hostEvent()])).toBeUndefined();
      // eslint-disable-next-line no-await-in-loop
      expect((await paidListLinks(app.deps, res)).size).toBe(0);
    }
    expect(app.store.feesToSettle).not.toHaveBeenCalled();
    expect(app.store.feesForEvents).not.toHaveBeenCalled();
  });

  it('a name is text, never markup', async () => {
    const { text } = await homeOf(
      await setup({ event: { ...OVER, title: '<img src=x>night' } }),
    );
    expect(text).not.toContain('<img src=x>');
  });
});

describe('before the event, on Home', () => {
  const upcoming = [hostEvent()];
  const now = new Date('2026-12-07T21:00:00Z');

  it('says how many paid, and "2 say they paid" beside it and in "Needs you"', async () => {
    const { text } = await homeOf(
      await setup({ upcoming, now, event: PAID_EVENT }),
    );
    expect(words(text)).toContain('$15 fee · 7 of 12 paid 2 say they paid');
    expect(needs(text)).toContain(
      'Event money 2 people say they paid for Sample noodle night Check your Venmo or bank, then tick them off Check',
    );
    expect(badge(text)).toBe(1);
  });

  it('nobody says so: no row', async () => {
    const { text } = await homeOf(
      await setup({ upcoming, now, event: PAID_EVENT, payments: [] }),
    );
    expect(words(text)).toContain('$15 fee · 0 of 12 paid');
    expect(text).not.toContain('Event money');
  });

  it('Meetup down: only what is stored', async () => {
    const rsvps = vi.fn(async () => {
      throw new Error('meetup down');
    });
    const { text } = await homeOf(await setup({ upcoming, now, rsvps }));
    expect(words(text)).toContain('$15 fee · 8 paid 2 say they paid');
  });

  it("a co-host sees no counts of another host's fee", async () => {
    const { text } = await homeOf(
      await setup({
        upcoming,
        now,
        event: PAID_EVENT,
        fee: { hostMemberId: COHOST_ID },
      }),
    );
    expect(words(text)).toContain('$15 fee Set by your co-host');
    expect(words(text)).not.toContain('paid');
  });

  it('a removed fee people paid for keeps its link, on Home and on the fee page', async () => {
    const removed = { state: 'removed' as const };
    const app = await setup({ upcoming, now, event: PAID_EVENT, fee: removed });
    const { text } = await app.get('');
    expect(words(text)).toContain('Fee removed Paid list Add a fee');
    expect(text).toContain(LINK);
    const page = await app.get(`/fee?event=${EVENT_ID}`);
    expect(words(page.text)).toContain('You removed the fee for this event.');
    expect(page.text).toContain(LINK);

    const none = await setup({
      upcoming,
      now,
      event: PAID_EVENT,
      fee: removed,
      payments: [],
    });
    expect((await none.get('')).text).not.toContain(LINK);
    expect((await none.get(`/fee?event=${EVENT_ID}`)).text).not.toContain(LINK);
  });

  it('an event moved on Meetup: its new day is kept for the 90 days', async () => {
    const startsAt = new Date('2026-12-20T02:00:00Z');
    const app = await setup({
      upcoming,
      now,
      event: { ...PAID_EVENT, startsAt },
    });
    await app.get('');
    expect(app.fees.get('1')?.eventStart).toEqual(startsAt);
  });
});

describe('My hosting', () => {
  it('links to the list under the event, until the site deletes it', async () => {
    const app = await setup();
    const { text } = await app.get('/history');
    expect(text).toContain(`href="${LINK}"`);
    expect(text.match(/>Paid list</g)).toHaveLength(1);
    app.clock.now = new Date('2027-03-12T02:00:01Z');
    expect((await app.get('/history?year=2026')).text).not.toContain(LINK);
  });

  it('our own store never answers: no links after 3 seconds, and the page goes on', async () => {
    const app = await setup();
    app.deps.fees = () => new Promise(() => {});
    vi.useFakeTimers();
    try {
      let links: ReadonlySet<string> | undefined;
      const done = paidListLinks(app.deps, hostRes).then((answer) => {
        links = answer;
      });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(links).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(links).toEqual(new Set());
      await done;
    } finally {
      vi.useRealTimers();
    }
  });

  it('settled or taken off Home, the link stays; reads no RSVPs', async () => {
    const rsvps = fakeRsvps({ [EVENT_ID]: OVER });
    const app = await setup({ rsvps, fee: { offHomeAt: LATER } });
    expect((await app.get('/history')).text).toContain(LINK);
    expect(rsvps).not.toHaveBeenCalled();
  });

  it("no link for a co-host's fee, or a removed one nobody paid", async () => {
    const theirs = await setup({ fee: { hostMemberId: COHOST_ID } });
    expect((await theirs.get('/history')).text).not.toContain(LINK);
    const none = await setup({ fee: { state: 'removed' }, payments: [] });
    expect((await none.get('/history')).text).not.toContain(LINK);
  });
});

describe('the note on the list, and "Take it off Home"', () => {
  it('says when it leaves Home, and says nothing before the event is over', async () => {
    const { get } = await setup();
    const { text } = await get(PAGE);
    expect(note(text)).toBe(
      'This event is over. It stays on your Home until everyone is settled, or until Jan 10 . Take it off Home',
    );
    const on = await setup({ event: PAID_EVENT });
    expect(note((await on.get(PAGE)).text)).toBe('');
  });

  it('pressed: off Home, the list still opens from My hosting', async () => {
    const app = await setup();
    const res = await app.takeOff((await app.get(PAGE)).text);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(LINK);
    expect(note((await app.get(PAGE)).text)).toBe(
      'This event is off your Home now. You can still open this list from My hosting until Mar 11 .',
    );
    const home = await app.get('');
    expect(home.text).not.toContain('Event money');
    expect(badge(home.text)).toBe(0);
    expect((await app.get('/history')).text).toContain(LINK);
    // No money changed, so nothing joins the trail.
    expect(app.trail).toEqual([]);
  });

  it('someone says they paid after the page was opened: it is still on Home', async () => {
    const app = await setup();
    const { text } = await app.get(PAGE);
    const ivy = app.payments.find((p) => p.meetupMemberId === '6010');
    Object.assign(ivy ?? {}, { saidAt: new Date(LATER.getTime() + 60_000) });
    app.clock.now = new Date(LATER.getTime() + 120_000);
    await app.takeOff(text);
    expect((await app.get('')).text).toContain('Event money');
  });

  it('a time that is not one, or is to come, counts as now', async () => {
    for (const seen of ['', 'x', '99999999999999']) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup();
      // eslint-disable-next-line no-await-in-loop
      await app.post('/fee/paid/off-home', { seen });
      expect(app.fees.get('1')?.offHomeAt).toEqual(LATER);
    }
  });

  it('everyone settled: says so, with no button', async () => {
    const { get } = await setup({
      payments: [],
      event: { ...OVER, rsvps: [] },
    });
    expect(note((await get(PAGE)).text)).toBe(
      'Everyone is settled. This event is off your Home now. You can still open this list from My hosting until Mar 11 .',
    );
  });

  it('a cancelled event is not in My hosting, so it never says it is', async () => {
    const app = await setup({ event: { ...PAID_EVENT, cancelled: true } });
    const { text } = await app.get(PAGE);
    expect(note(text)).toBe(
      'This event stays on your Home until everyone is settled, or until Jan 10 . ' +
        'After that nothing links to this list, because My hosting leaves out cancelled events. Take it off Home',
    );
    await app.takeOff(text);
    expect(note((await app.get(PAGE)).text)).toBe(
      'This event is off your Home now. Save the address of this page if you still need the list. The site deletes it on Mar 11 .',
    );
  });

  it('an answer to a press carries the new note beside the new list', async () => {
    const paid = PAID_PAYMENTS.filter((p) => p.meetupMemberId === '6010');
    const event = {
      ...OVER,
      rsvps: OVER.rsvps.filter((r) => r.meetupMemberId === '6010'),
    };
    const app = await setup({ payments: paid, event });
    const res = await app
      .post('/fee/paid/tick', {
        member: '6010',
        action: 'confirm',
        expect: 'says_paid',
        amount: '1500',
        people: '1',
        version: '0',
      })
      .set('Accept', 'application/json');
    const { list } = res.body as { list: string };
    expect(words(list)).toContain('Everyone is settled.');
    expect(list).toContain('data-pl-note');
  });

  it('refused for a co-host, a host of another event, a member, and with the switch Off', async () => {
    const member: HostResolution = {
      kind: 'member',
      meetupMemberId: HOST_ID,
      discordUserId: DISCORD_USER.id,
      staffRoles: [],
    };
    for (const [options, status] of [
      [{ fee: { hostMemberId: COHOST_ID } }, 404],
      [{ event: { ...OVER, hosts: [] } }, 404],
      [{ enabled: false }, 404],
      [{ who: member }, 403],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup(options as never);
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post('/fee/paid/off-home', {
        seen: String(LATER.getTime()),
      });
      expect(res.status).toBe(status);
      expect(app.fees.get('1')?.offHomeAt ?? null).toBeNull();
    }
  });

  it('before the event is over there is nothing to take off', async () => {
    const app = await setup({ event: PAID_EVENT });
    const res = await app.post('/fee/paid/off-home', { seen: '1' });
    expect(res.status).toBe(303);
    expect(app.store.takeOffHome).not.toHaveBeenCalled();
  });
});
