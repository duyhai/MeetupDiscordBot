import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';
import { EVENT_LENGTH_MAX_MS, eventLengthMs } from '../hosts/eventLength.js';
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
 *
 * An event that is on now counts, from Meetup and from the copy alike.
 */

const logger = new Logger({ name: 'banEvents' });

/** How long each read may take, within the time there is in all. */
export const BAN_EVENTS_LINK_MS = 2_000;
export const BAN_EVENTS_COPY_MS = 2_000;
export const BAN_EVENTS_FEES_MS = 2_000;
export const BAN_EVENTS_NAMES_MS = 1_500;

/** The time for one whole look. */
export interface BanEventsTime {
  totalMs: number;
  /** How long Meetup may take before our daily copy answers instead. */
  liveMs: number;
  /** When the copy is read too, in case Meetup does not answer. */
  copyAfterMs: number;
}
/** Before a ban is saved: Meetup gets time to answer. */
export const BAN_EVENTS_STEP: BanEventsTime = {
  totalMs: 7_000,
  liveMs: 5_000,
  copyAfterMs: 1_000,
};
/** After it is saved: "Ban recorded." must not wait long. */
export const BAN_EVENTS_AFTER: BanEventsTime = {
  totalMs: 2_500,
  liveMs: 1_500,
  copyAfterMs: 300,
};

/** How long a failed or late answer from Meetup is remembered. */
export const BAN_EVENTS_FAILED_MS = 30_000;

/**
 * A read that, once it failed or was late, is not waited for again for
 * BAN_EVENTS_FAILED_MS. A late one that still gets its answer ends that.
 */
export function rememberFailure<T>(
  read: () => Promise<T>,
  now: () => number = () => Date.now(),
): { read(limitMs: number): Promise<T>; failed(): boolean } {
  let failedAt: number | undefined;
  const failed = () =>
    failedAt !== undefined && now() - failedAt < BAN_EVENTS_FAILED_MS;
  return {
    failed,
    async read(limitMs) {
      if (failed()) {
        throw new RangeError('failed a moment ago');
      }
      try {
        return await withDeadline(limitMs, async () => {
          const value = await read();
          failedAt = undefined;
          return value;
        });
      } catch (error: unknown) {
        failedAt = now();
        throw error;
      }
    },
  };
}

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
  /** ISO: its start and length, three hours when Meetup gave no length. */
  endsAt: string;
  /** It has started and has not ended. */
  onNow: boolean;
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
  now(): Date;
  /** The group's upcoming events from Meetup, each with all its hosts. */
  live(limitMs: number): Promise<HostEvent[]>;
  /** The same from the daily copy, only those any of these ids host. */
  copy(memberIds: string[], since: Date): Promise<UpcomingCopy | undefined>;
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

interface Listed {
  id: string;
  title: string;
  dateTime: string;
  duration?: string;
  eventUrl: string;
  otherHosts: string[];
}

/** The events that have not ended, soonest first; the same rule for both sources. */
function notEnded(events: Listed[], now: Date): BanEvent[] {
  return events
    .map(({ id, title, dateTime, duration, eventUrl, otherHosts }) => {
      const start = new Date(dateTime).getTime();
      const end = start + eventLengthMs(duration);
      return {
        id,
        title,
        eventUrl,
        startsAt: dateTime,
        otherHosts,
        start,
        end,
      };
    })
    .filter(({ end }) => end > now.getTime())
    .sort((a, b) => a.start - b.start)
    .map(({ start, end, ...event }) => ({
      ...event,
      endsAt: new Date(end).toISOString(),
      onNow: start <= now.getTime(),
    }));
}

function fromLive(
  live: HostEvent[],
  ids: ReadonlySet<string>,
  now: Date,
): Found {
  const theirs = live.filter((e) => e.hosts.some((h) => ids.has(h.id)));
  const name = theirs
    .flatMap((e) => e.hosts)
    .find((h) => ids.has(h.id) && h.name !== '')?.name;
  return {
    known: true,
    ...(name !== undefined && { name }),
    events: notEnded(
      theirs.map((e) => ({
        ...e,
        otherHosts: e.hosts.filter((h) => !ids.has(h.id)).map((h) => h.name),
      })),
      now,
    ),
  };
}

async function fromCopy(
  deps: BanEventsDeps,
  ids: ReadonlySet<string>,
  left: (ms: number) => number,
): Promise<Found | undefined> {
  const now = deps.now();
  const copy = await tryRead('daily copy', left(BAN_EVENTS_COPY_MS), () =>
    deps.copy([...ids], new Date(now.getTime() - EVENT_LENGTH_MAX_MS)),
  );
  const found = copy?.value;
  if (found === undefined) {
    return undefined;
  }
  const hostIds = new Map(found.events.map((e) => [e.id, e.hostIds]));
  const events = notEnded(
    found.events.map((e) => ({ ...e, otherHosts: [] })),
    now,
  );
  // Nothing in the copy is no answer: a newer event would not be in it.
  if (events.length === 0) {
    return undefined;
  }
  const hostsOf = (id: string) => hostIds.get(id) ?? [];
  const names = await tryRead('host names', left(BAN_EVENTS_NAMES_MS), () =>
    deps.names([...new Set(events.flatMap((e) => hostsOf(e.id)))]),
  );
  const nameOf = (id: string) => names?.value.get(id) ?? '';
  const name = [...ids].map(nameOf).find((n) => n !== '');
  return {
    known: true,
    ...(name !== undefined && { name }),
    copiedAt: found.at,
    events: events.map((e) => ({
      ...e,
      otherHosts: hostsOf(e.id)
        .filter((id) => !ids.has(id))
        .map(nameOf),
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
  left: (ms: number) => number,
): Promise<Map<string, BanEventFee>> {
  const payers = [...fees.values()].flatMap((f) => f.paid.map((p) => p.id));
  if (payers.length === 0) {
    return fees;
  }
  const names = await tryRead('names', left(BAN_EVENTS_NAMES_MS), () =>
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

async function withFees(
  deps: BanEventsDeps,
  found: Found,
  ids: ReadonlySet<string>,
  left: (ms: number) => number,
): Promise<BanEvents> {
  const { events } = found;
  if (events.length === 0) {
    return { ...found, feesKnown: true };
  }
  const read = await tryRead('fees', left(BAN_EVENTS_FEES_MS), () =>
    feesOf(deps, events, ids),
  );
  const fees = read && (await withPayers(deps, read.value, left));
  return {
    ...found,
    feesKnown: fees !== undefined,
    events: events.map((e) => {
      const fee = fees?.get(e.id);
      return fee ? { ...e, fee } : e;
    }),
  };
}

/**
 * Never rejects, and always answers within `time.totalMs`. While Meetup is
 * slow the copy and its fees are read beside it, so that answer is ready by
 * the time Meetup is given up on.
 */
export async function readBanEvents(
  deps: BanEventsDeps,
  accounts: BanAccounts,
  time: BanEventsTime = BAN_EVENTS_STEP,
): Promise<BanEvents> {
  const until = Date.now() + time.totalMs;
  const left = (ms: number) => Math.max(0, Math.min(ms, until - Date.now()));
  const linked = await tryRead('linked account', left(BAN_EVENTS_LINK_MS), () =>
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
  let copied: Promise<BanEvents> | undefined;
  const copy = () => {
    copied ??= fromCopy(deps, ids, left).then((found) => {
      return found === undefined
        ? { known: false as const }
        : withFees(deps, found, ids, left);
    });
    return copied;
  };
  const slow = setTimeout(() => {
    void copy();
  }, time.copyAfterMs);
  slow.unref?.();
  const liveMs = left(time.liveMs);
  const live = await tryRead('Meetup', liveMs, () => deps.live(liveMs));
  clearTimeout(slow);
  return live
    ? withFees(deps, fromLive(live.value, ids, deps.now()), ids, left)
    : copy();
}

/** Whether there is something to look at before the ban is saved. */
export const worthAsking = (found: BanEvents): boolean =>
  !found.known || found.events.length > 0;
