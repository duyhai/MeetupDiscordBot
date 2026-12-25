/**
 * The one rule for a no-show that two places can record: Meetup, and our own
 * check-in (with the late drop-outs the bot sees). Pure: no database, no
 * Meetup, no clock. The caller hands over only what may count: our no-shows
 * and late drops of events that are over and not cancelled.
 *
 * - Marked in either place counts, once per person and event.
 * - A clear contradiction counts nowhere until leadership decides it, and a
 *   decision holds only while both places still say what they said then, and
 *   the host has not marked the person again since (decisionHolds).
 * - Forgiven by the host, or excused on Meetup, does not count.
 * - A no-show that only our side has counts until leadership sets it aside:
 *   after a week the host cannot correct it any more.
 */

/** What Meetup says about one person at one event. A yes means "nobody marked them", never "came". */
export type MeetupStatus = 'no-show' | 'attended' | 'yes' | 'excused';

/**
 * What Meetup said when leadership decided. A yes and nobody on the list are
 * one thing here, `unmarked`: Meetup has no mark either way, and leaving the
 * list later does not change one.
 */
export type MeetupSaid = MeetupStatus | 'unmarked';

/** A check-in answer, as check-in stores it. */
export type SiteAnswer =
  'matched' | 'not-sure' | 'here' | 'no-show' | 'forgiven' | 'came-anyway';

interface AtEvent {
  eventId: string;
  memberId: string;
}

export interface MeetupMark extends AtEvent {
  status: MeetupStatus;
}

export interface SiteMark extends AtEvent {
  answer: SiteAnswer;
}

/** Someone who left the going list late. Counts by itself only when the bot is sure (isSureDrop). */
export interface LateDrop extends AtEvent {
  timing: 'inside' | 'straddles' | 'after-start';
  /** The event's time or place changed, so they may have left because of it. */
  eventMoved: boolean;
  /** One of the event's own hosts. */
  isHost: boolean;
}

/** What our side says in a difference. */
export type SiteSays = SiteAnswer | 'late-drop';

/** Leadership's answer to one difference, or to a no-show only our side has, with what each side said then. */
export interface NoShowDecision extends AtEvent {
  counts: boolean;
  meetupSaid: MeetupSaid;
  siteSaid: SiteSays;
  /** Our mark was made after this answer. */
  beforeMark?: true;
}

/**
 * Whether an answer still applies: both sides say what they said then, and
 * our mark is not a newer one. A host who changed it and put it back looked
 * again, so leadership is asked again. Meetup gives no time for its marks, so
 * the same on Meetup's side cannot be seen.
 */
export const decisionHolds = (
  decision: NoShowDecision | undefined,
  meetupSaid: MeetupSaid,
  siteSaid: SiteSays,
): boolean =>
  decision?.meetupSaid === meetupSaid &&
  decision.siteSaid === siteSaid &&
  decision.beforeMark !== true;

const CAME: readonly SiteSays[] = [
  'matched',
  'not-sure',
  'here',
  'came-anyway',
];

/**
 * Whether an answer about these two marks could ever apply (verdictOf): a
 * contradiction, or a no-show only our side has. Such a no-show is
 * `unmarked` on Meetup, never `yes`: saved as a yes it would look settled
 * and change nothing.
 */
export const canBeDecided = (
  meetupSaid: MeetupSaid,
  siteSaid: SiteSays,
): boolean => {
  if (meetupSaid === 'no-show') {
    return CAME.includes(siteSaid);
  }
  return (
    (meetupSaid === 'attended' || meetupSaid === 'unmarked') &&
    (siteSaid === 'no-show' || siteSaid === 'late-drop')
  );
};

/** Where a counted no-show was marked. */
export type NoShowSource = 'meetup' | 'site' | 'both' | 'late-drop';

export interface CountedNoShow extends AtEvent {
  source: NoShowSource;
}

export interface NoShowDifference extends AtEvent {
  meetupSays: MeetupStatus;
  siteSays: SiteSays;
  /** Absent while it waits: it then counts nowhere. */
  decision?: 'count' | 'do-not-count';
}

export interface ForgivenNoShow extends AtEvent {
  by: 'host' | 'meetup';
}

/** A no-show only our side has, which leadership decided not to count. */
export interface SetAsideNoShow extends AtEvent {
  siteSays: 'no-show' | 'late-drop';
}

export interface MergedNoShows {
  counted: CountedNoShow[];
  differences: NoShowDifference[];
  forgiven: ForgivenNoShow[];
  setAside: SetAsideNoShow[];
}

export const noShowKey = ({ eventId, memberId }: AtEvent): string =>
  `${eventId}:${memberId}`;

/** Left inside the last 2 days, the event had not moved, and not a host of it. */
const isSureDrop = (drop: LateDrop): boolean =>
  drop.timing === 'inside' && !drop.eventMoved && !drop.isHost;

/**
 * Meetup can list a person twice when a list changes while it is read. The
 * first of these it says is the one that stands.
 */
const MEETUP_ORDER: readonly MeetupStatus[] = [
  'excused',
  'no-show',
  'attended',
  'yes',
];

/** The sources that only our side has, and what it says there. */
const ONLY_OURS: Partial<Record<NoShowSource, SetAsideNoShow['siteSays']>> = {
  site: 'no-show',
  'late-drop': 'late-drop',
};

type Verdict =
  | { kind: 'counted'; source: NoShowSource }
  | {
      kind: 'difference';
      meetupSays: MeetupStatus;
      siteSays: SiteSays;
      /** Where the no-show in it was marked, for when leadership counts it. */
      source: NoShowSource;
    }
  | { kind: 'forgiven'; by: 'host' | 'meetup' }
  | undefined;

function verdictOf(
  meetup: MeetupStatus | undefined,
  answer: SiteAnswer | undefined,
  drop: LateDrop | undefined,
): Verdict {
  if (meetup === 'excused') {
    return { kind: 'forgiven', by: 'meetup' };
  }
  const onMeetup = meetup === 'no-show';
  if (answer === 'forgiven') {
    return onMeetup ? { kind: 'forgiven', by: 'host' } : undefined;
  }
  if (answer === 'no-show') {
    if (meetup === 'attended') {
      return {
        kind: 'difference',
        meetupSays: meetup,
        siteSays: answer,
        source: 'site',
      };
    }
    return { kind: 'counted', source: onMeetup ? 'both' : 'site' };
  }
  if (answer !== undefined) {
    // Every other answer means that they came.
    return onMeetup
      ? {
          kind: 'difference',
          meetupSays: meetup,
          siteSays: answer,
          source: 'meetup',
        }
      : undefined;
  }
  if (onMeetup) {
    return { kind: 'counted', source: 'meetup' };
  }
  if (drop === undefined || !isSureDrop(drop)) {
    return undefined;
  }
  return meetup === 'attended'
    ? {
        kind: 'difference',
        meetupSays: meetup,
        siteSays: 'late-drop',
        source: 'late-drop',
      }
    : { kind: 'counted', source: 'late-drop' };
}

export function mergeNoShows(
  meetupMarks: readonly MeetupMark[],
  siteMarks: readonly SiteMark[],
  lateDrops: readonly LateDrop[],
  decisions: readonly NoShowDecision[],
): MergedNoShows {
  const meetup = new Map<string, MeetupStatus>();
  for (const mark of meetupMarks) {
    const key = noShowKey(mark);
    const had = meetup.get(key);
    if (
      had === undefined ||
      MEETUP_ORDER.indexOf(mark.status) < MEETUP_ORDER.indexOf(had)
    ) {
      meetup.set(key, mark.status);
    }
  }
  const site = new Map(siteMarks.map((m) => [noShowKey(m), m.answer]));
  const drops = new Map(lateDrops.map((d) => [noShowKey(d), d]));
  const decided = new Map(decisions.map((d) => [noShowKey(d), d]));

  const merged: MergedNoShows = {
    counted: [],
    differences: [],
    forgiven: [],
    setAside: [],
  };
  // One look per person and event, however many lists name them.
  const people = new Map(
    [...meetupMarks, ...siteMarks, ...lateDrops].map(
      ({ eventId, memberId }) => [
        noShowKey({ eventId, memberId }),
        { eventId, memberId },
      ],
    ),
  );
  for (const [key, person] of people) {
    const verdict = verdictOf(meetup.get(key), site.get(key), drops.get(key));
    /** Leadership's answer, if it still holds. */
    const answerTo = (meetupSaid: MeetupSaid, siteSaid: SiteSays) => {
      const found = decided.get(key);
      return decisionHolds(found, meetupSaid, siteSaid) ? found : undefined;
    };
    if (verdict?.kind === 'counted') {
      const siteSays = ONLY_OURS[verdict.source];
      if (siteSays && answerTo('unmarked', siteSays)?.counts === false) {
        merged.setAside.push({ ...person, siteSays });
      } else {
        merged.counted.push({ ...person, source: verdict.source });
      }
    } else if (verdict?.kind === 'forgiven') {
      merged.forgiven.push({ ...person, by: verdict.by });
    } else if (verdict?.kind === 'difference') {
      const { meetupSays, siteSays, source } = verdict;
      const found = answerTo(meetupSays, siteSays);
      merged.differences.push({
        ...person,
        meetupSays,
        siteSays,
        ...(found && { decision: found.counts ? 'count' : 'do-not-count' }),
      });
      if (found?.counts) {
        merged.counted.push({ ...person, source });
      }
    }
  }
  return merged;
}
