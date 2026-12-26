import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';
import type { HostEvent } from '../hosts/hostEvents.js';
import type { ReadLimit } from '../repositories/dashboardPool.js';
import type { PostgresEventFeeRepository } from '../repositories/postgresEventFeeRepository.js';
import type { UpcomingCopy } from '../repositories/postgresSnapshotRepository.js';

/**
 * The events someone hosts or co-hosts that are still to come, read before a
 * ban is saved and again for the next steps after it. It only reads, and it
 * never stands in the way: whatever fails or is slow is an answer of its own.
 *
 * Meetup's upcoming events are read for the whole group and matched on each
 * event's own list of hosts, so an event they only co-host is found too.
 * Meetup's filter by host is not used: nobody has checked that it does that.
 * Meetup's answer has no word for who is the host and who a co-host.
 */

const logger = new Logger({ name: 'banEvents' });

/** How long each read may take; one after the other, so at most their sum. */
export const BAN_EVENTS_LINK_MS = 2_000;
export const BAN_EVENTS_LIVE_MS = 5_000;
export const BAN_EVENTS_COPY_MS = 2_000;
export const BAN_EVENTS_FEES_MS = 2_000;

/**
 * How long the database may spend on one of these reads. It ends a late one
 * itself, so its connection is back about when the page gives up on it.
 */
export const BAN_EVENTS_READ: ReadLimit = { timeoutMs: 1_500 };

export interface BanEventFee {
  amountCents: number;
  /** The person set it, so people pay them. Else it is another host's, and no payment is read. */
  own: boolean;
  /** Marked paid by the host; a name we don't have is ''. */
  paid: { id: string; name: string }[];
  paidCents: number;
  /** Says they paid, and the host has not confirmed it. Counted, never named. */
  saysPaid: number;
}

export interface BanEvent {
  id: string;
  title: string;
  eventUrl: string;
  /** ISO. */
  startsAt: string;
  /** Everyone else who hosts it; a name we don't have is ''. */
  otherHosts: string[];
  fee?: BanEventFee;
}

export type BanEvents =
  | { known: false }
  | {
      known: true;
      /** Soonest first. */
      events: BanEvent[];
      /** False: whether these events have a fee could not be read. */
      feesKnown: boolean;
      /** Set when Meetup did not answer: when our daily copy was made. */
      copiedAt?: Date;
      /** Their name on Meetup, when it was read. */
      name?: string;
    };

/** The accounts to look for: a ban can hold several. */
export interface BanAccounts {
  meetupIds: string[];
  discordIds: string[];
}

export interface BanEventsDeps {
  /** The group's upcoming events from Meetup, each with all its hosts. */
  live(): Promise<HostEvent[]>;
  /** The same from the daily copy, only those any of these ids host. */
  copy(memberIds: string[]): Promise<UpcomingCopy | undefined>;
  linkedMeetupId(discordUserId: string): Promise<string | undefined>;
  /** Whether event fees are On for anyone at all. */
  feesOn(): Promise<boolean>;
  fees(): Promise<
    Pick<PostgresEventFeeRepository, 'feesForEvents' | 'paymentsOf'>
  >;
  /** Stored member names by Meetup id. */
  names(memberIds: string[]): Promise<ReadonlyMap<string, string>>;
}

/** The read's answer, or undefined when it fails or takes over `ms`. */
async function tryRead<T>(
  what: string,
  ms: number,
  read: () => Promise<T>,
): Promise<{ value: T } | undefined> {
  try {
    return { value: await withDeadline(ms, read) };
  } catch (error: unknown) {
    logger.warn(
      `Events before a ban, ${what}: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  }
}

type Found = Omit<Extract<BanEvents, { known: true }>, 'feesKnown'>;

async function hosted(
  deps: BanEventsDeps,
  ids: ReadonlySet<string>,
): Promise<Found | undefined> {
  const live = await tryRead('Meetup', BAN_EVENTS_LIVE_MS, () => deps.live());
  if (live) {
    const theirs = live.value.filter((e) => e.hosts.some((h) => ids.has(h.id)));
    const name = theirs
      .flatMap((e) => e.hosts)
      .find((h) => ids.has(h.id) && h.name !== '')?.name;
    return {
      known: true,
      ...(name !== undefined && { name }),
      events: theirs.map((e) => ({
        id: e.id,
        title: e.title,
        eventUrl: e.eventUrl,
        startsAt: e.dateTime,
        otherHosts: e.hosts.filter((h) => !ids.has(h.id)).map((h) => h.name),
      })),
    };
  }
  const copy = await tryRead('daily copy', BAN_EVENTS_COPY_MS, async () => {
    const found = await deps.copy([...ids]);
    // Nothing in the copy is no answer: a newer event would not be in it.
    if (found === undefined || found.events.length === 0) {
      return undefined;
    }
    const others = [...new Set(found.events.flatMap((e) => e.hostIds))];
    const names = await deps
      .names(others.filter((id) => !ids.has(id)))
      .catch(() => new Map<string, string>());
    return { found, names };
  });
  if (copy?.value === undefined) {
    return undefined;
  }
  const { found, names } = copy.value;
  return {
    known: true,
    copiedAt: found.at,
    events: found.events.map((e) => ({
      id: e.id,
      title: e.title,
      eventUrl: e.eventUrl,
      startsAt: e.dateTime,
      otherHosts: e.hostIds
        .filter((id) => !ids.has(id))
        .map((id) => names.get(id) ?? ''),
    })),
  };
}

/** Each event's fee, by event id. One query at a time: the pool is small. */
async function feesOf(
  deps: BanEventsDeps,
  events: BanEvent[],
  ids: ReadonlySet<string>,
): Promise<Map<string, BanEventFee>> {
  const byEvent = new Map<string, BanEventFee>();
  if (!(await deps.feesOn())) {
    return byEvent;
  }
  const until = Date.now() + BAN_EVENTS_FEES_MS;
  const store = await deps.fees();
  for (const fee of await store.feesForEvents(
    events.map((e) => e.id),
    BAN_EVENTS_READ,
  )) {
    // Nobody waits for the answer any more: ask the database nothing else.
    if (Date.now() >= until) {
      throw new RangeError('out of time');
    }
    const own = ids.has(fee.hostMemberId);
    // eslint-disable-next-line no-await-in-loop -- one read at a time, on purpose
    const payments = own ? await store.paymentsOf(fee.id, BAN_EVENTS_READ) : [];
    const paid = payments.filter((p) => p.state === 'paid');
    const saysPaid = payments.filter((p) => p.state === 'says_paid').length;
    // A removed fee matters only to whoever paid it.
    if (fee.state === 'active' || paid.length + saysPaid > 0) {
      byEvent.set(fee.meetupEventId, {
        amountCents: fee.amountCents,
        own,
        paid: paid.map((p) => ({ id: p.meetupMemberId, name: '' })),
        paidCents: paid.reduce(
          (sum, p) => sum + (p.amountCents ?? fee.amountCents * p.people),
          0,
        ),
        saysPaid,
      });
    }
  }
  return byEvent;
}

async function withPayers(
  deps: BanEventsDeps,
  fees: Map<string, BanEventFee>,
): Promise<Map<string, BanEventFee>> {
  const payers = [...fees.values()].flatMap((f) => f.paid.map((p) => p.id));
  if (payers.length === 0) {
    return fees;
  }
  const names = await tryRead('names', BAN_EVENTS_FEES_MS, () =>
    deps.names([...new Set(payers)]),
  );
  return new Map(
    [...fees].map(([id, fee]) => [
      id,
      {
        ...fee,
        paid: fee.paid.map((p) => ({
          ...p,
          name: names?.value.get(p.id) ?? '',
        })),
      },
    ]),
  );
}

/** Never rejects, and always answers in time. */
export async function readBanEvents(
  deps: BanEventsDeps,
  accounts: BanAccounts,
): Promise<BanEvents> {
  const linked = await tryRead('linked account', BAN_EVENTS_LINK_MS, () =>
    Promise.all(accounts.discordIds.map((id) => deps.linkedMeetupId(id))),
  );
  if (linked === undefined) {
    return { known: false };
  }
  const ids = new Set(
    [...accounts.meetupIds, ...linked.value].filter(
      (id): id is string => typeof id === 'string' && id !== '',
    ),
  );
  if (ids.size === 0) {
    return { known: true, feesKnown: true, events: [] };
  }
  const found = await hosted(deps, ids);
  if (found === undefined) {
    return { known: false };
  }
  const events = [...found.events].sort(
    (a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
  );
  if (events.length === 0) {
    return { ...found, feesKnown: true, events };
  }
  const read = await tryRead('fees', BAN_EVENTS_FEES_MS, () =>
    feesOf(deps, events, ids),
  );
  const fees = read && (await withPayers(deps, read.value));
  return {
    ...found,
    feesKnown: fees !== undefined,
    events: events.map((e) => {
      const fee = fees?.get(e.id);
      return fee ? { ...e, fee } : e;
    }),
  };
}

/** Whether there is something to look at before the ban is saved. */
export const worthAsking = (found: BanEvents): boolean =>
  !found.known || found.events.length > 0;
