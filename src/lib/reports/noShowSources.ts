/**
 * Puts Meetup's no-shows and our own together for a report: the month, then
 * each person's 12 months. The rule itself is src/lib/noShows/merge.ts; this
 * decides which events our marks may count for, and asks Meetup the few
 * questions the merge needs. Runs only with our side at hand
 * (openNoShowSiteFacts); a read that fails is thrown, so no report is saved.
 */
import dayjs from 'dayjs';
import { Logger } from 'tslog';

import { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import {
  getPaginatedData,
  mapWithConcurrency,
} from '../client/meetup/paginationHelper.js';
import {
  EventStatus,
  EventSummary,
  Rsvp,
  RsvpFilter,
} from '../client/meetup/types.js';
import { isCancelledEvent } from '../helpers/countedEvents.js';
import { wasNotThere } from '../noShows/attendance.js';
import type { NoShowSiteFacts } from '../noShows/facts.js';
import {
  ForgivenNoShow,
  LateDrop,
  MeetupMark,
  MeetupStatus,
  NoShowDecision,
  NoShowDifference,
  NoShowForgiveness,
  NoShowSource,
  SiteMark,
  SiteSays,
  differenceCounts,
  mergeNoShows,
  noShowKey,
} from '../noShows/merge.js';
import { MonthData, RSVP_FETCH_CONCURRENCY } from './meetupMonth.js';
import { MemberRef, NoShowSiteRead } from './types.js';

const logger = new Logger({ name: 'noShowSources' });

export type NoShowSourcesMeetup = Pick<
  GqlMeetupClient,
  'getEventForFees' | 'getEventRsvps' | 'getGroupMembersByIds'
>;

/** Shown for someone Meetup no longer names and the bot never saw. */
const UNKNOWN_NAME = 'A member';

/** What an older event is asked for: a yes there says nothing. */
const OLDER_RSVP_STATUSES: RsvpFilter['rsvpStatus'] = [
  'NO_SHOW',
  'ATTENDED',
  'EXCUSED_ABSENCE',
];

/**
 * A mark carries no event date. It is made an hour before the start at the
 * earliest, so one made this long before the 12 months is not worth asking
 * Meetup about; the event's own date still decides. How long after says
 * nothing: leadership can correct a mark at any time.
 */
const MARK_MARGIN_DAYS = 30;

const MEETUP_STATUS: Partial<Record<Rsvp['status'], MeetupStatus>> = {
  NO_SHOW: 'no-show',
  ATTENDED: 'attended',
  YES: 'yes',
  EXCUSED_ABSENCE: 'excused',
};

type KnownEvent = EventSummary & { status?: EventStatus };

export interface SourcedNoShow {
  event: EventSummary;
  member: MemberRef;
  source: NoShowSource;
}
type WithNames<T> = Omit<T, 'eventId' | 'memberId'> & {
  event: EventSummary;
  member: MemberRef;
};
export type NamedDifference = WithNames<NoShowDifference>;
export type NamedForgiven = WithNames<ForgivenNoShow>;

export interface MergedMonth {
  counted: SourcedNoShow[];
  differences: NamedDifference[];
  forgiven: NamedForgiven[];
  /** Event id -> everyone with a no-show recorded in either place, counted or not. */
  recorded: Map<string, Set<string>>;
  read: NoShowSiteRead;
}

/**
 * What waits for a decision, for the slash commands, which cannot show the
 * marks themselves; '' when none does. The month's own come first, in the
 * same words in both commands. The report also knows older ones, about the
 * people in it: they get a line of their own.
 */
export function waitingDifferencesText(
  differences:
    | readonly {
        event: { id: string };
        siteSays: SiteSays;
        decision?: 'count' | 'were-there';
        again?: true;
      }[]
    | undefined,
  monthEventIds: readonly string[],
): string {
  const waiting = (differences ?? []).filter((d) => !d.decision);
  const month = waiting.filter((d) => monthEventIds.includes(d.event.id));
  const older = waiting.length - month.length;
  const lines: string[] = [];
  const counting = month.filter(differenceCounts).length;
  if (counting > 0) {
    lines.push(
      counting === 1
        ? '1 mark differs between our site and Meetup. It counts as a no-show unless the Leadership Team decides they were there.'
        : `${counting} marks differ between our site and Meetup. ` +
            'They count as no-shows unless the Leadership Team decides they were there.',
    );
  }
  const dropped = month.length - counting;
  if (dropped > 0) {
    lines.push(
      dropped === 1
        ? '1 late drop-out differs from Meetup. It is not counted until the Leadership Team decides.'
        : `${dropped} late drop-outs differ from Meetup. They are not counted until the Leadership Team decides.`,
    );
  }
  if (older > 0) {
    lines.push(
      older === 1
        ? 'From earlier months: 1 more mark waits, about someone in this report.'
        : `From earlier months: ${older} more marks wait, about people in this report.`,
    );
  }
  const again = (differences ?? []).filter((d) => d.again).length;
  if (again > 0) {
    lines.push(
      again === 1
        ? '1 mark changed after the Leadership Team decided. Their decision stands until they look again.'
        : `${again} marks changed after the Leadership Team decided. Their decisions stand until they look again.`,
    );
  }
  return lines.join('\n');
}

const meetupMarks = (eventId: string, rsvps: readonly Rsvp[]): MeetupMark[] =>
  rsvps.flatMap(({ member, status }) => {
    const known = MEETUP_STATUS[status];
    return known ? [{ eventId, memberId: member.id, status: known }] : [];
  });

/**
 * The part of our side that may be used, given what Meetup says about each
 * event. Nothing for an event before the switch was first on, or one that is
 * not in `events`. Our no-shows and late drops also wait until Meetup says
 * the event is past, and never count for a cancelled one. "Here" and
 * "forgiven" do not wait: neither makes anyone a no-show. Leadership's
 * "count" waits like a no-show does; forgiving works for any of the events,
 * also for a no-show on Meetup from before the switch.
 */
function usable(
  since: Date,
  events: ReadonlyMap<string, KnownEvent>,
  side: {
    marks: readonly SiteMark[];
    lateDrops: readonly LateDrop[];
    decisions: readonly NoShowDecision[];
    forgiveness: readonly NoShowForgiveness[];
  },
): {
  marks: SiteMark[];
  lateDrops: LateDrop[];
  decisions: NoShowDecision[];
  forgiveness: NoShowForgiveness[];
} {
  const inUse = (eventId: string) => {
    const event = events.get(eventId);
    return event !== undefined && Date.parse(event.dateTime) > since.getTime();
  };
  const mayAccuse = (eventId: string) =>
    inUse(eventId) && isOverAndHeld(events.get(eventId));
  return {
    marks: side.marks.filter(({ answer, eventId }) => {
      return answer === 'no-show' ? mayAccuse(eventId) : inUse(eventId);
    }),
    lateDrops: side.lateDrops.filter((d) => mayAccuse(d.eventId)),
    decisions: side.decisions.filter(({ counts, eventId }) => {
      return counts ? mayAccuse(eventId) : inUse(eventId);
    }),
    forgiveness: side.forgiveness.filter((f) => events.has(f.eventId)),
  };
}

const isOverAndHeld = (event: KnownEvent): boolean =>
  event.status === 'PAST' && !isCancelledEvent(event);

/** Names for people Meetup did not list: the group's members now, then as last seen. */
async function namesFor(
  meetup: NoShowSourcesMeetup,
  facts: NoShowSiteFacts,
  known: ReadonlyMap<string, MemberRef>,
  memberIds: readonly string[],
): Promise<(memberId: string) => MemberRef> {
  const names = new Map(known);
  const missing = () => [...new Set(memberIds.filter((id) => !names.has(id)))];
  if (missing().length > 0) {
    (await meetup.getGroupMembersByIds(missing())).forEach((member) =>
      names.set(member.id, member),
    );
  }
  const gone = missing();
  if (gone.length > 0) {
    const stored = await facts.storedNames(gone);
    gone.forEach((id) =>
      names.set(id, {
        id,
        name: stored.get(id) ?? UNKNOWN_NAME,
        memberUrl: `https://www.meetup.com/members/${id}/`,
      }),
    );
  }
  return (memberId) => names.get(memberId);
}

/**
 * The month's no-shows from both places, as of `asOf`. `data` was read with
 * MERGED_MONTH_RSVP_STATUSES. At most one more Meetup call per 100 people
 * whom only our side has.
 */
export async function mergeMonthNoShows(
  meetup: NoShowSourcesMeetup,
  data: MonthData,
  facts: NoShowSiteFacts,
  asOf: Date,
): Promise<MergedMonth> {
  const eventIds = data.events.map((event) => event.id);
  const { seen, ...side } = await facts.forEvents(eventIds);
  const events = new Map<string, KnownEvent>(
    data.events
      .filter((event) => Date.parse(event.dateTime) < asOf.getTime())
      .map((event) => [event.id, event]),
  );
  const ours = usable(facts.since, events, side);
  const merged = mergeNoShows(
    [...events.keys()].flatMap((id) =>
      meetupMarks(id, data.rsvps.get(id) ?? []),
    ),
    ours.marks,
    ours.lateDrops,
    ours.decisions,
    ours.forgiveness,
  );

  const listed = new Map<string, MemberRef>(
    [...data.rsvps.values()].flat().map(({ member }) => [member.id, member]),
  );
  const nameOf = await namesFor(
    meetup,
    facts,
    listed,
    [...merged.counted, ...merged.differences, ...merged.forgiven].map(
      ({ memberId }) => memberId,
    ),
  );
  const named = <T extends { eventId: string; memberId: string }>({
    eventId,
    memberId,
    ...rest
  }: T) => ({
    ...rest,
    event: events.get(eventId),
    member: nameOf(memberId),
  });

  const recorded = new Map<string, Set<string>>();
  for (const { eventId, memberId } of [
    ...merged.counted,
    ...merged.differences,
    ...merged.forgiven,
  ]) {
    recorded.set(
      eventId,
      (recorded.get(eventId) ?? new Set<string>()).add(memberId),
    );
  }
  return {
    counted: merged.counted.map(named),
    differences: merged.differences.map(named),
    forgiven: merged.forgiven.map(named),
    recorded,
    read: { eventIds, ...seen },
  };
}

/**
 * Who said yes in the month and was not there, by our own marks: keys as
 * noShowKey. For the Hall of Fame's RSVP counts; Meetup's own no-shows have
 * no yes any more.
 */
export async function notThereInMonth(
  data: MonthData,
  facts: NoShowSiteFacts,
  asOf: Date,
): Promise<Set<string>> {
  const events = new Map<string, KnownEvent>(
    data.events
      .filter((event) => Date.parse(event.dateTime) < asOf.getTime())
      .map((event) => [event.id, event]),
  );
  const ours = usable(
    facts.since,
    events,
    await facts.forEvents([...events.keys()]),
  );
  const byKey = <T extends { eventId: string; memberId: string }>(
    list: readonly T[],
  ) => new Map(list.map((x) => [noShowKey(x), x]));
  const marks = byKey(ours.marks);
  const decisions = byKey(ours.decisions);
  const forgiveness = byKey(ours.forgiveness);
  return new Set(
    [...events.keys()]
      .flatMap((id) => meetupMarks(id, data.rsvps.get(id) ?? []))
      .filter((mark) => {
        const key = noShowKey(mark);
        return wasNotThere({
          meetup: mark.status,
          site: marks.get(key)?.answer,
          decision: decisions.get(key),
          forgiveness: forgiveness.get(key),
        });
      })
      .map(noShowKey),
  );
}

export interface OlderNoShows {
  /**
   * Each person's no-shows that count at events outside the month's list;
   * undefined for someone who has left the group, as Meetup's history is.
   */
  byMember: Map<string, EventSummary[] | undefined>;
  counted: {
    event: EventSummary;
    member: { id: string };
    source: NoShowSource;
  }[];
  differences: NamedDifference[];
  forgiven: NamedForgiven[];
}

/** One older event as Meetup has it now; undefined when Meetup no longer has it. */
async function readOlderEvent(
  meetup: NoShowSourcesMeetup,
  eventId: string,
  worthAsking: (event: KnownEvent) => boolean,
): Promise<{ event: KnownEvent; marks: MeetupMark[] } | undefined> {
  const found = await meetup.getEventForFees(eventId);
  if (!found) {
    logger.warn(
      `Event ${eventId} is not on Meetup any more; its check-in marks are left out`,
    );
    return undefined;
  }
  const { title, dateTime, eventUrl, status } = found;
  if (
    typeof title !== 'string' ||
    typeof dateTime !== 'string' ||
    Number.isNaN(Date.parse(dateTime)) ||
    typeof eventUrl !== 'string' ||
    typeof status !== 'string'
  ) {
    throw new Error('Meetup returned an event that cannot be read');
  }
  const event: KnownEvent = {
    id: eventId,
    title,
    dateTime,
    eventUrl,
    status: status as EventStatus,
  };
  if (!worthAsking(event)) {
    return { event, marks: [] };
  }
  const rsvps = await getPaginatedData(async (pagination) => {
    const result = await meetup.getEventRsvps(eventId, pagination, {
      rsvpStatus: OLDER_RSVP_STATUSES,
    });
    return result.event.rsvps;
  });
  return { event, marks: meetupMarks(eventId, rsvps) };
}

/**
 * Everyone's no-shows outside the month, from both places. `histories` is
 * what Meetup lists for each person (no-shows at past events before `asOf`).
 * The month's own events are left to mergeMonthNoShows (`month`), so nothing
 * is decided twice; everyone in `histories` has a no-show there, and their
 * name.
 *
 * An event where we have a no-show that Meetup did not list is read once,
 * however many people it concerns: two Meetup calls (one when the event
 * itself rules our mark out), plus one per further page of its list.
 */
export async function mergeOlderNoShows(
  meetup: NoShowSourcesMeetup,
  data: MonthData,
  facts: NoShowSiteFacts,
  asOf: Date,
  month: Pick<MergedMonth, 'counted'>,
  histories: ReadonlyMap<string, EventSummary[] | undefined>,
): Promise<OlderNoShows> {
  const inMonth = new Set(data.events.map((event) => event.id));
  const present = [...histories].flatMap(([id, events]) => {
    return events
      ? [{ id, events: events.filter((e) => !inMonth.has(e.id)) }]
      : [];
  });
  const side = await facts.forMembers(present.map(({ id }) => id));

  const events = new Map<string, KnownEvent>();
  const onMeetup: MeetupMark[] = [];
  present.forEach(({ id, events: listed }) =>
    listed.forEach((event) => {
      // The list is asked for past events only.
      events.set(event.id, { ...event, status: 'PAST' });
      onMeetup.push({ eventId: event.id, memberId: id, status: 'no-show' });
    }),
  );
  const listedOnMeetup = new Set(onMeetup.map(noShowKey));

  const from = Math.max(
    dayjs(asOf).subtract(12, 'month').valueOf(),
    facts.since.getTime(),
  );
  const oldest = dayjs(from).subtract(MARK_MARGIN_DAYS, 'day').valueOf();
  const toRead = new Set(
    [
      ...side.marks.filter(
        ({ answer, markedAt }) =>
          answer === 'no-show' && markedAt.getTime() >= oldest,
      ),
      ...side.lateDrops,
      // Counted by leadership: that stands when the marks have changed since.
      ...side.decisions.filter(({ counts }) => counts),
    ]
      .filter(
        (mark) =>
          !inMonth.has(mark.eventId) && !listedOnMeetup.has(noShowKey(mark)),
      )
      .map(({ eventId }) => eventId),
  );
  const inTime = ({ dateTime }: KnownEvent) => {
    const at = Date.parse(dateTime);
    return at > facts.since.getTime() && at < asOf.getTime();
  };
  const reads = await mapWithConcurrency(
    [...toRead],
    RSVP_FETCH_CONCURRENCY,
    (eventId) =>
      readOlderEvent(
        meetup,
        eventId,
        (event) => inTime(event) && isOverAndHeld(event),
      ),
  );
  const people = new Set(present.map(({ id }) => id));
  for (const read of reads) {
    if (read && inTime(read.event)) {
      events.set(read.event.id, read.event);
      onMeetup.push(...read.marks.filter((m) => people.has(m.memberId)));
    }
  }

  const ours = usable(facts.since, events, side);
  const merged = mergeNoShows(
    onMeetup,
    ours.marks,
    ours.lateDrops,
    ours.decisions,
    ours.forgiveness,
  );
  // Not from Meetup's lists of the month: only our side may have them there.
  const members = new Map<string, MemberRef>(
    month.counted.map(({ member }) => [member.id, member]),
  );
  const named = <T extends { eventId: string; memberId: string }>({
    eventId,
    memberId,
    ...rest
  }: T) => ({
    ...rest,
    event: events.get(eventId),
    member: members.get(memberId),
  });
  const counted = merged.counted.map(({ eventId, memberId, source }) => ({
    event: events.get(eventId),
    member: { id: memberId },
    source,
  }));
  return {
    byMember: new Map(
      [...histories].map(([id, listed]) => [
        id,
        listed &&
          counted.filter((c) => c.member.id === id).map(({ event }) => event),
      ]),
    ),
    counted,
    differences: merged.differences.map(named),
    forgiven: merged.forgiven.map(named),
  };
}
