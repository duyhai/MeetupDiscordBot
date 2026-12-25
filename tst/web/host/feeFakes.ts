import { vi } from 'vitest';

import {
  Handles,
  PAY_METHODS,
  PayMethod,
} from '../../../src/lib/fees/feeRules.js';
import {
  EventNotFoundError,
  EventRsvpFacts,
  buildEventRsvps,
} from '../../../src/lib/fees/rsvpRead.js';
import {
  EventFee,
  FeeAction,
  FeeOwnerError,
  FeePayment,
  HandleChanges,
  HandlesChangedError,
  NewEventFee,
  PaidHow,
  Tick,
} from '../../../src/lib/repositories/postgresEventFeeRepository.js';

export const EVENT_ID = '312000001';
export const SLUG = 'k3x9mm';
export const HOST_ID = '4242';
export const COHOST_ID = '4243';

/** A Friday evening, Pacific: Dec 11, 2026 at 6 PM. */
export const EVENT_START = new Date('2026-12-12T02:00:00Z');
/** Well before it. */
export const NOW = new Date('2026-12-01T20:00:00Z');

export const eventFacts = (
  over: Partial<EventRsvpFacts> = {},
): EventRsvpFacts => ({
  title: 'Sample noodle night',
  startsAt: EVENT_START,
  eventUrl: `https://www.meetup.com/sample-group/events/${EVENT_ID}/`,
  hosts: [
    { meetupMemberId: HOST_ID, name: 'Sample Dee' },
    { meetupMemberId: COHOST_ID, name: 'Sample Kit' },
  ],
  rsvps: [
    { meetupMemberId: HOST_ID, name: 'Sample Dee', status: 'going', guests: 0 },
    { meetupMemberId: '5001', name: 'Sample Ann', status: 'going', guests: 0 },
    { meetupMemberId: '5002', name: 'Sample Ben', status: 'going', guests: 1 },
    {
      meetupMemberId: '5003',
      name: 'Sample Cy',
      status: 'going',
      guests: null,
    },
    {
      meetupMemberId: '5004',
      name: 'Sample Nia',
      status: 'waitlist',
      guests: 0,
    },
  ],
  ...over,
});

/** An RSVP source over fixed facts per event; an unknown event is "no such event". */
export function fakeRsvps(
  events: Record<string, EventRsvpFacts> = { [EVENT_ID]: eventFacts() },
) {
  return vi.fn(async (meetupEventId: string) => {
    const facts = events[meetupEventId];
    if (!facts) {
      throw new EventNotFoundError();
    }
    return buildEventRsvps(facts);
  });
}

export const sampleFee = (over: Partial<EventFee> = {}): EventFee => ({
  id: '1',
  slug: SLUG,
  meetupEventId: EVENT_ID,
  hostMemberId: HOST_ID,
  trackerMemberId: null,
  amountCents: 1500,
  covers: 'Hot pot and drinks',
  payByDays: 2,
  refundLine: 'until-pay-by',
  methods: ['venmo', 'paypal', 'zelle'],
  eventStart: EVENT_START,
  state: 'active',
  ...over,
});

export const SAMPLE_HANDLES: Handles = {
  venmo: 'sample-dee',
  paypal: 'sampledee',
  zelle: 'dee@sample.example',
};

/** The store, in memory, with the same rules the real one keeps. */
export function fakeFeeStore(
  seed: {
    fees?: EventFee[];
    handles?: Record<string, Handles>;
    payments?: FeePayment[];
  } = {},
) {
  const fees = new Map((seed.fees ?? []).map((fee) => [fee.id, { ...fee }]));
  const handles = new Map(Object.entries(seed.handles ?? {}));
  const payments: Array<
    FeePayment & {
      /** What they said, once the host has said otherwise. */
      saidMethod?: FeePayment['method'];
    }
  > = (seed.payments ?? []).map((p) => ({ ...p }));
  const trail: Array<{
    feeId: string | null;
    action: FeeAction;
    actor: string;
    meetupMemberId: string | null;
  }> = [];
  /** Refunded payments as they were, while the person pays again. */
  type Row = FeePayment & { saidMethod?: FeePayment['method'] };
  const earlier = new Map<FeePayment, Row[]>();
  const keepEarlier = (row: Row) => {
    earlier.set(row, [...(earlier.get(row) ?? []), { ...row }]);
  };
  const stepBack = (row: FeePayment) => {
    const was = earlier.get(row)?.pop();
    const { version } = row;
    Object.assign(
      row,
      was ?? {
        state: 'unpaid',
        method: null,
        amountCents: null,
        saidAt: null,
        saidMethod: null,
        settledAt: null,
        refundedAt: null,
      },
      // It only ever goes up, also when the rest goes back.
      { version },
    );
  };
  const codes = ['K7Q2', 'B9HS', 'M7WG', 'P4XD'];
  const paymentOf = (feeId: string, memberId: string) =>
    payments.find((p) => p.feeId === feeId && p.meetupMemberId === memberId);
  const store = {
    handlesOf: vi.fn(async (hostMemberId: string) => ({
      ...(handles.get(hostMemberId) ?? {}),
    })),
    saveHandles: vi.fn(async (hostMemberId: string, next: Handles) => {
      handles.set(hostMemberId, { ...handles.get(hostMemberId), ...next });
    }),
    changeHandles: vi.fn(async (hostMemberId: string, next: HandleChanges) => {
      const now: Handles = { ...handles.get(hostMemberId) };
      const gone: PayMethod[] = [];
      for (const method of PAY_METHODS) {
        const change = next[method];
        if (change && now[method] !== change.to) {
          if (now[method] !== change.from) {
            return 'changed' as const;
          }
          if (change.to === undefined) {
            delete now[method];
            gone.push(method);
          } else {
            now[method] = change.to;
          }
        }
      }
      if (Object.keys(now).length > 0) {
        handles.set(hostMemberId, now);
      } else {
        handles.delete(hostMemberId);
      }
      if (gone.length > 0) {
        trail.push({
          feeId: null,
          action: 'handles_delete',
          actor: hostMemberId,
          meetupMemberId: null,
        });
      }
      return 'saved' as const;
    }),
    deleteHandles: vi.fn(async (hostMemberId: string) => {
      if (handles.delete(hostMemberId)) {
        trail.push({
          feeId: null,
          action: 'handles_delete',
          actor: hostMemberId,
          meetupMemberId: null,
        });
      }
    }),
    feeForEvent: vi.fn(async (meetupEventId: string) =>
      [...fees.values()].find((fee) => fee.meetupEventId === meetupEventId),
    ),
    feeBySlug: vi.fn(async (slug: string) =>
      [...fees.values()].find((fee) => fee.slug === slug),
    ),
    feesForEvents: vi.fn(async (ids: string[]) =>
      [...fees.values()].filter((fee) => ids.includes(fee.meetupEventId)),
    ),
    feesToSettle: vi.fn(async (hostMemberId: string) =>
      [...fees.values()].filter(
        (fee) =>
          fee.hostMemberId === hostMemberId &&
          (fee.state === 'active' ||
            payments.some((p) => p.feeId === fee.id && p.state !== 'unpaid')),
      ),
    ),
    takeOffHome: vi.fn(async (feeId: string, actor: string, seen: Date) => {
      const fee = fees.get(feeId);
      if (fee?.hostMemberId !== actor) {
        return false;
      }
      fee.offHomeAt = seen;
      return true;
    }),
    refreshEventStart: vi.fn(async (feeId: string, eventStart: Date) => {
      const fee = fees.get(feeId);
      if (!fee || fee.eventStart.getTime() === eventStart.getTime()) {
        return false;
      }
      fee.eventStart = eventStart;
      return true;
    }),
    setFee: vi.fn(
      async (input: NewEventFee, actor: string, next: HandleChanges = {}) => {
        const now = handles.get(input.hostMemberId) ?? {};
        const stale = PAY_METHODS.filter((method) => {
          const change = next[method];
          return (
            change !== undefined &&
            now[method] !== change.to &&
            now[method] !== change.from
          );
        });
        if (stale.length > 0) {
          throw new HandlesChangedError(stale);
        }
        const existing = [...fees.values()].find(
          (fee) => fee.meetupEventId === input.meetupEventId,
        );
        if (existing && existing.hostMemberId !== input.hostMemberId) {
          throw new FeeOwnerError();
        }
        const fee: EventFee = {
          id: existing?.id ?? String(fees.size + 1),
          slug: existing?.slug ?? SLUG,
          trackerMemberId: existing?.trackerMemberId ?? null,
          state: 'active',
          ...input,
        };
        fees.set(fee.id, fee);
        trail.push({
          feeId: fee.id,
          action: existing?.state === 'active' ? 'change' : 'set',
          actor,
          meetupMemberId: null,
        });
        const after: Handles = { ...now };
        for (const method of PAY_METHODS) {
          after[method] = next[method]?.to ?? after[method];
        }
        if (PAY_METHODS.some((method) => after[method] !== undefined)) {
          handles.set(
            input.hostMemberId,
            // No key for a method that has none, as the real store answers.
            JSON.parse(JSON.stringify(after)) as Handles,
          );
        }
        return fee;
      },
    ),
    removeFee: vi.fn(async (feeId: string, actor: string) => {
      const fee = fees.get(feeId);
      if (!fee || fee.hostMemberId !== actor || fee.state !== 'active') {
        return false;
      }
      fee.state = 'removed';
      trail.push({ feeId, action: 'remove', actor, meetupMemberId: null });
      return true;
    }),
    openPayment: vi.fn(
      async (feeId: string, meetupMemberId: string, people: number) => {
        const fee = fees.get(feeId);
        if (!fee || fee.state !== 'active') {
          throw new Error('no active fee');
        }
        let row = paymentOf(feeId, meetupMemberId);
        if (!row) {
          row = {
            feeId,
            meetupMemberId,
            code: codes[payments.length % codes.length],
            state: 'unpaid',
            method: null,
            people,
            amountCents: null,
            openedAt: new Date('2026-12-02T00:00:00Z'),
            saidAt: null,
            settledAt: null,
            refundedAt: null,
            version: 0,
          };
          payments.push(row);
          trail.push({
            feeId,
            action: 'open',
            actor: meetupMemberId,
            meetupMemberId,
          });
        } else if (row.state === 'unpaid') {
          row.people = people;
        }
        return { ...row };
      },
    ),
    paymentOf: vi.fn(async (feeId: string, meetupMemberId: string) => {
      const row = paymentOf(feeId, meetupMemberId);
      return row ? { ...row } : undefined;
    }),
    sayPaid: vi.fn(
      async (
        feeId: string,
        meetupMemberId: string,
        method: PayMethod,
        people: number,
        amountCents: number,
      ) => {
        const row = paymentOf(feeId, meetupMemberId);
        const fee = fees.get(feeId);
        if (!row || fee?.state !== 'active') {
          return 'none' as const;
        }
        if (row.state === 'says_paid') {
          return 'already' as const;
        }
        if (row.state === 'paid') {
          return 'settled' as const;
        }
        if (fee.amountCents * people !== amountCents) {
          return 'changed' as const;
        }
        if (row.state === 'refunded') {
          keepEarlier(row);
        }
        row.state = 'says_paid';
        row.people = people;
        row.amountCents = amountCents;
        row.settledAt = null;
        row.refundedAt = null;
        row.method = method;
        row.saidMethod = null;
        row.notReceivedAt = null;
        row.saidAt = new Date('2026-12-06T20:00:00Z');
        row.version += 1;
        trail.push({
          feeId,
          action: 'say_paid',
          actor: meetupMemberId,
          meetupMemberId,
        });
        return 'said' as const;
      },
    ),
    unsay: vi.fn(async (feeId: string, meetupMemberId: string) => {
      const row = paymentOf(feeId, meetupMemberId);
      if (!row || fees.get(feeId)?.state !== 'active') {
        return 'none' as const;
      }
      if (row.state === 'unpaid') {
        return 'already' as const;
      }
      if (row.state !== 'says_paid') {
        return 'settled' as const;
      }
      stepBack(row);
      row.version += 1;
      trail.push({
        feeId,
        action: 'unsay',
        actor: meetupMemberId,
        meetupMemberId,
      });
      return 'unsaid' as const;
    }),
    tick: vi.fn(async (input: Tick) => {
      const fee = fees.get(input.feeId);
      if (!fee || fee.hostMemberId !== input.actor) {
        return false;
      }
      let row = paymentOf(input.feeId, input.meetupMemberId);
      const owed = fee.amountCents * input.people;
      if (input.action === 'mark-paid' && input.amountCents !== owed) {
        return false;
      }
      if (!row && input.action === 'mark-paid' && fee.state === 'active') {
        row = {
          feeId: input.feeId,
          meetupMemberId: input.meetupMemberId,
          code: codes[payments.length % codes.length],
          state: 'unpaid',
          method: null,
          people: input.people,
          amountCents: null,
          openedAt: null,
          saidAt: null,
          settledAt: null,
          refundedAt: null,
          version: 0,
        };
        payments.push(row);
      }
      if (!row || row.state !== input.expect || row.version !== input.version) {
        return false;
      }
      if (
        input.action !== 'mark-paid' &&
        (row.people !== input.people ||
          (row.amountCents ?? fee.amountCents * row.people) !==
            input.amountCents)
      ) {
        return false;
      }
      if (input.action === 'refund') {
        row.state = 'refunded';
        row.refundedAt = new Date('2026-12-07T21:00:00Z');
      } else if (input.action === 'undo' && row.state === 'refunded') {
        row.state = 'paid';
        row.refundedAt = null;
      } else if (
        input.action === 'undo' &&
        row.state === 'paid' &&
        row.saidAt !== null
      ) {
        row.state = 'says_paid';
        row.settledAt = null;
        row.method = row.saidMethod ?? row.method;
        row.saidMethod = null;
      } else if (input.action === 'undo') {
        stepBack(row);
      } else if (input.action === 'not-received') {
        stepBack(row);
        row.notReceivedAt = new Date('2026-12-07T21:00:00Z');
      } else {
        if (input.action === 'mark-paid') {
          if (row.state === 'refunded') {
            keepEarlier(row);
          }
          row.method = null;
          row.saidMethod = null;
          row.saidAt = null;
        }
        row.state = 'paid';
        row.people = input.people;
        row.amountCents = input.amountCents;
        row.settledAt = new Date('2026-12-07T21:00:00Z');
        row.refundedAt = null;
      }
      row.version += 1;
      trail.push({
        feeId: input.feeId,
        action:
          input.action === 'mark-paid'
            ? 'mark_paid'
            : input.action === 'not-received'
              ? 'not_received'
              : input.action,
        actor: input.actor,
        meetupMemberId: input.meetupMemberId,
      });
      return true;
    }),
    setPaidHow: vi.fn(async (input: PaidHow) => {
      const fee = fees.get(input.feeId);
      const row = paymentOf(input.feeId, input.meetupMemberId);
      if (
        fee?.hostMemberId !== input.actor ||
        row?.state !== 'paid' ||
        row.version !== input.version ||
        row.people !== input.people ||
        (row.amountCents ?? fee.amountCents * row.people) !== input.amountCents
      ) {
        return false;
      }
      if (row.method === input.method) {
        return true;
      }
      if (row.method !== input.seen) {
        return false;
      }
      if (row.saidAt !== null) {
        row.saidMethod ??= row.method;
      }
      row.method = input.method;
      trail.push({
        feeId: input.feeId,
        action: 'paid_how',
        actor: input.actor,
        meetupMemberId: input.meetupMemberId,
      });
      return true;
    }),
    paymentsOf: vi.fn(async (feeId: string) =>
      payments.filter((p) => p.feeId === feeId).map((p) => ({ ...p })),
    ),
  };
  return { store, fees, handles, payments, trail };
}
