import { afterEach, describe, expect, it, vi } from 'vitest';

import Configuration from '../../../src/configuration.js';
import { payView } from '../../../src/lib/fees/payView.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import { readMeetupEventRsvps } from '../../../src/lib/hosts/meetupFeeRsvps.js';
import type { FeePayment } from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import * as hostDeps from '../../../src/web/host/hostDeps.js';
import {
  AttendeeAdmissionDeps,
  attendeeAdmission,
} from '../../../src/web/host/hostDeps.js';
import {
  COHOST_ID,
  EVENT_ID,
  EVENT_START,
  HOST_ID,
  SAMPLE_HANDLES,
  SLUG,
  eventFacts,
  fakeFeeStore,
  fakeRsvps,
  sampleFee,
} from './feeFakes.js';
import {
  MEETUP_SELF,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
} from './hostHarness.js';

afterEach(closeServers);

const PAY = `/host/pay/${SLUG}`;
const ANN = '5001';
const NIA = '5004';
const STRANGER = '5999';

/** Admission over a fee, a flag audience and an RSVP list. */
function setup(
  options: {
    fee?: ReturnType<typeof sampleFee> | null;
    /** Member ids event fees are on for. */
    on?: string[];
    rsvps?: AttendeeAdmissionDeps['rsvps'];
    /** Member ids with a payment row for the fee. */
    paid?: string[];
    /** What those rows say; says_paid when left out. */
    row?: Partial<FeePayment>;
  } = {},
) {
  const fee = options.fee === undefined ? sampleFee() : options.fee;
  const feeBySlug = vi.fn(async (slug: string) => {
    const found = fee && slug === fee.slug;
    return found ? fee : undefined;
  });
  const paymentOf = vi.fn(async (_feeId: string, memberId: string) => {
    const has = (options.paid ?? []).includes(memberId);
    return has
      ? ({ code: 'B9HS', state: 'says_paid', ...options.row } as FeePayment)
      : undefined;
  });
  const on = options.on ?? [HOST_ID];
  const decide = vi.fn(
    async (
      _key: string,
      who: { meetupMemberId: string; leadership: boolean },
    ) => on.includes(who.meetupMemberId),
  );
  const rsvps = options.rsvps ?? fakeRsvps();
  const deps: AttendeeAdmissionDeps = {
    fees: async () => ({ feeBySlug, paymentOf }),
    rsvps,
    features: { decide },
    deadlineMs: 20,
    rsvpDeadlineMs: 20,
  };
  return {
    deps,
    feeBySlug,
    paymentOf,
    decide,
    rsvps,
    admission: attendeeAdmission(deps),
  };
}

describe('attendee admission', () => {
  it('has no switch that could widen it', () => {
    expect(Object.keys(hostDeps)).not.toContain('ATTENDEES_TESTERS_ONLY');
  });

  it('someone going to an event with a fee, whose host has fees on: admitted', async () => {
    const { admission, feeBySlug, decide, rsvps } = setup();
    expect(await admission(ANN, PAY)).toBe(true);
    expect(feeBySlug).toHaveBeenCalledWith(SLUG);
    expect(rsvps).toHaveBeenCalledWith(EVENT_ID);
    // Never as leadership: an attendee is nobody's staff.
    expect(decide).toHaveBeenCalledWith('event-fees', {
      meetupMemberId: ANN,
      leadership: false,
    });
    expect(decide).toHaveBeenCalledWith('event-fees', {
      meetupMemberId: HOST_ID,
      leadership: false,
    });
  });

  it('on the waitlist: admitted (their page says not to pay yet)', async () => {
    expect(await setup().admission(NIA, PAY)).toBe(true);
  });

  it('a host of the event that the dashboard refuses: admitted', async () => {
    expect(await setup().admission(COHOST_ID, PAY)).toBe(true);
  });

  it("someone who has not RSVP'd: not admitted", async () => {
    expect(await setup().admission(STRANGER, PAY)).toBe(false);
  });

  it.each(['ATTENDED', 'NO_SHOW', 'EXCUSED_ABSENCE'])(
    'marked %s on Meetup after the event: still admitted, and the pay page still opens',
    async (status) => {
      const rsvps = (eventId: string) =>
        readMeetupEventRsvps(
          {
            getEventForFees: async () => ({
              id: eventId,
              title: 'Sample noodle night',
              eventUrl: null,
              dateTime: EVENT_START.toISOString(),
              status: 'PAST',
              group: { id: Configuration.meetup.groupId },
              eventHosts: [{ member: { id: HOST_ID, name: 'Sample Dee' } }],
            }),
            getEventRsvpsForFees: async () => ({
              pageInfo: {
                hasNextPage: false,
                hasPreviousPage: false,
                startCursor: 'a',
                endCursor: 'b',
              },
              totalCount: 1,
              edges: [
                {
                  node: {
                    status,
                    guestsCount: 0,
                    member: { id: ANN, name: 'Sample Ann' },
                  },
                },
              ],
            }),
          },
          eventId,
        );
      expect(await setup({ rsvps }).admission(ANN, PAY)).toBe(true);
      expect(await setup({ rsvps }).admission(STRANGER, PAY)).toBe(false);

      const { store } = fakeFeeStore({
        fees: [sampleFee()],
        handles: { [HOST_ID]: SAMPLE_HANDLES },
      });
      const view = await payView(
        {
          fees: store,
          rsvps,
          visible: async () => true,
          hostCannotSettle: async () => false,
          now: () => EVENT_START.getTime() + 24 * 60 * 60 * 1000,
        },
        SLUG,
        { meetupMemberId: ANN, leadership: false },
      );
      expect(view.kind).toBe('pay');
    },
  );

  it('an RSVP changed to no since: not admitted any more', async () => {
    const without = fakeRsvps({
      [EVENT_ID]: eventFacts({
        rsvps: eventFacts().rsvps.filter((r) => r.meetupMemberId !== ANN),
      }),
    });
    expect(await setup({ rsvps: without }).admission(ANN, PAY)).toBe(false);
  });

  describe('paid, and no longer going', () => {
    it.each([
      ['paid', { state: 'paid' }, true],
      ['said they paid', { state: 'says_paid' }, true],
      ['refunded', { state: 'refunded' }, true],
      [
        'said they paid, not received',
        { state: 'unpaid', notReceivedAt: EVENT_START },
        true,
      ],
      ['only opened the page', { state: 'unpaid', notReceivedAt: null }, false],
    ] as Array<[string, Partial<FeePayment>, boolean]>)(
      '%s: admitted %#',
      async (_name, row, admitted) => {
        const { admission, paymentOf } = setup({ paid: [STRANGER], row });
        expect(await admission(STRANGER, PAY)).toBe(admitted);
        expect(paymentOf).toHaveBeenCalledWith('1', STRANGER);
        // Someone else's payment admits nobody.
        expect(await admission('5998', PAY)).toBe(false);
      },
    );

    it('someone going, waiting or hosting is admitted without a payment being read', async () => {
      const { admission, paymentOf } = setup();
      for (const id of [ANN, NIA, HOST_ID, COHOST_ID]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await admission(id, PAY)).toBe(true);
      }
      expect(paymentOf).not.toHaveBeenCalled();
    });

    it('fees off for them and the host, or the fee removed: not admitted', async () => {
      const off = setup({ paid: [STRANGER], on: [] });
      expect(await off.admission(STRANGER, PAY)).toBe(false);
      const removed = setup({
        paid: [STRANGER],
        fee: sampleFee({ state: 'removed' }),
      });
      expect(await removed.admission(STRANGER, PAY)).toBe(false);
    });

    it('a store that cannot say, or never does, rejects', async () => {
      const { admission, paymentOf } = setup();
      paymentOf.mockRejectedValueOnce(new Error('postgres down'));
      await expect(admission(STRANGER, PAY)).rejects.toThrow();
      paymentOf.mockReturnValueOnce(new Promise<never>(() => undefined));
      await expect(admission(STRANGER, PAY)).rejects.toThrow();
    });
  });

  it('an event Meetup no longer has: not admitted, and not an outage', async () => {
    const gone = vi.fn().mockRejectedValue(new EventNotFoundError());
    await expect(setup({ rsvps: gone }).admission(ANN, PAY)).resolves.toBe(
      false,
    );
  });

  describe('an event cancelled on Meetup', () => {
    const cancelled = () =>
      fakeRsvps({ [EVENT_ID]: { ...eventFacts(), cancelled: true } });

    it('someone with a payment row for the fee may still sign in; nobody else', async () => {
      const { admission, paymentOf } = setup({
        rsvps: cancelled(),
        paid: [ANN],
      });
      expect(await admission(ANN, PAY)).toBe(true);
      expect(paymentOf).toHaveBeenCalledWith('1', ANN);
      // On the list before it was cancelled, but never opened the page.
      expect(await admission(NIA, PAY)).toBe(false);
      expect(await admission(STRANGER, PAY)).toBe(false);
      // Not the hosts either: their page is the fee page.
      expect(await admission(HOST_ID, PAY)).toBe(false);
    });

    it('fees off for them and the host, or the fee removed: not admitted, row or not', async () => {
      expect(
        await setup({ rsvps: cancelled(), paid: [ANN], on: [] }).admission(
          ANN,
          PAY,
        ),
      ).toBe(false);
      expect(
        await setup({
          rsvps: cancelled(),
          paid: [ANN],
          fee: sampleFee({ state: 'removed' }),
        }).admission(ANN, PAY),
      ).toBe(false);
    });

    it('someone who only opened the page may sign in too', async () => {
      const { admission } = setup({
        rsvps: cancelled(),
        paid: [ANN],
        row: { state: 'unpaid' },
      });
      expect(await admission(ANN, PAY)).toBe(true);
    });

    it('a store that cannot say rejects: an outage is not "no"', async () => {
      const { admission, paymentOf } = setup({ rsvps: cancelled() });
      paymentOf.mockRejectedValue(new Error('postgres down'));
      await expect(admission(ANN, PAY)).rejects.toThrow();
    });
  });

  it('fees on for the person but not the host: admitted; for neither: not, and Meetup is not asked', async () => {
    expect(await setup({ on: [ANN] }).admission(ANN, PAY)).toBe(true);
    const { admission, rsvps } = setup({ on: [] });
    expect(await admission(ANN, PAY)).toBe(false);
    expect(rsvps).not.toHaveBeenCalled();
  });

  it('no fee behind the address, or a removed one: not admitted, and nothing else is asked', async () => {
    for (const fee of [null, sampleFee({ state: 'removed' })]) {
      const { admission, decide, rsvps } = setup({ fee });
      // eslint-disable-next-line no-await-in-loop
      expect(await admission(ANN, PAY)).toBe(false);
      expect(decide).not.toHaveBeenCalled();
      expect(rsvps).not.toHaveBeenCalled();
    }
  });

  it('only a pay address is ever admitted', async () => {
    const { admission, feeBySlug } = setup();
    for (const path of [
      '/host',
      '/host/calendar',
      '/host/pay/K3X9MM',
      `/host/pay/${SLUG}/x`,
      `/host/pay/${SLUG}?x=1`,
      '',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await admission(ANN, path)).toBe(false);
    }
    expect(feeBySlug).not.toHaveBeenCalled();
  });

  it('Meetup that cannot answer rejects: an outage is not "not going"', async () => {
    const { admission } = setup({
      rsvps: vi.fn().mockRejectedValue(new Error('meetup down')),
    });
    await expect(admission(ANN, PAY)).rejects.toThrow();
  });

  it('Meetup that never answers rejects within the deadline', async () => {
    const { admission } = setup({
      rsvps: () => new Promise<never>(() => undefined),
    });
    await expect(admission(ANN, PAY)).rejects.toThrow();
  });

  it('a fee store that cannot answer, or never does, rejects', async () => {
    const down = setup();
    down.deps.fees = async () => {
      throw new Error('postgres down');
    };
    await expect(attendeeAdmission(down.deps)(ANN, PAY)).rejects.toThrow();
    const slow = setup();
    slow.deps.fees = () => new Promise<never>(() => undefined);
    await expect(attendeeAdmission(slow.deps)(ANN, PAY)).rejects.toThrow();
  });

  it('a flag that cannot be read rejects: an outage is not "off"', async () => {
    const { deps } = setup();
    deps.features = {
      decide: vi.fn().mockRejectedValue(new Error('postgres down')),
    };
    await expect(attendeeAdmission(deps)(ANN, PAY)).rejects.toThrow();
  });
});

describe('admission, end to end', () => {
  async function signInFromPayLink(
    attendees: ReturnType<typeof attendeeAdmission>,
  ) {
    const audit = vi.fn().mockResolvedValue(true);
    const { req, cache } = await makeHostApp({
      resolve: vi
        .fn()
        .mockResolvedValue({ kind: 'refused', reason: 'not-linked' }),
      attendees,
      audit,
    });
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
    const sessions = [...cache.values.keys()].filter((key) =>
      key.startsWith('host-session-'),
    );
    return { done, sessions, audit };
  }

  /** The harness signs in as MEETUP_SELF: put them on the list, or not. */
  const going = (who: string[]) =>
    fakeRsvps({
      [EVENT_ID]: eventFacts({
        rsvps: who.map((meetupMemberId) => ({
          meetupMemberId,
          name: 'Sample Ann',
          status: 'going' as const,
          guests: 0,
        })),
        hosts: [{ meetupMemberId: '7001', name: 'Sample Dee' }],
      }),
    });
  const fee = sampleFee({ hostMemberId: '7001' });

  const refused = ({
    done,
    sessions,
    audit,
  }: Awaited<ReturnType<typeof signInFromPayLink>>) => {
    expect(done.status).toBe(403);
    // What to do about it, and nothing about the event or the reason.
    expect(done.text).toContain(
      'We can&#39;t open this pay link for you right now. If you are going to the event, check that ' +
        'you signed in with the Meetup account you RSVP&#39;d with, then open the link again. ' +
        'If you have already paid, message the host or the group&#39;s organizers on Meetup.',
    );
    expect(done.text).not.toContain('Sample');
    expect(setCookie(done, 'host_sid')).toBeUndefined();
    expect(sessions).toEqual([]);
    expect(audit).toHaveBeenCalledWith({
      title: 'Host dashboard sign-in refused',
      description: `Meetup member ${MEETUP_SELF.id} tried to sign in to the host dashboard (not-linked).`,
    });
  };

  it('going, with fees on for the host: an attendee session, sent on to the pay page', async () => {
    const { done, sessions } = await signInFromPayLink(
      setup({ fee, on: ['7001'], rsvps: going([MEETUP_SELF.id]) }).admission,
    );
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(PAY);
    expect(sessions).toHaveLength(1);
  });

  it('flag off for both: refused', async () => {
    refused(
      await signInFromPayLink(
        setup({ fee, on: [], rsvps: going([MEETUP_SELF.id]) }).admission,
      ),
    );
  });

  it('paid and no longer going: an attendee session, sent on to the pay page', async () => {
    const { done, sessions } = await signInFromPayLink(
      setup({
        fee,
        on: ['7001'],
        rsvps: going(['9999']),
        paid: [MEETUP_SELF.id],
      }).admission,
    );
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(PAY);
    expect(sessions).toHaveLength(1);
  });

  it("not RSVP'd: refused", async () => {
    refused(
      await signInFromPayLink(
        setup({ fee, on: ['7001'], rsvps: going(['9999']) }).admission,
      ),
    );
  });

  it('no fee at that address: refused', async () => {
    refused(
      await signInFromPayLink(
        setup({ fee: null, on: ['7001'], rsvps: going([MEETUP_SELF.id]) })
          .admission,
      ),
    );
  });

  it('Meetup down at sign-in: refused, nobody is let in by an outage', async () => {
    refused(
      await signInFromPayLink(
        setup({
          fee,
          on: ['7001'],
          rsvps: vi.fn().mockRejectedValue(new Error('meetup down')),
        }).admission,
      ),
    );
  });

  it('the fee store down at sign-in: refused', async () => {
    const { deps } = setup({
      fee,
      on: ['7001'],
      rsvps: going([MEETUP_SELF.id]),
    });
    deps.fees = async () => {
      throw new Error('postgres down');
    };
    refused(await signInFromPayLink(attendeeAdmission(deps)));
  });
});
