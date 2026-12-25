/**
 * The no-shows a month's stored report names, seen beside our marks and the
 * staff's answers as they are now, for the workspace page. The rule is the
 * report's own (merge.ts). Pure: the caller reads (src/lib/noShows/facts.ts).
 *
 * The report is up to a day old. Where an answer or a mark is newer, the
 * entry is `behind`: said on the page, never guessed away. What Meetup says
 * is the report's; Meetup is not asked here.
 */
import type {
  EventRef,
  MemberRef,
  NoShowCasePayload,
  NoShowDifferencePayload,
  NoShowPayload,
} from '../reports/types.js';
import {
  ForgivenNoShow,
  LateDrop,
  MeetupSaid,
  NoShowDecision,
  NoShowForgiveness,
  Settled,
  SiteMark,
  SiteSays,
  differenceCounts,
  noShowKey,
  settle,
} from './merge.js';

/** Who gave an answer and when, and which one it is. */
interface Answered {
  by: string;
  at: Date;
  /** Grows with every answer of its kind about this person at this event. */
  version: number;
}
export type LiveDecision = NoShowDecision & Answered;
export type LiveForgiveness = NoShowForgiveness &
  Answered & {
    /**
     * Why a host forgave it (reason.ts), while that stands. Only for the
     * event's hosts and the Leadership Team.
     */
    reason?: string;
  };

/** Our side of some events, as it is now. */
export interface LiveSide {
  /** Our marks and decisions count only for events that start after this. */
  since: Date;
  marks: SiteMark[];
  decisions: LiveDecision[];
  forgiveness: LiveForgiveness[];
}

/**
 * What a no-show comes to. `none`: nobody has one there any more. `waiting`:
 * a late drop-out against Meetup's "attended", which counts only once
 * leadership says so.
 */
export type MarkOutcome =
  'waiting' | 'counted' | 'were-there' | 'forgiven' | 'none';

export interface MarkEntry {
  event: EventRef;
  member: MemberRef;
  /** What it comes to now, and in the report's numbers. */
  now: MarkOutcome;
  inReport: MarkOutcome;
  /** The report's numbers do not have the present outcome. */
  behind: boolean;
  /** Our site and Meetup differ, and leadership has not answered. */
  undecided: boolean;
  /** The same, when the report was built. */
  wasUndecided: boolean;
  /**
   * Our mark changed since the report, not because of an answer: its
   * numbers are behind, or the two places no longer differ.
   */
  changed: boolean;
  meetupSays: MeetupSaid;
  /** What our site says; under a decision, what it said before that. */
  siteSays: SiteSays;
  /** What our record says now, also one that does not count or was corrected. */
  siteNow: SiteSays;
  /** Our site and Meetup differ, now or in the report. */
  differs: boolean;
  /** A mark changed after the decision: it stands, and is asked again. */
  again: boolean;
  /** Who a forgiven one is forgiven by. */
  forgivenBy?: ForgivenNoShow['by'];
  /** Leadership's answer, while there is a difference. */
  decision?: LiveDecision;
  /** The last word on forgiving it, given or taken back. */
  forgiveness?: LiveForgiveness;
  /** Of every answer so far; 0 with none. */
  version: number;
}

/** What the report has about one entry. */
interface Reported {
  event: EventRef;
  member: MemberRef;
  meetupSays: MeetupSaid;
  siteSays: SiteSays;
  inReport: MarkOutcome;
  differs: boolean;
  undecided: boolean;
}

/** A stored entry is data from the database: one without its ids is left out. */
const isNamed = (x: unknown): x is { event: EventRef; member: MemberRef } => {
  const entry = x as { event?: EventRef; member?: MemberRef } | null;
  return (
    typeof entry?.event?.id === 'string' &&
    typeof entry.event.dateTime === 'string' &&
    typeof entry.member?.id === 'string'
  );
};

function listOf<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value.filter(isNamed) : [];
}

const keyOf = ({ event, member }: { event: EventRef; member: MemberRef }) =>
  noShowKey({ eventId: event.id, memberId: member.id });

/** What each side said about a counted one, by its source on a card. */
const SAID = {
  meetup: { meetupSays: 'no-show', siteSays: 'unmarked' },
  site: { meetupSays: 'unmarked', siteSays: 'no-show' },
  both: { meetupSays: 'no-show', siteSays: 'no-show' },
  'late-drop': { meetupSays: 'unmarked', siteSays: 'late-drop' },
} as const;

const outcomeOfDifference = (
  d: Pick<NoShowDifferencePayload, 'siteSays' | 'decision'>,
): MarkOutcome => {
  if (differenceCounts(d)) {
    return 'counted';
  }
  return d.decision ? 'were-there' : 'waiting';
};

const reportedDifferences = (
  differences: NoShowPayload['differences'],
): Reported[] =>
  listOf(differences).map((d) => ({
    event: d.event,
    member: d.member,
    meetupSays: d.meetupSays,
    siteSays: d.siteSays,
    inReport: outcomeOfDifference(d),
    differs: true,
    undecided: !d.decision,
  }));

/** Differences first, then the forgiven and the counted ones; each once. */
function reported(payload: NoShowPayload): Reported[] {
  const all = [
    ...reportedDifferences(payload.differences),
    ...listOf(payload.forgiven).map((f): Reported => ({
      event: f.event,
      member: f.member,
      meetupSays: f.meetupSays,
      siteSays: f.siteSays,
      inReport: 'forgiven',
      differs: false,
      undecided: false,
    })),
    ...payload.cases.flatMap(({ member, counted }) =>
      counted.flatMap(({ source, ...event }): Reported[] => {
        const entry = { event, member };
        return source && Object.hasOwn(SAID, source) && isNamed(entry)
          ? [
              {
                ...entry,
                ...SAID[source],
                inReport: 'counted',
                differs: false,
                undecided: false,
              },
            ]
          : [];
      }),
    ),
  ];
  const first = new Map<string, Reported>();
  for (const entry of all) {
    const key = keyOf(entry);
    if (!first.has(key)) {
      first.set(key, entry);
    }
  }
  return [...first.values()];
}

/** The events whose marks and answers markEntries needs. */
export const markEventIds = (payload: NoShowPayload): string[] => [
  ...new Set(reported(payload).map(({ event }) => event.id)),
];

/** As the bot saw it when the report was built; it is not looked up again. */
const sureDrop = (eventId: string, memberId: string): LateDrop => ({
  eventId,
  memberId,
  timing: 'inside',
  eventMoved: false,
  isHost: false,
});

function outcomeOf(settled: Settled): MarkOutcome {
  if (settled?.kind === 'difference') {
    return outcomeOfDifference(settled);
  }
  return settled?.kind ?? 'none';
}

function entriesOf(all: readonly Reported[], live: LiveSide): MarkEntry[] {
  const byKey = <T extends { eventId: string; memberId: string }>(list: T[]) =>
    new Map(list.map((x) => [noShowKey(x), x]));
  const marks = byKey(live.marks);
  const decisions = byKey(live.decisions);
  const forgiven = byKey(live.forgiveness);
  return all.map((entry): MarkEntry => {
    const { event, member, meetupSays, inReport } = entry;
    const key = keyOf(entry);
    const inUse = Date.parse(event.dateTime) > live.since.getTime();
    const mark = marks.get(key)?.answer;
    const site = inUse ? mark : undefined;
    const decision = inUse ? decisions.get(key) : undefined;
    const forgiveness = forgiven.get(key);
    const isDrop = site === undefined && entry.siteSays === 'late-drop';
    const settled = settle({
      meetup: meetupSays,
      site,
      ...(isDrop && { drop: sureDrop(event.id, member.id) }),
      decision,
      forgiveness,
    });
    const now = outcomeOf(settled);
    const unmarked = isDrop ? 'late-drop' : 'unmarked';
    const difference = settled?.kind === 'difference' ? settled : undefined;
    const behind = now !== inReport;
    const undecided = difference !== undefined && !difference.decision;
    // An answer on a staff page explains it; anything else is a new mark.
    const answered =
      difference?.decision !== undefined ||
      (settled?.kind === 'forgiven' && forgiveness?.forgiven === true) ||
      forgiveness?.forgiven === false;
    return {
      event,
      member,
      now,
      inReport,
      behind,
      undecided,
      wasUndecided: entry.undecided,
      changed: !answered && (behind || (entry.undecided && !undecided)),
      meetupSays,
      siteSays: difference?.siteSays ?? site ?? unmarked,
      siteNow: mark ?? unmarked,
      differs: entry.differs || difference !== undefined,
      again: difference?.again === true,
      ...(settled?.kind === 'forgiven' && { forgivenBy: settled.by }),
      ...(difference?.decision && { decision }),
      ...(forgiveness && { forgiveness }),
      version: (decisions.get(key)?.version ?? 0) + (forgiveness?.version ?? 0),
    };
  });
}

/** Everything the report names, in its order: differences, forgiven, counted. */
export const markEntries = (
  payload: NoShowPayload,
  live: LiveSide,
): MarkEntry[] => entriesOf(reported(payload), live);

/** Whether leadership has something to say: no answer yet, or a newer mark. */
export const isToDecide = (
  entry: Pick<MarkEntry, 'undecided' | 'again'>,
): boolean => entry.undecided || entry.again;

/** How many of a report's stored differences wait for leadership now. */
export const countToDecide = (
  differences: NoShowPayload['differences'],
  live: LiveSide,
): number =>
  entriesOf(reportedDifferences(differences), live).filter(isToDecide).length;

/**
 * A case without what stopped counting since its report was built. Never
 * with more: what counts now and did not then waits for the next report.
 *
 * Like the report, a month has a case only for someone with a no-show that
 * counts at one of its own events (`monthEventIds`). Without one, none is
 * left, however many older ones they have.
 */
export function caseNow(
  noShowCase: NoShowCasePayload,
  entries: readonly MarkEntry[],
  monthEventIds: readonly string[],
): NoShowCasePayload {
  const gone = new Set(
    entries
      .filter(
        (e) => e.member.id === noShowCase.member.id && e.now !== 'counted',
      )
      .map((e) => e.event.id),
  );
  const left = noShowCase.counted.filter((event) => !gone.has(event.id));
  if (left.length === noShowCase.counted.length) {
    return noShowCase;
  }
  const counted = left.some((event) => monthEventIds.includes(event.id))
    ? left
    : [];
  return {
    ...noShowCase,
    counted,
    classification: counted.length > 1 ? 'suspension' : 'warning',
  };
}
