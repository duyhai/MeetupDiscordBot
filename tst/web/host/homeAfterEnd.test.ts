/* eslint-disable no-await-in-loop -- one case after another */
/**
 * A host's Home around the end of an event, through the real page with real
 * fees and real check-in: the money never vanishes with the event's card,
 * and a switch that cannot be read never passes for "nothing waits".
 * Invented people and events.
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { CheckinEntryDeps } from '../../../src/lib/checkin/entry.js';
import { featureService } from '../../../src/lib/features/service.js';
import type { EventRsvpFacts } from '../../../src/lib/fees/rsvpRead.js';
import { FeeRouteDeps, feesOnHome } from '../../../src/web/host/feeRoutes.js';
import { HOUR, sampleEvent } from './checkinFakes.js';
import { HOST_ME, ME, NOW, cohostApp, mine, squash } from './cohostFakes.js';
import { EVENT_ID, fakeFeeStore, fakeRsvps, sampleFee } from './feeFakes.js';
import { closeServers } from './hostHarness.js';
import { PAID_EVENT, PAID_PAYMENTS } from './paidListWorld.js';

afterEach(closeServers);

const down = async () => Promise.reject(new Error('down'));
const never = () => new Promise<never>(() => undefined);
const LIST = `href="/host/fee/paid?event=${EVENT_ID}"`;
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR);

async function home(
  options: {
    /** Hours since it started; it runs for two. */
    started?: number;
    event?: Partial<EventRsvpFacts>;
    payments?: typeof PAID_PAYMENTS;
    offHomeAt?: Date;
    rsvps?: FeeRouteDeps['rsvps'];
    /** Whether Meetup's upcoming list still has it. */
    upcoming?: boolean;
    fees?: FeeRouteDeps['features'];
    checkin?: CheckinEntryDeps['features'];
    menu?: boolean;
  } = {},
) {
  const on = { enabled: async () => true, decide: async () => true };
  const startsAt = hoursAgo(options.started ?? 3);
  const endsAt = new Date(startsAt.getTime() + 2 * HOUR);
  const { store } = fakeFeeStore({
    fees: [sampleFee({ eventStart: startsAt, offHomeAt: options.offHomeAt })],
    payments: options.payments ?? [],
  });
  const deps: Parameters<typeof feesOnHome>[0] = {
    fees: async () => store,
    rsvps:
      options.rsvps ??
      fakeRsvps({
        [EVENT_ID]: { ...PAID_EVENT, startsAt, endsAt, ...options.event },
      }),
    features: options.fees ?? on,
    now: () => NOW,
  };
  const listed = mine({ id: EVENT_ID, dateTime: startsAt.toISOString() });
  const { get } = await cohostApp({
    who: HOST_ME,
    events: options.upcoming === false ? [] : [listed],
    feedback: { top: '', rows: [], answered: [], noteCard: '', read: true },
    fees: (res, hosting) => feesOnHome(deps, res, hosting, 600),
    menu: options.menu,
    checkin: {
      features: options.checkin ?? on,
      groupEvents: async () => [listed],
      event: async () => ({ ...sampleEvent(), startsAt, endsAt }),
      store: async () => ({
        stateOf: async (eventId: string) => ({
          eventId,
          finishedAt: endsAt <= NOW ? NOW : null,
          finishedBy: endsAt <= NOW ? ME : null,
        }),
        marksOf: async () => [],
      }),
      countedSince: async () => undefined,
      now: () => NOW,
      deadlineMs: 200,
    },
  });
  const res = await get('');
  expect(res.status).toBe(200);
  const page = res.text.slice(res.text.indexOf('<main'));
  return { page, text: squash(page), caughtUp: page.includes('All caught up') };
}
const off = { enabled: async () => false, decide: async () => false };

describe('a switch that cannot be read', () => {
  const flags = (get: () => Promise<never>) =>
    featureService(async () => ({ get, isTester: async () => false }), {
      deadlineMs: 30,
    });
  // Settled and finished: nothing waits, whatever a switch says.
  const quiet = { event: { rsvps: [], ended: true } };

  it('Off, or on with nothing left: "All caught up"', async () => {
    for (const menu of [true, false]) {
      expect((await home({ ...quiet, menu })).caughtUp).toBe(true);
      expect((await home({ menu, fees: off, checkin: off })).caughtUp).toBe(
        true,
      );
    }
  });

  it.each([
    ['fails', down],
    ['never answers', never],
  ])(
    'event fees, %s: hidden, and never "All caught up"',
    async (_how, read) => {
      const { page, text, caughtUp } = await home({
        payments: PAID_PAYMENTS,
        fees: flags(read),
        checkin: off,
      });
      expect(caughtUp).toBe(false);
      expect(page).not.toContain('/host/fee');
      expect(text).not.toMatch(/\$|paid|needs you/i);
    },
  );

  it.each([
    ['fails', down],
    ['never answers', never],
  ])('check-in, %s: hidden, and never "All caught up"', async (_how, read) => {
    for (const menu of [true, false]) {
      const { page, text, caughtUp } = await home({
        ...quiet,
        menu,
        checkin: flags(read),
      });
      expect(caughtUp).toBe(false);
      expect(page).not.toContain('/checkin"');
      expect(text).not.toMatch(/check-in/i);
    }
  });
});

describe('just after the end, while Meetup does not say so yet', () => {
  const cases = [
    ['both switches on', {}],
    ['event fees alone', { checkin: off }],
  ] as const;

  it.each(cases)('%s: the money row, with its list', async (_name, over) => {
    // Nobody said they paid: what is left is known from the RSVPs alone.
    const { page, text, caughtUp } = await home(over);
    expect(text).toMatch(/Event money 1\d not paid yet Sample noodle night/);
    expect(page).toContain(`<a class="button" ${LIST}`);
    expect(text).toContain('1 thing needs you');
    expect(caughtUp).toBe(false);
  });

  it('check-in alone: the event is gone from upcoming, and no money shows', async () => {
    const { page, text, caughtUp } = await home({ fees: off });
    expect(text).toContain("You're not hosting any upcoming events.");
    expect(page).not.toContain('/host/fee');
    expect(caughtUp).toBe(true);
  });

  it.each(cases)('%s: one that only started is not over', async (_n, over) => {
    const { page, text } = await home({ ...over, started: 1.9 });
    expect(text).not.toContain('Event money');
    expect(text).not.toContain('not paid yet');
    // Its own card still leads to the list.
    expect(text).toContain('$15 fee');
    expect(page).toContain(LIST);
  });

  it('a cancelled event is still only about refunds', async () => {
    const { text } = await home({
      event: { cancelled: true },
      payments: PAID_PAYMENTS,
      checkin: off,
    });
    expect(text).toContain('Cancelled: 2 say they paid, 8 people to refund');
  });

  it('Meetup does not answer for the fee: no row, and never "All caught up"', async () => {
    const { text, caughtUp } = await home({ rsvps: down });
    expect(text).not.toContain('Event money');
    expect(caughtUp).toBe(false);
  });
});

describe('started and still on, but no longer in the upcoming list', () => {
  const gone = { upcoming: false, started: 1.9, checkin: off };

  it('someone said they paid: the row says so, with the list', async () => {
    const { page, text, caughtUp } = await home({
      ...gone,
      payments: PAID_PAYMENTS,
    });
    expect(text).toContain(
      'Event money 2 people say they paid for Sample noodle night',
    );
    expect(text).not.toContain('not paid yet');
    expect(page).toContain(LIST);
    expect(caughtUp).toBe(false);
  });

  it('nobody did, or it did not start yet: no row', async () => {
    expect((await home(gone)).text).not.toContain('Event money');
    const { text } = await home({
      ...gone,
      started: -1,
      payments: PAID_PAYMENTS,
    });
    expect(text).not.toContain('Event money');
  });
});

describe('Meetup not answering on the first day, the event no longer upcoming', () => {
  const gone = { upcoming: false, rsvps: down, checkin: off };

  it('someone said they paid: the row says so, with the list', async () => {
    const { page, text } = await home({ ...gone, payments: PAID_PAYMENTS });
    expect(text).toContain('Event money 2 say they paid Your event ·');
    expect(text).not.toContain('not paid yet');
    expect(page).toContain(LIST);
  });

  it('nobody did: no row, and never "All caught up"', async () => {
    const { text, caughtUp } = await home(gone);
    expect(text).not.toContain('Event money');
    expect(caughtUp).toBe(false);
  });

  it('it did not start yet: no row', async () => {
    const { text } = await home({
      ...gone,
      started: -1,
      payments: PAID_PAYMENTS,
    });
    expect(text).not.toContain('Event money');
  });

  it('taken off Home since: it does not come back', async () => {
    const { text } = await home({
      ...gone,
      payments: PAID_PAYMENTS,
      offHomeAt: new Date('2026-12-08T00:00:00Z'),
    });
    expect(text).not.toContain('Event money');
  });
});
