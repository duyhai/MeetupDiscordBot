import { describe, expect, it, vi } from 'vitest';

import {
  PayViewDeps,
  payView,
  paidBefore,
} from '../../../src/lib/fees/payView.js';
import type { FeePayment } from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import {
  EventNotFoundError,
  buildEventRsvps,
} from '../../../src/lib/fees/rsvpRead.js';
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
} from '../../web/host/feeFakes.js';

const ANN = { meetupMemberId: '5001', leadership: false };
const BEN = { meetupMemberId: '5002', leadership: false };
const CY = { meetupMemberId: '5003', leadership: false };
const NIA = { meetupMemberId: '5004', leadership: false };
const STRANGER = { meetupMemberId: '5999', leadership: false };

function setup(
  options: {
    seed?: Parameters<typeof fakeFeeStore>[0];
    rsvps?: PayViewDeps['rsvps'];
    visible?: PayViewDeps['visible'];
    now?: () => number;
  } = {},
) {
  const fake = fakeFeeStore(
    options.seed ?? {
      fees: [sampleFee()],
      handles: { [HOST_ID]: { ...SAMPLE_HANDLES, cashapp: 'samplecash' } },
    },
  );
  const deps: PayViewDeps = {
    fees: fake.store,
    rsvps: options.rsvps ?? fakeRsvps(),
    visible: options.visible ?? vi.fn(async () => true),
    hostCannotSettle: vi.fn(async () => false),
    now: options.now ?? (() => NOW.getTime()),
  };
  return { ...fake, deps };
}

const text = (value: unknown) => JSON.stringify(value);
const NO_HANDLE = /sample-?dee|samplecash|dee@sample/i;
const NO_CODE = /K7Q2|B9HS|M7WG|P4XD/;

describe('payView', () => {
  it.each(['nope', 'K3X9MM', '../x', '', 'k3x9m'])(
    'a slug of %j is not found, without a read',
    async (slug) => {
      const { deps, store } = setup();
      expect(await payView(deps, slug, ANN)).toEqual({ kind: 'not-found' });
      expect(store.feeBySlug).not.toHaveBeenCalled();
    },
  );

  it('a flag that cannot be read is unavailable, not "not found", and reads nothing more', async () => {
    const rsvps = vi.fn();
    const { deps, store } = setup({
      rsvps,
      visible: vi.fn().mockRejectedValue(new Error('postgres down')),
    });
    for (const viewer of [ANN, undefined]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await payView(deps, SLUG, viewer)).toEqual({
        kind: 'unavailable',
      });
    }
    expect(rsvps).not.toHaveBeenCalled();
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  it("an event Meetup does not have (or cancelled, or another group's): not found, for everyone", async () => {
    const { deps, store } = setup({
      rsvps: vi.fn().mockRejectedValue(new EventNotFoundError()),
    });
    for (const viewer of [
      ANN,
      undefined,
      { ...ANN, meetupMemberId: HOST_ID },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await payView(deps, SLUG, viewer)).toEqual({ kind: 'not-found' });
    }
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  describe('an event cancelled on Meetup', () => {
    const cancelled = () =>
      fakeRsvps({ [EVENT_ID]: { ...eventFacts(), cancelled: true } });
    const row = (over: Partial<FeePayment> = {}): FeePayment => ({
      feeId: '1',
      meetupMemberId: ANN.meetupMemberId,
      code: 'B9HS',
      state: 'says_paid',
      method: 'venmo',
      people: 1,
      amountCents: null,
      openedAt: new Date('2026-12-02T20:00:00Z'),
      saidAt: new Date('2026-12-03T20:00:00Z'),
      settledAt: null,
      refundedAt: null,
      version: 0,
      ...over,
    });
    const seeded = (payments: FeePayment[], state: 'active' | 'removed') =>
      setup({
        rsvps: cancelled(),
        seed: {
          fees: [sampleFee({ state })],
          handles: { [HOST_ID]: SAMPLE_HANDLES },
          payments,
        },
      });

    it.each(['says_paid', 'unpaid', 'paid'] as const)(
      'someone with a %s row sees that it was cancelled, their code and what they said: no handle',
      async (state) => {
        const { deps, store } = seeded([row({ state })], 'active');
        const view = await payView(deps, SLUG, ANN);
        expect(view).toMatchObject({
          kind: 'cancelled',
          code: 'B9HS',
          payment: { state },
          event: { title: 'Sample noodle night' },
        });
        expect(Object.keys(view).sort()).toEqual(
          ['code', 'event', 'kind', 'payment'].sort(),
        );
        expect(text(view)).not.toMatch(NO_HANDLE);
        expect(store.handlesOf).not.toHaveBeenCalled();
        expect(store.openPayment).not.toHaveBeenCalled();
      },
    );

    it('the same after the host removed the fee', async () => {
      const { deps } = seeded([row()], 'removed');
      expect((await payView(deps, SLUG, ANN)).kind).toBe('cancelled');
    });

    it("only their own row: someone else's does not open the page", async () => {
      const { deps, store } = seeded([row()], 'active');
      expect(await payView(deps, SLUG, STRANGER)).toMatchObject({
        kind: 'cancelled-public',
        canSignIn: false,
      });
      expect(store.paymentOf).toHaveBeenCalledWith('1', '5999');
    });

    it.each([
      ['active', true],
      ['removed', false],
    ] as const)(
      'signed out, fee %s: only that it was cancelled, with sign-in %s; no payment is read',
      async (state, canSignIn) => {
        const { deps, store } = seeded([row()], state);
        const view = await payView(deps, SLUG, undefined);
        // Everything in it is on the event's own Meetup page.
        expect(view).toEqual({
          kind: 'cancelled-public',
          event: {
            title: 'Sample noodle night',
            startsAt: EVENT_START,
            hostName: 'Sample Dee',
            eventUrl: eventFacts().eventUrl,
          },
          canSignIn,
        });
        expect(store.paymentOf).not.toHaveBeenCalled();
        expect(store.handlesOf).not.toHaveBeenCalled();
      },
    );

    it('nobody else signed in: never opened the page, the host, a co-host', async () => {
      const { deps, store } = seeded([], 'active');
      for (const viewer of [
        ANN,
        { meetupMemberId: HOST_ID, leadership: false },
        { meetupMemberId: COHOST_ID, leadership: true },
      ]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await payView(deps, SLUG, viewer)).toMatchObject({
          kind: 'cancelled-public',
          canSignIn: false,
        });
      }
      // No row is made for a cancelled event.
      expect(store.openPayment).not.toHaveBeenCalled();
      expect(store.handlesOf).not.toHaveBeenCalled();
    });

    it('fees hidden for them and the host: not found, row or not', async () => {
      const { deps } = setup({
        rsvps: cancelled(),
        seed: { fees: [sampleFee()], payments: [row()] },
        visible: vi.fn(async () => false),
      });
      for (const viewer of [ANN, undefined]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await payView(deps, SLUG, viewer)).toEqual({
          kind: 'not-found',
        });
      }
    });

    it('the store failing is unavailable, not "not found"', async () => {
      const { deps, store } = seeded([row()], 'active');
      store.paymentOf.mockRejectedValue(new Error('postgres down'));
      expect(await payView(deps, SLUG, ANN)).toEqual({ kind: 'unavailable' });
    });
  });

  it('unknown slug: not found', async () => {
    const { deps } = setup();
    expect(await payView(deps, 'zzzzzz', ANN)).toEqual({ kind: 'not-found' });
  });

  it('flag hidden for viewer and host: not found, and Meetup is not asked', async () => {
    const visible = vi.fn(async () => false);
    const { deps } = setup({ visible });
    expect(await payView(deps, SLUG, ANN)).toEqual({ kind: 'not-found' });
    expect(visible).toHaveBeenCalledWith(ANN, HOST_ID);
    expect(deps.rsvps).not.toHaveBeenCalled();
    expect(await payView(deps, SLUG, undefined)).toEqual({ kind: 'not-found' });
    expect(visible).toHaveBeenLastCalledWith(undefined, HOST_ID);
  });

  it('no viewer: signed-out, with no handles or code', async () => {
    const { deps, store } = setup();
    const view = await payView(deps, SLUG, undefined);
    expect(view).toEqual({
      kind: 'signed-out',
      event: {
        title: 'Sample noodle night',
        startsAt: eventFacts().startsAt,
        hostName: 'Sample Dee',
        eventUrl: eventFacts().eventUrl,
      },
      amountCents: 1500,
      covers: 'Hot pot and drinks',
      payByDays: 2,
    });
    expect(view).not.toHaveProperty('handles');
    expect(view).not.toHaveProperty('code');
    expect(text(view)).not.toMatch(NO_HANDLE);
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  it('viewer going: pay, with their code and only the ticked ways to pay', async () => {
    const { deps, store } = setup();
    const view = await payView(deps, SLUG, ANN);
    expect(view.kind).toBe('pay');
    if (view.kind !== 'pay') {
      return;
    }
    expect(store.openPayment).toHaveBeenCalledWith('1', '5001', 1);
    expect(view.code).toBe('K7Q2');
    expect(view.people).toBe(1);
    expect(view.guestsKnown).toBe(true);
    expect(view.totalCents).toBe(1500);
    expect(view.payment.state).toBe('unpaid');
    // Cash App is saved on the profile but not ticked for this fee.
    expect(view.handles).toEqual(SAMPLE_HANDLES);
    // The same code on a second visit.
    const again = await payView(deps, SLUG, ANN);
    expect(again.kind === 'pay' && again.code).toBe('K7Q2');
  });

  describe('14 days after the event (N26)', () => {
    const HOUR = 60 * 60 * 1000;
    const after = (ms: number) => () => EVENT_START.getTime() + ms;
    const said: FeePayment = {
      feeId: '1',
      meetupMemberId: ANN.meetupMemberId,
      code: 'B9HS',
      state: 'says_paid',
      method: 'venmo',
      people: 1,
      amountCents: null,
      openedAt: new Date('2026-12-02T20:00:00Z'),
      saidAt: new Date('2026-12-03T20:00:00Z'),
      settledAt: null,
      refundedAt: null,
      version: 0,
    };
    const seed = (payments: FeePayment[] = []) => ({
      fees: [sampleFee()],
      handles: { [HOST_ID]: { ...SAMPLE_HANDLES, cashapp: 'samplecash' } },
      payments,
    });

    it('13 days 23 hours: still the page to pay from, with handles', async () => {
      const { deps } = setup({ now: after(14 * 24 * HOUR - HOUR) });
      const view = await payView(deps, SLUG, ANN);
      expect(view.kind).toBe('pay');
      expect(text(view)).toMatch(NO_HANDLE);
      const { deps: last } = setup({ now: after(14 * 24 * HOUR - 1) });
      expect((await payView(last, SLUG, ANN)).kind).toBe('pay');
    });

    it.each([
      ['exactly 14 days', 14 * 24 * HOUR],
      ['15 days', 15 * 24 * HOUR],
      ['89 days', 89 * 24 * HOUR],
    ])(
      '%s, going and never opened: closed, nothing read about where to pay, no row made',
      async (_name, ms) => {
        const { deps, store, payments } = setup({ now: after(ms) });
        const view = await payView(deps, SLUG, ANN);
        expect(view).toMatchObject({
          kind: 'closed',
          event: { hostName: 'Sample Dee' },
          payment: undefined,
        });
        expect(Object.keys(view).sort()).toEqual(['event', 'kind', 'payment']);
        expect(text(view)).not.toMatch(NO_HANDLE);
        expect(text(view)).not.toMatch(NO_CODE);
        expect(store.handlesOf).not.toHaveBeenCalled();
        expect(store.openPayment).not.toHaveBeenCalled();
        expect(payments).toHaveLength(0);
      },
    );

    it.each([
      ['exactly 14 days', 14 * 24 * HOUR],
      ['15 days', 15 * 24 * HOUR],
    ])(
      '%s, someone who said they paid: closed, with their own row and no handle',
      async (_name, ms) => {
        const { deps, store } = setup({ seed: seed([said]), now: after(ms) });
        const view = await payView(deps, SLUG, ANN);
        expect(view.kind).toBe('closed');
        expect(view).toMatchObject({
          payment: { code: 'B9HS', state: 'says_paid', method: 'venmo' },
        });
        expect(view).not.toHaveProperty('handles');
        expect(text(view)).not.toMatch(NO_HANDLE);
        expect(store.handlesOf).not.toHaveBeenCalled();
        // Nobody else's row.
        const other = await payView(deps, SLUG, BEN);
        expect(other).toMatchObject({ kind: 'closed', payment: undefined });
      },
    );

    it('everyone else is answered as before: the host, a co-host, the waitlist, not going, signed out', async () => {
      const { deps } = setup({ now: after(30 * 24 * HOUR) });
      const kinds = [];
      for (const viewer of [
        { meetupMemberId: HOST_ID, leadership: false },
        { meetupMemberId: COHOST_ID, leadership: false },
        NIA,
        STRANGER,
        undefined,
      ]) {
        // eslint-disable-next-line no-await-in-loop
        kinds.push((await payView(deps, SLUG, viewer)).kind);
      }
      expect(kinds).toEqual([
        'host-preview',
        'host-preview',
        'waitlist',
        'not-going',
        'signed-out',
      ]);
      const own = await payView(deps, SLUG, {
        meetupMemberId: HOST_ID,
        leadership: false,
      });
      expect(own).toMatchObject({ own: true, handles: SAMPLE_HANDLES });
    });

    it('counts from the start Meetup shows now, not the start saved with the fee', async () => {
      const DAY = 24 * HOUR;
      const moved = new Date(EVENT_START.getTime() + 7 * DAY);
      // Moved a week later on Meetup: 15 days after the OLD date is only 8
      // after the new one, so the page is still open.
      const later = setup({
        seed: seed(),
        rsvps: fakeRsvps({ [EVENT_ID]: eventFacts({ startsAt: moved }) }),
        now: after(15 * DAY),
      });
      expect((await payView(later.deps, SLUG, ANN)).kind).toBe('pay');
      // Moved a week earlier on Meetup while the fee still has the old
      // date: 8 days after the saved start is 15 after the real one.
      const earlier = setup({
        seed: {
          ...seed(),
          fees: [sampleFee({ eventStart: moved })],
        },
        now: () => moved.getTime() + 8 * DAY,
      });
      const view = await payView(earlier.deps, SLUG, ANN);
      expect(view.kind).toBe('closed');
      expect(earlier.store.handlesOf).not.toHaveBeenCalled();
    });

    it('a start that cannot be read is unavailable: no handles, no row, never "pay"', async () => {
      for (const now of [after(0), after(30 * 24 * HOUR)]) {
        const { deps, store } = setup({
          rsvps: fakeRsvps({
            [EVENT_ID]: eventFacts({ startsAt: new Date(NaN) }),
          }),
          now,
        });
        // eslint-disable-next-line no-await-in-loop
        const view = await payView(deps, SLUG, ANN);
        expect(view).toEqual({ kind: 'unavailable' });
        expect(store.handlesOf).not.toHaveBeenCalled();
        expect(store.openPayment).not.toHaveBeenCalled();
      }
    });

    it('a store that fails after the cut is unavailable, never "pay"', async () => {
      const { deps, store } = setup({ now: after(15 * 24 * HOUR) });
      store.paymentOf.mockRejectedValue(new Error('postgres down'));
      expect((await payView(deps, SLUG, ANN)).kind).toBe('unavailable');
    });
  });

  it('viewer going with one guest: two people, total doubled', async () => {
    const { deps, store } = setup();
    const view = await payView(deps, SLUG, BEN);
    expect(view).toMatchObject({
      kind: 'pay',
      people: 2,
      guestsKnown: true,
      totalCents: 3000,
    });
    expect(store.openPayment).toHaveBeenCalledWith('1', '5002', 2);
  });

  it('guest count unknown: one person, and it says so', async () => {
    const { deps } = setup();
    expect(await payView(deps, SLUG, CY)).toMatchObject({
      kind: 'pay',
      people: 1,
      guestsKnown: false,
      totalCents: 1500,
    });
  });

  it('a settled payment keeps the people and amount it was settled for', async () => {
    const { deps } = setup({
      seed: {
        fees: [sampleFee()],
        handles: { [HOST_ID]: SAMPLE_HANDLES },
        payments: [
          {
            feeId: '1',
            meetupMemberId: '5001',
            code: 'B9HS',
            state: 'paid',
            method: 'venmo',
            people: 2,
            amountCents: 3000,
            openedAt: new Date('2026-12-02T00:00:00Z'),
            saidAt: new Date('2026-12-03T00:00:00Z'),
            settledAt: new Date('2026-12-06T20:00:00Z'),
            refundedAt: null,
            version: 0,
          },
        ],
      },
    });
    expect(await payView(deps, SLUG, ANN)).toMatchObject({
      kind: 'pay',
      code: 'B9HS',
      people: 2,
      totalCents: 3000,
      payment: { state: 'paid' },
    });
  });

  it('an unpaid row that still holds an old amount: they owe what the fee is now', async () => {
    // What an older version's "take it back" leaves of a row this one wrote.
    const { deps } = setup({
      seed: {
        fees: [sampleFee({ amountCents: 2000 })],
        handles: { [HOST_ID]: SAMPLE_HANDLES },
        payments: [
          {
            feeId: '1',
            meetupMemberId: BEN.meetupMemberId,
            code: 'B9HS',
            state: 'unpaid',
            method: null,
            people: 2,
            amountCents: 3000,
            openedAt: new Date('2026-12-02T20:00:00Z'),
            saidAt: null,
            settledAt: null,
            refundedAt: null,
            version: 0,
          },
        ],
      },
    });
    expect(await payView(deps, SLUG, BEN)).toMatchObject({
      kind: 'pay',
      people: 2,
      totalCents: 4000,
    });
  });

  it('viewer on the waitlist: waitlist, no payment opened, nothing to pay with', async () => {
    const { deps, store } = setup();
    const view = await payView(deps, SLUG, NIA);
    expect(view.kind).toBe('waitlist');
    expect(view).not.toHaveProperty('handles');
    expect(text(view)).not.toMatch(NO_HANDLE);
    expect(store.openPayment).not.toHaveBeenCalled();
    expect(store.handlesOf).not.toHaveBeenCalled();
  });

  it("viewer who never RSVP'd: not going, no payment opened", async () => {
    const { deps, store } = setup();
    const view = await payView(deps, SLUG, STRANGER);
    expect(view.kind).toBe('not-going');
    expect(view).not.toHaveProperty('handles');
    expect(store.openPayment).not.toHaveBeenCalled();
    expect(store.handlesOf).not.toHaveBeenCalled();
  });

  it('viewer who opened it while going, then changed to no: not going, no handles and no code', async () => {
    let facts = eventFacts();
    const rsvps = vi.fn(async () => buildEventRsvps(facts));
    const { deps } = setup({ rsvps });
    expect((await payView(deps, SLUG, ANN)).kind).toBe('pay');
    facts = eventFacts({
      rsvps: eventFacts().rsvps.filter((r) => r.meetupMemberId !== '5001'),
    });
    const view = await payView(deps, SLUG, ANN);
    expect(view.kind).toBe('not-going');
    expect(text(view)).not.toMatch(NO_HANDLE);
    expect(text(view)).not.toMatch(NO_CODE);
  });

  describe('paid, and no longer going', () => {
    const LEFT = 'left' as const;
    const row = (over: Partial<FeePayment> = {}): FeePayment => ({
      feeId: '1',
      meetupMemberId: STRANGER.meetupMemberId,
      code: 'B9HS',
      state: 'paid',
      method: 'venmo',
      people: 1,
      amountCents: 1500,
      openedAt: new Date('2026-12-02T20:00:00Z'),
      saidAt: new Date('2026-12-03T20:00:00Z'),
      settledAt: new Date('2026-12-04T20:00:00Z'),
      refundedAt: null,
      version: 1,
      ...over,
    });
    const seeded = (payment: FeePayment, now?: () => number) =>
      setup({
        now,
        seed: {
          fees: [sampleFee()],
          handles: { [HOST_ID]: SAMPLE_HANDLES },
          payments: [payment],
        },
      });
    const never = {
      state: 'unpaid',
      method: null,
      amountCents: null,
      saidAt: null,
      settledAt: null,
    } as const;

    it.each([
      ['paid', {}],
      ['said they paid', { state: 'says_paid', settledAt: null }],
      ['refunded', { state: 'refunded', refundedAt: NOW }],
      ['not received', { ...never, notReceivedAt: NOW }],
    ] as Array<[string, Partial<FeePayment>]>)(
      '%s: their own row, no handle read, no row opened',
      async (_name, over) => {
        const payment = row(over);
        const { deps, store } = seeded(payment);
        const view = await payView(deps, SLUG, STRANGER);
        expect(view).toMatchObject({
          kind: LEFT,
          payment: { code: 'B9HS', state: payment.state },
        });
        expect(text(view)).not.toMatch(NO_HANDLE);
        expect(view).not.toHaveProperty('handles');
        expect(store.handlesOf).not.toHaveBeenCalled();
        expect(store.openPayment).not.toHaveBeenCalled();
        // Nobody else's address, signed in or out, shows it.
        for (const other of [
          { meetupMemberId: '5998', leadership: true },
          undefined,
        ]) {
          // eslint-disable-next-line no-await-in-loop
          expect(text(await payView(deps, SLUG, other))).not.toMatch(NO_CODE);
        }
      },
    );

    it('only opened the page: not going, as before, without a code', async () => {
      const { deps } = seeded(row(never));
      const view = await payView(deps, SLUG, STRANGER);
      expect(view.kind).toBe('not-going');
      expect(text(view)).not.toMatch(NO_CODE);
    });

    it('the same long after the event, until the fee is deleted', async () => {
      const { deps } = seeded(
        row(),
        () => EVENT_START.getTime() + 60 * 24 * 60 * 60 * 1000,
      );
      expect((await payView(deps, SLUG, STRANGER)).kind).toBe(LEFT);
    });

    it('now on the waitlist: the same, and it says which', async () => {
      const { deps } = seeded(row({ meetupMemberId: NIA.meetupMemberId }));
      expect(await payView(deps, SLUG, NIA)).toMatchObject({
        kind: LEFT,
        waitlisted: true,
      });
    });

    it('a start that cannot be read is unavailable: the refund rule needs the day', async () => {
      const { deps } = seeded(row());
      deps.rsvps = fakeRsvps({
        [EVENT_ID]: eventFacts({ startsAt: new Date(NaN) }),
      });
      expect((await payView(deps, SLUG, STRANGER)).kind).toBe('unavailable');
    });

    it('a store that cannot say is unavailable, never "not going"', async () => {
      const { deps, store } = seeded(row());
      store.paymentOf.mockRejectedValue(new Error('postgres down'));
      expect((await payView(deps, SLUG, STRANGER)).kind).toBe('unavailable');
    });

    it('paidBefore: any state but one that was only opened', () => {
      expect(paidBefore(undefined)).toBe(false);
      expect(paidBefore(row(never))).toBe(false);
      expect(paidBefore(row())).toBe(true);
    });
  });

  it('Meetup read rejects: unavailable, never "not going"; no handles, no payment', async () => {
    const { deps, store } = setup({
      rsvps: vi.fn().mockRejectedValue(new Error('meetup down')),
    });
    for (const viewer of [
      ANN,
      undefined,
      { meetupMemberId: HOST_ID, leadership: false },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const view = await payView(deps, SLUG, viewer);
      expect(view).toEqual({ kind: 'unavailable' });
    }
    expect(store.openPayment).not.toHaveBeenCalled();
    expect(store.handlesOf).not.toHaveBeenCalled();
  });

  it('the store failing is unavailable too, with no handles', async () => {
    const { deps, store } = setup();
    store.openPayment.mockRejectedValueOnce(new Error('postgres down'));
    const view = await payView(deps, SLUG, ANN);
    expect(view.kind).toBe('unavailable');
    expect(text(view)).not.toMatch(NO_HANDLE);
    store.feeBySlug.mockRejectedValueOnce(new Error('postgres down'));
    expect(await payView(deps, SLUG, ANN)).toEqual({ kind: 'unavailable' });
  });

  it("the fee's host: a preview with their own handles; no payment opened", async () => {
    const { deps, store } = setup();
    const view = await payView(deps, SLUG, {
      meetupMemberId: HOST_ID,
      leadership: false,
    });
    expect(view).toMatchObject({
      kind: 'host-preview',
      own: true,
      handles: SAMPLE_HANDLES,
    });
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  it("a co-host: a preview without the owner's handles; no payment opened", async () => {
    const { deps, store } = setup();
    const view = await payView(deps, SLUG, {
      meetupMemberId: COHOST_ID,
      leadership: false,
    });
    expect(view).toMatchObject({
      kind: 'host-preview',
      own: false,
      handles: {},
    });
    expect(text(view)).not.toMatch(NO_HANDLE);
    expect(store.openPayment).not.toHaveBeenCalled();
    expect(store.handlesOf).not.toHaveBeenCalled();
  });

  it('a removed fee: removed, for anyone, with nothing to pay with', async () => {
    const { deps, store } = setup({
      seed: {
        fees: [sampleFee({ state: 'removed' })],
        handles: { [HOST_ID]: SAMPLE_HANDLES },
      },
    });
    for (const viewer of [ANN, undefined]) {
      // eslint-disable-next-line no-await-in-loop
      const view = await payView(deps, SLUG, viewer);
      expect(view.kind).toBe('removed');
      expect(text(view)).not.toMatch(NO_HANDLE);
    }
    expect(store.openPayment).not.toHaveBeenCalled();
  });

  it('handles the host has deleted: pay, with none', async () => {
    const { deps } = setup({ seed: { fees: [sampleFee()] } });
    expect(await payView(deps, SLUG, ANN)).toMatchObject({
      kind: 'pay',
      handles: {},
      code: 'K7Q2',
    });
  });

  it('asks about the event the fee is for', async () => {
    const { deps } = setup();
    await payView(deps, SLUG, ANN);
    expect(deps.rsvps).toHaveBeenCalledWith(EVENT_ID);
  });
});
