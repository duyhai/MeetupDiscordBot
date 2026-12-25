/**
 * The one rule for a no-show that two places can record: Meetup, and our own
 * check-in (with the late drop-outs the bot sees). Pure: no database, no
 * Meetup, no clock. The caller hands over only what may count: our no-shows
 * and late drops of events that are over and not cancelled.
 *
 * - Marked in either place counts, once per person and event.
 * - It counts at once, also when the other place says they came. Leadership
 *   is then asked, and can say that they were there. It has the last word:
 *   when a mark changes after its answer, the answer still stands, and
 *   leadership is asked again (`again`).
 * - A late drop-out is nobody's mark: against Meetup's "attended" it counts
 *   nowhere until leadership decides.
 * - A no-show stays on record. Forgiven by a host or by leadership, or
 *   excused on Meetup, it does not count. Once leadership counted one, or
 *   took a forgiveness back, only leadership can forgive it.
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

/** What our side says in a difference. `unmarked`: nobody marked them. */
export type SiteSays = SiteAnswer | 'late-drop' | 'unmarked';

/**
 * Leadership's answer to one difference, with what each side said then.
 * Counting it also makes our own record a no-show; `siteSaid` keeps what the
 * record said before.
 */
export interface NoShowDecision extends AtEvent {
  counts: boolean;
  meetupSaid: MeetupSaid;
  siteSaid: SiteSays;
  /** Our mark was made after this answer. */
  beforeMark?: true;
}

/** Who a forgiveness, or taking one back, is by. */
export type ForgivenessRole = 'host' | 'leadership';

/** The last word on forgiving one no-show: it stands, or it was taken back. */
export interface NoShowForgiveness extends AtEvent {
  forgiven: boolean;
  role: ForgivenessRole;
}

/**
 * What our record must say while leadership's answer is in force: counting
 * corrects it to a no-show. Without a record there is nothing to correct.
 */
export function recordAfter({
  counts,
  siteSaid,
}: Pick<NoShowDecision, 'counts' | 'siteSaid'>): SiteSays {
  return counts && siteSaid !== 'late-drop' && siteSaid !== 'unmarked'
    ? 'no-show'
    : siteSaid;
}

/**
 * Whether nothing changed since the answer: both sides say what it left
 * them saying, and our mark is not a newer one. A host who changed it and
 * put it back looked again, so leadership is asked again. Meetup gives no
 * time for its marks, so the same on Meetup's side cannot be seen.
 */
export const decisionHolds = (
  decision: NoShowDecision,
  meetupSays: MeetupSaid,
  siteSays: SiteSays,
): boolean =>
  decision.meetupSaid === meetupSays &&
  recordAfter(decision) === siteSays &&
  decision.beforeMark !== true;

/**
 * What both sides say once leadership took a forgiveness back: an excuse on
 * Meetup or a host's forgiveness is the no-show it was about.
 */
export function withoutForgiveness<M extends MeetupSaid, S extends SiteSays>(
  meetupSays: M,
  siteSays: S,
): { meetupSays: M | 'no-show'; siteSays: S | 'no-show' } {
  return {
    meetupSays: meetupSays === 'excused' ? 'no-show' : meetupSays,
    siteSays: siteSays === 'forgiven' ? 'no-show' : siteSays,
  };
}

/** Whether leadership took a forgiveness back, and nobody forgave it since. */
export const isTakenBack = (
  forgiveness: Pick<NoShowForgiveness, 'forgiven' | 'role'> | null | undefined,
): boolean => forgiveness?.role === 'leadership' && !forgiveness.forgiven;

/** Whether these two marks contradict each other: what a first answer is about. */
export function canBeDecided(
  meetupSaid: MeetupSaid,
  siteSaid: SiteSays,
): boolean {
  return meetupSaid === 'no-show'
    ? ['matched', 'not-sure', 'here', 'came-anyway'].includes(siteSaid)
    : meetupSaid === 'attended' &&
        (siteSaid === 'no-show' || siteSaid === 'late-drop');
}

/**
 * Whether a difference counts as a no-show: leadership's answer, and before
 * that a mark on either side. A late drop-out waits for the answer.
 */
export const differenceCounts = (d: {
  siteSays: SiteSays;
  decision?: 'count' | 'were-there';
}): boolean => {
  if (d.decision) {
    return d.decision === 'count';
  }
  return d.siteSays !== 'late-drop';
};

/** Where a counted no-show was marked. */
export type NoShowSource = 'meetup' | 'site' | 'both' | 'late-drop';

export interface CountedNoShow extends AtEvent {
  source: NoShowSource;
}

export interface NoShowDifference extends AtEvent {
  meetupSays: MeetupSaid;
  siteSays: SiteSays;
  /** Absent until leadership answers; differenceCounts says what holds then. */
  decision?: 'count' | 'were-there';
  /** A mark changed after the decision: it still stands, and leadership is asked again. */
  again?: true;
}

export interface ForgivenNoShow extends AtEvent {
  by: ForgivenessRole | 'meetup';
  meetupSays: MeetupSaid;
  siteSays: SiteSays;
}

export interface MergedNoShows {
  counted: CountedNoShow[];
  differences: NoShowDifference[];
  forgiven: ForgivenNoShow[];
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

/** Everything known about one person at one event. */
export interface Known {
  meetup?: MeetupSaid;
  site?: SiteAnswer;
  drop?: LateDrop;
  decision?: NoShowDecision;
  forgiveness?: NoShowForgiveness;
}

/** What it comes to; undefined when nobody has a no-show there. */
export type Settled =
  | { kind: 'counted'; source: NoShowSource }
  | ({
      kind: 'difference';
      /** Where the no-show in it is marked, for when it counts. */
      source: NoShowSource;
    } & Omit<NoShowDifference, keyof AtEvent>)
  | ({ kind: 'forgiven' } & Omit<ForgivenNoShow, keyof AtEvent>)
  | undefined;

/** Where a no-show is marked; for a counted one, `site` when neither says so any more. */
function sourceOf(meetup: MeetupSaid, site: SiteSays): NoShowSource {
  if (meetup === 'no-show') {
    return site === 'no-show' ? 'both' : 'meetup';
  }
  return site === 'late-drop' ? 'late-drop' : 'site';
}

/** From the marks alone. */
function fromMarks(meetupSays: MeetupSaid, siteSays: SiteSays): Settled {
  if (meetupSays === 'excused' || siteSays === 'forgiven') {
    const by = meetupSays === 'excused' ? 'meetup' : 'host';
    return { kind: 'forgiven', by, meetupSays, siteSays };
  }
  const source = sourceOf(meetupSays, siteSays);
  if (canBeDecided(meetupSays, siteSays)) {
    return { kind: 'difference', meetupSays, siteSays, source };
  }
  return meetupSays === 'no-show' ||
    siteSays === 'no-show' ||
    siteSays === 'late-drop'
    ? { kind: 'counted', source }
    : undefined;
}

/** Whether leadership counted it, or took a forgiveness back: only leadership can forgive it then. */
export const leadershipSpoke = ({
  decision,
  forgiveness,
}: Pick<Known, 'decision' | 'forgiveness'>): boolean =>
  decision?.counts === true || forgiveness?.role === 'leadership';

/** The rule before anybody forgave it on a staff page. */
function settleMarks(
  meetupSays: MeetupSaid,
  siteSays: SiteSays,
  decision: NoShowDecision | undefined,
): Settled {
  const marks = fromMarks(meetupSays, siteSays);
  if (!decision) {
    return marks;
  }
  const { counts } = decision;
  const holds = decisionHolds(decision, meetupSays, siteSays);
  if (!holds && !counts && (!marks || marks.kind === 'forgiven')) {
    // Nobody says they missed it any more: nothing to ask again.
    return marks;
  }
  return {
    kind: 'difference',
    meetupSays,
    siteSays: holds ? decision.siteSaid : siteSays,
    source: sourceOf(meetupSays, siteSays),
    decision: counts ? 'count' : 'were-there',
    // Asked again, unless the marks have come to say the same as the answer.
    ...(!holds &&
      !(counts && marks?.kind === 'counted') && { again: true as const }),
  };
}

/** The rule for one person at one event. */
export function settle(known: Known): Settled {
  const { forgiveness } = known;
  let { decision } = known;
  // A yes and nobody on the list are one thing: Meetup has no mark.
  let meetupSays: MeetupSaid =
    known.meetup === undefined || known.meetup === 'yes'
      ? 'unmarked'
      : known.meetup;
  let siteSays: SiteSays =
    known.site ??
    (known.drop && isSureDrop(known.drop) ? 'late-drop' : 'unmarked');
  if (isTakenBack(forgiveness)) {
    // No host's forgiveness undoes that. The decision keeps the marks as
    // they were, so it is read in the same way.
    ({ meetupSays, siteSays } = withoutForgiveness(meetupSays, siteSays));
    if (decision) {
      const said = withoutForgiveness(decision.meetupSaid, decision.siteSaid);
      decision = {
        ...decision,
        meetupSaid: said.meetupSays,
        siteSaid: said.siteSays,
      };
    }
  }
  const settled = settleMarks(meetupSays, siteSays, decision);
  if (!forgiveness?.forgiven) {
    return settled;
  }
  if (forgiveness.role === 'host' && decision?.counts) {
    return settled;
  }
  // Only a no-show can be forgiven: not one that the marks no longer have,
  // or that leadership found to be a mistake.
  if (
    !settled ||
    (settled.kind === 'difference' && settled.decision === 'were-there')
  ) {
    return settled;
  }
  return {
    kind: 'forgiven',
    by: forgiveness.role,
    meetupSays: settled.kind === 'counted' ? meetupSays : settled.meetupSays,
    siteSays: settled.kind === 'counted' ? siteSays : settled.siteSays,
  };
}

const byKey = <T extends AtEvent>(list: readonly T[]): Map<string, T> =>
  new Map(list.map((x) => [noShowKey(x), x]));

/** `decisions` and `forgiveness`: only of events the report is about. */
export function mergeNoShows(
  meetupMarks: readonly MeetupMark[],
  siteMarks: readonly SiteMark[],
  lateDrops: readonly LateDrop[],
  decisions: readonly NoShowDecision[],
  forgiveness: readonly NoShowForgiveness[] = [],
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
  const site = byKey(siteMarks);
  const drops = byKey(lateDrops);
  const decided = byKey(decisions);
  const forgave = byKey(forgiveness);

  const merged: MergedNoShows = { counted: [], differences: [], forgiven: [] };
  // One look per person and event, however many lists name them.
  const people = new Map(
    [
      ...meetupMarks,
      ...siteMarks,
      ...lateDrops,
      ...decisions,
      ...forgiveness,
    ].map(({ eventId, memberId }) => [
      noShowKey({ eventId, memberId }),
      { eventId, memberId },
    ]),
  );
  for (const [key, person] of people) {
    const settled = settle({
      meetup: meetup.get(key),
      site: site.get(key)?.answer,
      drop: drops.get(key),
      decision: decided.get(key),
      forgiveness: forgave.get(key),
    });
    if (settled?.kind === 'counted') {
      merged.counted.push({ ...person, source: settled.source });
    } else if (settled?.kind === 'forgiven') {
      const { by, meetupSays, siteSays } = settled;
      merged.forgiven.push({ ...person, by, meetupSays, siteSays });
    } else if (settled?.kind === 'difference') {
      const { kind: _kind, source, ...difference } = settled;
      merged.differences.push({ ...person, ...difference });
      if (differenceCounts(difference)) {
        merged.counted.push({ ...person, source });
      }
    }
  }
  return merged;
}
