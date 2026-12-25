/** An attendee and up to ten guests. */
const GUESTS_MAX = 10;
export const RSVP_TTL_MS = 60_000;
const KEPT_EVENTS_MAX = 200;
/** What a person is called when the source gives no name for them. */
export const NO_NAME = 'A member';
const EVENT_ID = /^[0-9]{1,20}$/;

/**
 * The source answered, and there is no such event for fees: none with that
 * id, one of another group, or one that is still a draft. (A cancelled
 * event of ours is an answer with `cancelled` set, not this.) The
 * one rejection that is an answer and not an outage, so pages say 404 for
 * it and 503 for every other.
 */
export class EventNotFoundError extends Error {
  constructor() {
    super('no such event for fees');
    this.name = 'EventNotFoundError';
  }
}

export type RsvpStanding =
  | { status: 'going'; people: number; guestsKnown: boolean }
  | { status: 'waitlist' }
  | { status: 'none' };

/**
 * Who is going to one event, as fee pages need it. This is the whole of
 * what a pay page, the paid list or statement matching knows about RSVPs:
 * none of them imports a Meetup client or type. Meetup is one source of it
 * (wired in src/web/host/hostDeps.ts); an RSVP source of our own would be
 * another, and nothing under src/lib/fees or the pages would change.
 */
export interface EventRsvps {
  standingOf(meetupMemberId: string): RsvpStanding;
  going: Array<{ meetupMemberId: string; name: string; people: number }>;
  waitlist: Array<{ meetupMemberId: string; name: string }>;
  hostIds: string[];
  hosts: Array<{ meetupMemberId: string; name: string }>;
  title: string;
  startsAt: Date;
  /** When it ends, by its length; undefined when the source cannot say. */
  endsAt?: Date;
  eventUrl: string;
  /**
   * The event was cancelled at the source. Nobody is going or waiting (the
   * lists are empty), but the event and its hosts are still known, so a
   * fee that exists for it can be shown as cancelled and removed.
   */
  cancelled: boolean;
  /** The source says it is over. False for one that was cancelled. */
  ended: boolean;
}

/** What a source reports, before it is turned into answers. */
export interface EventRsvpFacts {
  title: string;
  startsAt: Date;
  endsAt?: Date;
  eventUrl: string;
  /** Cancelled at the source; `rsvps` is then ignored. */
  cancelled?: boolean;
  /** Over, by the source; not merely started. */
  ended?: boolean;
  hosts: Array<{ meetupMemberId: string; name: string }>;
  rsvps: Array<{
    meetupMemberId: string;
    name: string;
    status: 'going' | 'waitlist';
    /** null when the source cannot say how many guests they bring. */
    guests: number | null;
  }>;
}

/**
 * A guest count is believed only as a whole number from 0 to 10. Anything
 * else is "unknown": the person counts as one, and pages say the amount is
 * per person rather than show a total that might be wrong.
 */
export function buildEventRsvps(facts: EventRsvpFacts): EventRsvps {
  const standings = new Map<string, RsvpStanding>();
  const names = new Map<string, string>();
  const cancelled = facts.cancelled === true;
  for (const rsvp of cancelled ? [] : facts.rsvps) {
    names.set(rsvp.meetupMemberId, rsvp.name);
    if (rsvp.status === 'going') {
      const known =
        rsvp.guests !== null &&
        Number.isInteger(rsvp.guests) &&
        rsvp.guests >= 0 &&
        rsvp.guests <= GUESTS_MAX;
      standings.set(rsvp.meetupMemberId, {
        status: 'going',
        people: known ? 1 + (rsvp.guests ?? 0) : 1,
        guestsKnown: known,
      });
    } else if (standings.get(rsvp.meetupMemberId)?.status !== 'going') {
      standings.set(rsvp.meetupMemberId, { status: 'waitlist' });
    }
  }
  const going: EventRsvps['going'] = [];
  const waitlist: EventRsvps['waitlist'] = [];
  for (const [meetupMemberId, standing] of standings) {
    const name = names.get(meetupMemberId) ?? '';
    if (standing.status === 'going') {
      going.push({ meetupMemberId, name, people: standing.people });
    } else if (standing.status === 'waitlist') {
      waitlist.push({ meetupMemberId, name });
    }
  }
  return {
    standingOf: (meetupMemberId) =>
      standings.get(meetupMemberId) ?? { status: 'none' },
    going,
    waitlist,
    hostIds: facts.hosts.map((host) => host.meetupMemberId),
    hosts: facts.hosts,
    title: facts.title,
    startsAt: facts.startsAt,
    endsAt: facts.endsAt,
    eventUrl: facts.eventUrl,
    cancelled,
    ended: !cancelled && facts.ended === true,
  };
}

/**
 * Fresh from the source, kept 60 seconds per event, so a pay page reloaded
 * or opened by many people at once costs one read. Rejects when the source
 * cannot answer; such a rejection is not kept, and an answer past its 60
 * seconds is never served in its place. A failed read is "we cannot tell",
 * never "not going".
 *
 * "No such event" (EventNotFoundError) is an answer, and is kept for the
 * same 60 seconds: asking about an id that does not exist costs the source
 * one read a minute, not one per request.
 *
 * At most KEPT_EVENTS_MAX answers are kept. Past that, answers out of date
 * go first, then "no such event" ones; a live answer is never dropped to
 * make room, so cycling through ids cannot push a real event out and make
 * its page read the source again. A read that finds no room is served and
 * not kept.
 */
export function eventRsvpReader<T extends EventRsvps = EventRsvps>(
  read: (meetupEventId: string) => Promise<T>,
  options: { now?: () => number; ttlMs?: number } = {},
): (meetupEventId: string) => Promise<T> {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? RSVP_TTL_MS;
  const kept = new Map<
    string,
    { at: number; value: Promise<T>; missing: boolean }
  >();
  return async (meetupEventId) => {
    if (typeof meetupEventId !== 'string' || !EVENT_ID.test(meetupEventId)) {
      throw new RangeError('not a Meetup event id');
    }
    const hit = kept.get(meetupEventId);
    if (hit && now() - hit.at < ttlMs) {
      return hit.value;
    }
    const entry = { at: now(), value: read(meetupEventId), missing: false };
    kept.set(meetupEventId, entry);
    entry.value.catch((error: unknown) => {
      if (error instanceof EventNotFoundError) {
        entry.missing = true;
      } else if (kept.get(meetupEventId) === entry) {
        kept.delete(meetupEventId);
      }
    });
    if (kept.size > KEPT_EVENTS_MAX) {
      for (const [key, value] of kept) {
        if (now() - value.at >= ttlMs) {
          kept.delete(key);
        }
      }
      // Still too many inside one minute: "no such event" answers go,
      // oldest first, but never the one just asked for.
      for (const [key, value] of kept) {
        if (kept.size <= KEPT_EVENTS_MAX) {
          break;
        }
        if (value.missing && value !== entry) {
          kept.delete(key);
        }
      }
      // Only live answers are left: this one is served and not kept.
      if (kept.size > KEPT_EVENTS_MAX) {
        kept.delete(meetupEventId);
      }
    }
    return entry.value;
  };
}
