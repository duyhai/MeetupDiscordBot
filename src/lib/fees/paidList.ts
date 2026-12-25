import type {
  EventFee,
  FeePayment,
  PaymentState,
} from '../repositories/postgresEventFeeRepository.js';
import { METHOD_NAMES } from './feeRules.js';
import type { EventRsvps } from './rsvpRead.js';

export type PaidGroup =
  'says-paid' | 'not-paid' | 'paid' | 'paid-not-going' | 'waitlist';
/** Top to bottom: the rows that need the host come first. */
export const PAID_GROUPS: readonly PaidGroup[] = [
  'says-paid',
  'not-paid',
  'paid',
  'paid-not-going',
  'waitlist',
];

export type PaidPill =
  | 'Says paid'
  | 'Not paid'
  | 'Not opened yet'
  | 'Paid'
  | 'Paid, not going'
  | 'Refunded'
  | 'Waitlist';

/** What the host can do to a row: the one button on it. */
export const TICK_ACTIONS = ['confirm', 'mark-paid', 'undo', 'refund'] as const;
export type TickAction = (typeof TICK_ACTIONS)[number];

export interface PaidRow {
  meetupMemberId: string;
  name: string;
  group: PaidGroup;
  pill: PaidPill;
  /** The person and their guests. */
  people: number;
  /** What they owe now, or what was recorded when they were marked paid. */
  amountCents: number;
  /** 'Venmo', 'Cash'; null when nobody said how. */
  method: string | null;
  /** When they said they paid, or were marked paid. */
  when: Date | null;
  /** Opened the pay page. */
  opened: boolean;
  /** Their code, once they have one. */
  code: string | null;
  /** On the event's going list now; null when Meetup could not say. */
  going: boolean | null;
  action: TickAction | null;
  /** The state the button acts on: a tick on any other state does nothing. */
  state: PaymentState;
}

export interface PaidList {
  groups: Record<PaidGroup, PaidRow[]>;
  /** Of the people asked to pay (going, hosts left out): how many paid. */
  peoplePaid: number;
  peopleAsked: number;
  paidCents: number;
  expectedCents: number;
  /** Someone's guests are unknown, so their amount is for one person. */
  guestsUnknown: boolean;
}

const NO_NAME = 'A member';

function groupOf(state: PaymentState, going: boolean | null): PaidGroup {
  switch (state) {
    case 'says_paid':
      // Still a question for the host when the person has left the event.
      return 'says-paid';
    case 'paid':
      return going === false ? 'paid-not-going' : 'paid';
    case 'refunded':
      // Refunded and going (again): not paid.
      return going === true ? 'not-paid' : 'paid-not-going';
    default:
      return 'not-paid';
  }
}

function pillOf(
  state: PaymentState,
  going: boolean | null,
  opened: boolean,
): PaidPill {
  switch (state) {
    case 'says_paid':
      return 'Says paid';
    case 'paid':
      return going === false ? 'Paid, not going' : 'Paid';
    case 'refunded':
      return 'Refunded';
    default:
      return opened ? 'Not paid' : 'Not opened yet';
  }
}

function actionOf(state: PaymentState, going: boolean | null): TickAction {
  switch (state) {
    case 'says_paid':
      return 'confirm';
    case 'paid':
      return going === false ? 'refund' : 'undo';
    case 'refunded':
      return 'undo';
    default:
      return 'mark-paid';
  }
}

const at = (row: PaidRow) => row.when?.getTime() ?? 0;
const byName = (a: PaidRow, b: PaidRow) =>
  a.name.localeCompare(b.name, 'en') ||
  a.meetupMemberId.localeCompare(b.meetupMemberId);
const byWhen = (a: PaidRow, b: PaidRow) => at(a) - at(b) || byName(a, b);

/**
 * One event's paid list, from the live RSVPs and the stored rows.
 *
 * With `rsvps` undefined (the source cannot say who is going) only stored
 * rows are listed, by their own state: nobody is called "not going", and
 * the totals count those rows alone. `names` fills in people the RSVPs do
 * not name, such as someone who paid and then left.
 *
 * The event's hosts are not asked to pay, so they are listed only when
 * there is a payment of theirs to settle. For a fee that is `removed`
 * nobody is asked any more, and unpaid people are left out.
 */
export function buildPaidList(
  fee: Pick<EventFee, 'amountCents' | 'state'>,
  payments: readonly FeePayment[],
  rsvps: EventRsvps | undefined,
  names: ReadonlyMap<string, string> = new Map(),
): PaidList {
  const asking = fee.state === 'active' && rsvps?.cancelled !== true;
  const stored = new Map(payments.map((p) => [p.meetupMemberId, p]));
  const goingById = new Map(rsvps?.going.map((g) => [g.meetupMemberId, g]));
  const waiting = new Map(rsvps?.waitlist.map((w) => [w.meetupMemberId, w]));
  const hosts = new Set(rsvps?.hostIds);
  const groups: PaidList['groups'] = {
    'says-paid': [],
    'not-paid': [],
    paid: [],
    'paid-not-going': [],
    waitlist: [],
  };
  let guestsUnknown = false;

  const isGoing = (id: string): boolean | null => {
    if (rsvps === undefined) {
      return null;
    }
    return goingById.has(id) || hosts.has(id);
  };

  for (const id of new Set([...goingById.keys(), ...stored.keys()])) {
    const payment = stored.get(id);
    const state = payment?.state ?? 'unpaid';
    const going = isGoing(id);
    // Nothing to settle, and nobody who is asked to pay.
    const skip =
      state === 'unpaid' && (!asking || going === false || hosts.has(id));
    if (!skip) {
      const settled = state === 'paid' || state === 'refunded';
      const live = goingById.get(id);
      const people =
        settled || live === undefined ? (payment?.people ?? 1) : live.people;
      const standing = rsvps?.standingOf(id);
      if (
        !settled &&
        standing?.status === 'going' &&
        standing.guestsKnown === false
      ) {
        guestsUnknown = true;
      }
      const opened = payment?.openedAt != null;
      const method = payment?.method ?? null;
      const row: PaidRow = {
        meetupMemberId: id,
        name: live?.name ?? waiting.get(id)?.name ?? names.get(id) ?? NO_NAME,
        group: groupOf(state, going),
        pill: pillOf(state, going, opened),
        people,
        amountCents:
          (settled ? payment?.amountCents : null) ?? fee.amountCents * people,
        method:
          method === null
            ? null
            : method === 'cash'
              ? 'Cash'
              : METHOD_NAMES[method],
        when:
          (settled
            ? payment?.settledAt
            : state === 'says_paid'
              ? payment?.saidAt
              : null) ?? null,
        opened,
        code: payment?.code ?? null,
        going,
        action: actionOf(state, going),
        state,
      };
      groups[row.group].push(row);
    }
  }
  for (const { meetupMemberId, name } of asking ? waiting.values() : []) {
    const state = stored.get(meetupMemberId)?.state ?? 'unpaid';
    if (state === 'unpaid' && !hosts.has(meetupMemberId)) {
      groups.waitlist.push({
        meetupMemberId,
        name,
        group: 'waitlist',
        pill: 'Waitlist',
        people: 1,
        amountCents: fee.amountCents,
        method: null,
        when: null,
        opened: false,
        code: null,
        going: false,
        action: null,
        state,
      });
    }
  }

  groups['says-paid'].sort(byWhen);
  groups['not-paid'].sort(
    (a, b) => Number(b.opened) - Number(a.opened) || byName(a, b),
  );
  groups.paid.sort(byWhen);
  groups['paid-not-going'].sort(byWhen);
  groups.waitlist.sort(byName);

  const asked = [
    ...groups['says-paid'].filter((row) => row.going !== false),
    ...groups['not-paid'],
    ...groups.paid,
  ];
  const sum = (rows: readonly PaidRow[]) =>
    rows.reduce((total, row) => total + row.amountCents, 0);
  return {
    groups,
    peoplePaid: groups.paid.length,
    peopleAsked: asked.length,
    paidCents: sum(groups.paid),
    expectedCents: sum(asked),
    guestsUnknown,
  };
}

/** The row of one person, wherever it is. */
export function rowOf(
  list: PaidList,
  meetupMemberId: string,
): PaidRow | undefined {
  return PAID_GROUPS.flatMap((group) => list.groups[group]).find(
    (row) => row.meetupMemberId === meetupMemberId,
  );
}
