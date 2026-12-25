/* eslint-disable no-await-in-loop -- one case after another */
/**
 * Check-in and event fees on one Home and one My hosting, through the real
 * pages: each shows by its own switch, and neither waits for, hides or
 * delays the other. Invented people and events.
 */
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CheckinEntryDeps } from '../../../src/lib/checkin/entry.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import {
  FeeRouteDeps,
  feesOnHome,
  paidListLinks,
} from '../../../src/web/host/feeRoutes.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import {
  DAY,
  EVENT_ID as TODAY,
  HOUR,
  MID_MARKS,
  START,
  sampleEvent,
} from './checkinFakes.js';
import {
  EVENT_ID as OVER,
  HOST_ID,
  eventFacts,
  fakeFeeStore,
  fakeRsvps,
  sampleFee,
} from './feeFakes.js';
import {
  HOST,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';
import { PAID_EVENT, PAID_PAYMENTS } from './paidListWorld.js';

afterEach(closeServers);
afterEach(() => vi.useRealTimers());

const never = () => new Promise<never>(() => undefined);
const down = async () => Promise.reject(new Error('down'));
/** Half an hour before today's event; the one with money left was two days ago. */
const NOW = new Date(START.getTime() - HOUR / 2);
const BEFORE = new Date(START.getTime() - 2 * DAY);
const listed = (over: Partial<HostEvent> = {}): HostEvent => ({
  id: TODAY,
  title: 'Sample Dumpling Night',
  dateTime: START.toISOString(),
  eventUrl: 'https://www.meetup.com/sample-group/events/900/',
  type: 'food',
  counted: true,
  hosts: [{ id: HOST_ID, name: 'Sample Dee' }],
  ...over,
});
const past = () =>
  listed({
    id: OVER,
    title: 'Sample noodle night',
    dateTime: BEFORE.toISOString(),
  });

async function open(
  options: {
    path?: string;
    checkinOn?: boolean;
    feesOn?: boolean;
    /** Neither is given to the pages, as before they existed. */
    bare?: boolean;
    checkin?: Partial<CheckinEntryDeps>;
    fees?: Partial<FeeRouteDeps>;
    /** Their own upcoming events; at once unless given. */
    upcoming?: () => Promise<HostEvent[]>;
    /** How long the menu's question to the check-in switch took. */
    askedMs?: number;
    /** Called when the page is asked for, once signed in. */
    before?: () => void;
  } = {},
) {
  const { store } = fakeFeeStore({
    fees: [
      sampleFee({ eventStart: BEFORE }),
      sampleFee({
        id: '2',
        slug: 'b7c4np',
        meetupEventId: TODAY,
        eventStart: START,
      }),
    ],
    payments: PAID_PAYMENTS,
  });
  const fees: FeeRouteDeps = {
    fees: async () => store,
    rsvps: fakeRsvps({
      [OVER]: { ...PAID_EVENT, startsAt: BEFORE, ended: true },
      [TODAY]: eventFacts({ title: 'Sample Dumpling Night', startsAt: START }),
    }),
    names: async () => new Map(),
    features: {
      enabled: async () => options.feesOn ?? true,
      decide: async () => options.feesOn ?? true,
    },
    audit: async () => true,
    origin: 'https://sample.example',
    now: () => NOW,
    ...options.fees,
  };
  const checkin: CheckinEntryDeps = {
    features: { decide: async () => options.checkinOn ?? true },
    groupEvents: async () => [listed()],
    event: async () => sampleEvent(),
    store: async () => ({
      stateOf: async (eventId: string) => ({
        eventId,
        finishedAt: null,
        finishedBy: null,
      }),
      marksOf: async () => MID_MARKS,
    }),
    countedSince: async () => undefined,
    now: () => NOW,
    ...options.checkin,
  };
  const limits: (number | undefined)[] = [];
  const { req } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(HOST),
    pages: (router) => {
      router.use((_req, res, next) => {
        if (options.askedMs !== undefined) {
          res.locals.checkinAsked = { on: true, tookMs: options.askedMs };
        }
        next();
      });
      registerHostPages(router, {
        events: {
          fetchGroupEvents: async ({ status, hostId }) => {
            if (hostId === undefined) {
              return [];
            }
            return status?.includes('PAST')
              ? [past()]
              : (options.upcoming?.() ?? [listed()]);
          },
          now: () => NOW,
        },
        ...(options.bare
          ? {}
          : {
              checkin,
              fees: (res: Response, hosting: HostEvent[], ms?: number) => {
                limits.push(ms);
                return feesOnHome(fees, res, hosting, ms);
              },
              paidLists: (res: Response) => paidListLinks(fees, res),
            }),
      });
    },
  });
  const sid = await signInWithDiscord(req);
  options.before?.();
  const res = await req.get(`/host${options.path ?? ''}`).set('Cookie', sid);
  expect(res.status).toBe(200);
  const text = res.text
    .slice(res.text.indexOf('<main'))
    .replace(/<(svg|script|style)[\s\S]*?<\/\1\s*>/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');
  return { page: res.text, text, limits };
}
/** The red number on Home in the menu; '' without one. */
const red = (page: string) =>
  /<span class="count"\s*>(\d+)/.exec(page)?.[1] ?? '';
const steady = (page: string) =>
  page.replace(/nonce="[^"]*"/g, '').replace(/name="_csrf" value="[^"]*"/g, '');

const STRIP = 'Check-in is open Sample Dumpling Night , today at 6 PM';
const MONEY = '2 say they paid, 3 not paid yet, 1 may need a refund';
const NUMBER = '1 thing needs you';

describe('Home with check-in and event fees', () => {
  it('both on: the strip, then the money row, then the event with both lines; the number counts the row', async () => {
    const { page, text } = await open();
    const order = [
      STRIP,
      MONEY,
      'Your upcoming events',
      'Check-in is open now.',
      '$15 fee',
    ].map((part) => text.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The strip is not a row in "Needs you", so it is not in the number.
    expect(text).toContain(NUMBER);
    expect(red(page)).toBe('1');
    expect(page).toContain(`href="/host/events/${TODAY}/checkin"`);
    expect(page).toContain(`href="/host/fee/paid?event=${OVER}"`);
  });

  it('one on and the other Off: exactly that one shows', async () => {
    const checkinOnly = await open({ feesOn: false });
    expect(checkinOnly.text).toContain(STRIP);
    expect(red(checkinOnly.page)).toBe('');
    expect(checkinOnly.page).not.toContain('/host/fee');
    expect(checkinOnly.text).not.toMatch(/\$|paid|refund|needs you/i);

    const feesOnly = await open({ checkinOn: false });
    expect(feesOnly.text).toContain(MONEY);
    expect(feesOnly.text).toContain('$15 fee');
    expect(feesOnly.text).toContain(NUMBER);
    expect(feesOnly.page).not.toContain('/checkin"');
    expect(feesOnly.text).not.toMatch(/check-in/i);
  });

  it('both Off: Home and My hosting are what they were without either', async () => {
    for (const path of ['', '/history']) {
      const off = await open({ path, feesOn: false, checkinOn: false });
      const bare = await open({ path, bare: true });
      expect(steady(off.page)).toBe(steady(bare.page));
    }
  });

  it('a failed read of one leaves the other whole', async () => {
    for (const fees of [{ fees: down }, { rsvps: down }]) {
      const { text } = await open({ fees });
      expect(text).toContain(STRIP);
      expect(text).toContain('Check-in is open now.');
    }
    for (const checkin of [
      { groupEvents: down },
      { event: down },
      { store: down },
      { features: { decide: down } },
    ]) {
      const { text } = await open({ checkin });
      expect(text).toContain(MONEY);
      expect(text).toContain(NUMBER);
    }
  });

  it('time the menu spent on the check-in switch counts for both', async () => {
    const { limits, text } = await open({ askedMs: 900 });
    expect(limits).toHaveLength(1);
    expect(limits[0]).toBeLessThanOrEqual(3_100);
    expect(text).toContain(STRIP);
  });

  it('both hang: Home is there after 4 seconds, with what is known of each', async () => {
    const answer = open({
      checkin: { groupEvents: never, event: never },
      fees: { rsvps: never },
      // Fees wait for this list, and must not add their 3 seconds to its 2.
      upcoming: () =>
        new Promise((done) => {
          setTimeout(() => done([listed()]), 2_000);
        }),
      before: () =>
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }),
    });
    let page: Awaited<typeof answer> | undefined;
    answer.then(
      (value) => {
        page = value;
      },
      () => undefined,
    );
    // Real time for the request itself to travel; the clock stands still.
    const travel = () =>
      new Promise((done) => {
        setImmediate(done);
      });
    const settle = async () => {
      for (let i = 0; i < 300; i += 1) {
        await travel();
      }
    };
    await vi.waitFor(() => expect(vi.isFakeTimers()).toBe(true));
    await settle();
    await vi.advanceTimersByTimeAsync(3_900);
    await settle();
    expect(page).toBeUndefined();
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();
    const { text } = await answer;
    expect(text).toContain(STRIP);
    expect(text).toContain('2 say they paid');
    expect(text).not.toContain('not paid yet');
  });
});

describe('My hosting with both', () => {
  it('the Check-in button and the paid list link, each by its own switch', async () => {
    const list = `href="/host/fee/paid?event=${OVER}"`;
    const button = `href="/host/events/${OVER}/checkin"`;
    for (const [feesOn, checkinOn] of [
      [true, true],
      [true, false],
      [false, true],
    ]) {
      const { page } = await open({ path: '/history', feesOn, checkinOn });
      expect(page.includes(list)).toBe(feesOn);
      expect(page.includes(button)).toBe(checkinOn);
    }
  });

  it('the two are read at the same time: neither waits for the other', async () => {
    const { store } = fakeFeeStore({
      fees: [sampleFee()],
      payments: PAID_PAYMENTS,
    });
    const asked: string[] = [];
    const { page } = await open({
      path: '/history',
      checkin: {
        countedSince: async () => {
          asked.push('checkin');
          await vi.waitFor(() => expect(asked).toContain('fees'));
          return new Date(START.getTime() - 9 * DAY);
        },
      },
      fees: {
        fees: async () => {
          asked.push('fees');
          // Rejects after a second when check-in was not asked meanwhile.
          await vi.waitFor(() => expect(asked).toContain('checkin'));
          return store;
        },
      },
    });
    expect(page).toContain(`href="/host/fee/paid?event=${OVER}"`);
    expect(page).toContain(`href="/host/events/${OVER}/checkin"`);
    expect(page).not.toContain('Mark no-shows on Meetup too.');
  });

  it('one that fails leaves the other', async () => {
    const noFees = await open({ path: '/history', fees: { fees: down } });
    expect(noFees.page).toContain(`href="/host/events/${OVER}/checkin"`);
    const noCheckin = await open({
      path: '/history',
      checkin: { features: { decide: down } },
    });
    expect(noCheckin.page).toContain(`href="/host/fee/paid?event=${OVER}"`);
  });
});
