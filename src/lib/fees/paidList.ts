import type {
  EventFee,
  FeePayment,
  PaymentState,
} from '../repositories/postgresEventFeeRepository.js';
import { METHOD_NAMES, PayMethod } from './feeRules.js';
import type { EventRsvps } from './rsvpRead.js';

export type PaidGroup =
  | 'says-paid'
  | 'not-paid'
  | 'paid'
  | 'refunded-going'
  | 'paid-not-going'
  | 'waitlist';
/** Top to bottom: the rows that need the host come first. */
export const PAID_GROUPS: readonly PaidGroup[] = [
  'says-paid',
  'not-paid',
  'paid',
  'refunded-going',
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

/** What the host can do to a row: its main button, and behind the name. */
export const TICK_ACTIONS = [
  'confirm',
  'not-received',
  'how',
  'mark-paid',
  'undo',
  'refund',
] as const;
export type TickAction = (typeof TICK_ACTIONS)[number];

/** How someone paid: a way the site knows, or cash. */
export type PaidWith = PayMethod | 'cash';
export const paidWithName = (method: PaidWith) => {
  return method === 'cash' ? 'Cash' : METHOD_NAMES[method];
};

/** What a press on a row is about: the amount and people it shows. */
export interface Quote {
  amountCents: number;
  people: number;
}

export interface PaidRow {
  meetupMemberId: string;
  name: string;
  group: PaidGroup;
  pill: PaidPill;
  /** The person and their guests. */
  people: number;
  /** What they owe now, or what was recorded when they (said they) paid. */
  amountCents: number;
  /** Null when nobody said how. */
  method: PaidWith | null;
  /** When they said they paid, were marked paid, or were refunded. */
  when: Date | null;
  /** Opened the pay page. */
  opened: boolean;
  /** Their code, once they have one. */
  code: string | null;
  /** On the event's going list now; null when Meetup could not say. */
  going: boolean | null;
  /** What they owe now, when that is more than was recorded. */
  owesNow?: Quote;
  /** The host said the money never came, and nothing was said since. */
  notReceived: boolean;
  /** Where "Not received" takes them. */
  withoutIt: 'not-paid' | 'refunded' | 'off-list';
  /** The main button on the row. */
  action: TickAction | null;
  /** The presses behind the name: every other one the state allows. */
  more: TickAction[];
  /** Every press the stored state allows, and what each is about. */
  can: Partial<Record<TickAction, Quote>>;
  /** Refunded, and going again: what they were given back, and when. */
  refund?: { amountCents: number; at: Date | null };
  /** The state the button acts on: a tick on any other state does nothing. */
  state: PaymentState;
  /** Which change of the row this is; 0 while nothing is stored. */
  version: number;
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

function groupOf(
  state: PaymentState,
  going: boolean | null,
  owesAgain: boolean,
): PaidGroup {
  switch (state) {
    case 'says_paid':
      // Still a question for the host when the person has left the event.
      return 'says-paid';
    case 'paid':
      return going === false ? 'paid-not-going' : 'paid';
    case 'refunded':
      return owesAgain ? 'refunded-going' : 'paid-not-going';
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

/**
 * The likeliest press, for the row's main button. A paid row offers the
 * refund when they left, when nobody is asked to pay any more, and when
 * Meetup cannot say who is going.
 */
function actionOf(
  state: PaymentState,
  going: boolean | null,
  asking: boolean,
  owesAgain: boolean,
): TickAction {
  switch (state) {
    case 'says_paid':
      return 'confirm';
    case 'paid':
      return going === true && asking ? 'undo' : 'refund';
    case 'refunded':
      return owesAgain ? 'mark-paid' : 'undo';
    default:
      return 'mark-paid';
  }
}

/** `recorded` is what the row stores, `owed` what they would pay now. */
function pressesOf(
  state: PaymentState,
  recorded: Quote,
  owed: Quote | undefined,
): PaidRow['can'] {
  switch (state) {
    case 'says_paid':
      return { confirm: recorded, 'not-received': recorded };
    case 'paid':
      return { how: recorded, undo: recorded, refund: recorded };
    case 'refunded':
      return { undo: recorded, ...(owed ? { 'mark-paid': owed } : {}) };
    default:
      return owed ? { 'mark-paid': owed } : {};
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
    'refunded-going': [],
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
      const live = goingById.get(id);
      // Refunded, and going again: they are asked to pay, as anyone is.
      const mayOwe = asking && going !== false && !hosts.has(id);
      const owesAgain = state === 'refunded' && mayOwe && live !== undefined;
      const storedPeople = payment?.people ?? 1;
      const recorded: Quote = {
        people: storedPeople,
        amountCents: payment?.amountCents ?? fee.amountCents * storedPeople,
      };
      const nowPeople = live?.people ?? storedPeople;
      const owed: Quote = {
        people: nowPeople,
        amountCents: fee.amountCents * nowPeople,
      };
      const { people, amountCents } =
        state === 'unpaid' || owesAgain ? owed : recorded;
      const standing = rsvps?.standingOf(id);
      if (
        (state === 'unpaid' || state === 'says_paid' || owesAgain) &&
        standing?.status === 'going' &&
        standing.guestsKnown === false
      ) {
        guestsUnknown = true;
      }
      const opened = payment?.openedAt != null;
      const action = actionOf(state, going, asking, owesAgain);
      // With Meetup down a refunded person may still be going again.
      const can = pressesOf(state, recorded, mayOwe ? owed : undefined);
      const dearer =
        (state === 'paid' || state === 'says_paid') &&
        mayOwe &&
        live !== undefined &&
        owed.amountCents > recorded.amountCents;
      const toldAt = payment?.notReceivedAt?.getTime();
      const row: PaidRow = {
        meetupMemberId: id,
        name: live?.name ?? waiting.get(id)?.name ?? names.get(id) ?? NO_NAME,
        group: groupOf(state, going, owesAgain),
        pill: pillOf(state, going, opened),
        people,
        amountCents,
        method: payment?.method ?? null,
        when:
          {
            unpaid: null,
            says_paid: payment?.saidAt,
            paid: payment?.settledAt,
            refunded: payment?.refundedAt,
          }[state] ?? null,
        opened,
        code: payment?.code ?? null,
        going,
        ...(dearer ? { owesNow: owed } : {}),
        notReceived:
          toldAt !== undefined &&
          (state === 'unpaid' ||
            (state === 'refunded' &&
              toldAt > (payment?.refundedAt?.getTime() ?? 0))),
        withoutIt: payment?.refundedBefore
          ? 'refunded'
          : mayOwe
            ? 'not-paid'
            : 'off-list',
        action,
        more: TICK_ACTIONS.filter(
          (press) => press !== action && can[press] !== undefined,
        ),
        can,
        state,
        version: payment?.version ?? 0,
        ...(owesAgain
          ? {
              refund: {
                amountCents: recorded.amountCents,
                at: payment?.refundedAt ?? null,
              },
            }
          : {}),
      };
      groups[row.group].push(row);
    }
  }
  for (const { meetupMemberId, name } of asking ? waiting.values() : []) {
    const payment = stored.get(meetupMemberId);
    const state = payment?.state ?? 'unpaid';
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
        notReceived: false,
        withoutIt: 'off-list',
        action: null,
        more: [],
        can: {},
        state,
        version: payment?.version ?? 0,
      });
    }
  }

  groups['says-paid'].sort(byWhen);
  groups['not-paid'].sort(
    (a, b) => Number(b.opened) - Number(a.opened) || byName(a, b),
  );
  groups.paid.sort(byWhen);
  groups['refunded-going'].sort(byWhen);
  groups['paid-not-going'].sort(byWhen);
  groups.waitlist.sort(byName);

  const asked = [
    ...groups['says-paid'].filter((row) => row.going !== false),
    ...groups['not-paid'],
    ...groups.paid,
    ...groups['refunded-going'],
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
