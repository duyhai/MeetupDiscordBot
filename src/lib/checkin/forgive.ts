import type { LiveSide } from '../noShows/marks.js';
import {
  MeetupStatus,
  SiteSays,
  isTakenBack,
  settle,
} from '../noShows/merge.js';
import type { CheckinEvent, CheckinPerson, CheckinView } from './service.js';
import { type CheckinAnswer, saysTheyCame } from './types.js';

/**
 * What the event's hosts see of a no-show once marks from Meetup and from
 * check-in both count, and what they may do about it. The rule is the staff
 * numbers' own (src/lib/noShows/merge.ts). Pure: the caller reads.
 */

/** The answers so far about one event's no-shows, and from when our marks count. */
export type NoShowSide = Pick<LiveSide, 'since' | 'decisions' | 'forgiveness'>;

/**
 * - `counts`: a no-show that counts, and a host may forgive it.
 * - `forgiven`: on record, and does not count.
 * - `taken-back`: leadership took a forgiveness back. It counts.
 * - `leadership-counted`: leadership decided that it counts.
 * - `counted-before`: the same, and our mark was changed to here since.
 * - `were-there`: leadership found that they were there.
 * - `meetup-no-show`, `meetup-there`: Meetup says that, our mark the
 *   opposite. It counts, unless leadership decides that they were there, and
 *   a host may forgive it.
 */
export type HostNoShowKind =
  | 'counts'
  | 'forgiven'
  | 'taken-back'
  | 'leadership-counted'
  | 'counted-before'
  | 'were-there'
  | 'meetup-no-show'
  | 'meetup-there';

export interface HostNoShow {
  kind: HostNoShowKind;
  /** Marked as a no-show on Meetup, and not marked on our site. */
  meetupOnly: boolean;
  /** Who forgave it. A leader is never named to a host. */
  by?: 'host' | 'leadership' | 'meetup';
  /** The host who forgave it, by Meetup member id. */
  byId?: string;
  /** Why, in that host's words: never shown to the person it is about. */
  reason?: string;
  /** Forgiven, and our mark says they came: only Meetup still says no-show. */
  onlyMeetupSays?: true;
  /** What the page shows and a press sends back, so an old page is refused. */
  siteSaid: SiteSays;
  version: number;
  /** Leadership answered, and our mark was not changed after that. */
  settled?: true;
}

const isNoShowMark = (answer: CheckinAnswer | null): boolean =>
  answer === null || answer === 'no-show' || answer === 'forgiven';

export function hostNoShow(input: {
  eventId: string;
  memberId: string;
  startsAt: Date;
  /** Our own mark. */
  answer: CheckinAnswer | null;
  meetup: MeetupStatus | undefined;
  side: NoShowSide;
}): HostNoShow | undefined {
  const { eventId, memberId, startsAt, answer, meetup, side } = input;
  const theirs = <T extends { eventId: string; memberId: string }>(
    list: readonly T[],
  ) => list.find((x) => x.eventId === eventId && x.memberId === memberId);
  const inUse = startsAt.getTime() > side.since.getTime();
  if (!inUse && !isNoShowMark(answer)) {
    return undefined;
  }
  const stored = theirs(side.decisions);
  const decision = inUse ? stored : undefined;
  const forgiveness = theirs(side.forgiveness);
  const settled = settle({
    meetup,
    site: inUse ? (answer ?? undefined) : undefined,
    decision,
    forgiveness,
  });
  if (!settled) {
    return undefined;
  }
  const base = {
    meetupOnly: answer === null && meetup === 'no-show',
    siteSaid: answer ?? ('unmarked' as const),
    version: (stored?.version ?? 0) + (forgiveness?.version ?? 0),
    ...(decision && !decision.beforeMark && { settled: true as const }),
  };
  if (settled.kind === 'forgiven') {
    const byHost = settled.by === 'host' && forgiveness?.role === 'host';
    return {
      ...base,
      kind: 'forgiven',
      by: settled.by,
      ...(meetup === 'no-show' &&
        answer !== null &&
        saysTheyCame(answer) && { onlyMeetupSays: true as const }),
      ...(byHost && { byId: forgiveness.by }),
      ...(byHost &&
        forgiveness.reason !== undefined && { reason: forgiveness.reason }),
    };
  }
  if (settled.kind === 'counted') {
    // After either answer of theirs a host's Forgive would be refused.
    return {
      ...base,
      kind: isTakenBack(forgiveness)
        ? 'taken-back'
        : stored?.counts
          ? 'leadership-counted'
          : 'counts',
    };
  }
  if (settled.decision === 'count') {
    return {
      ...base,
      kind: isNoShowMark(answer) ? 'leadership-counted' : 'counted-before',
    };
  }
  if (settled.decision === 'were-there') {
    return { ...base, kind: 'were-there' };
  }
  if (isTakenBack(forgiveness)) {
    // Leadership has the last word: a host's Forgive would be refused.
    return { ...base, kind: 'taken-back' };
  }
  return {
    ...base,
    kind: settled.meetupSays === 'no-show' ? 'meetup-no-show' : 'meetup-there',
  };
}

/**
 * Whose no-show at this event a host forgave, though neither place has it
 * any more: Meetup alone had it (we have no mark, or one that says they
 * came), and a whole read since does not. A read
 * that may be missing someone (no `readAt`), does not say, or came back
 * empty, says nothing about anyone.
 */
export function outlivedForgiveness(
  event: Pick<CheckinEvent, 'eventId' | 'going' | 'meetupSays' | 'readAt'>,
  marks: readonly { memberId: string; answer: CheckinAnswer }[],
  forgiveness: NoShowSide['forgiveness'],
): { eventId: string; memberId: string; readAt: Date }[] {
  const { eventId, going, meetupSays, readAt } = event;
  if (!meetupSays || !readAt || going.length === 0) {
    return [];
  }
  return forgiveness
    .filter(
      (f) =>
        f.eventId === eventId &&
        f.forgiven &&
        f.role === 'host' &&
        f.at < readAt &&
        meetupSays.get(f.memberId) !== 'no-show' &&
        !marks.some(
          (mark) => mark.memberId === f.memberId && !saysTheyCame(mark.answer),
        ),
    )
    .map(({ memberId }) => ({ eventId, memberId, readAt }));
}

/**
 * Whether Meetup has them as a no-show, or a read that may be missing someone
 * cannot tell. A host's forgiveness is about that no-show too, so changing
 * our own mark does not end it; outlivedForgiveness does, after a whole read.
 */
export function meetupMayStillSayNoShow(
  event: Pick<CheckinEvent, 'meetupSays' | 'readAt'>,
  memberId: string,
): boolean {
  const says = event.meetupSays?.get(memberId);
  return says === undefined
    ? !event.meetupSays || !event.readAt
    : says === 'no-show';
}

/** Whether someone has a mark, on our site or, once both count, on Meetup. */
export const isMarked = (p: Pick<CheckinPerson, 'mark' | 'noShow'>): boolean =>
  p.mark !== null || p.noShow?.meetupOnly === true;

/** What the row says they are, in the counts and in its badge. */
export function standingOf(
  p: Pick<CheckinPerson, 'mark' | 'noShow'>,
): 'unmarked' | 'here' | 'no-show' | 'forgiven' | 'were-there' {
  if (!isMarked(p)) {
    return 'unmarked';
  }
  if (p.mark && saysTheyCame(p.mark.answer)) {
    return 'here';
  }
  if (p.noShow?.kind === 'forgiven' || p.mark?.answer === 'forgiven') {
    return 'forgiven';
  }
  return p.noShow?.kind === 'were-there' ? 'were-there' : 'no-show';
}

/** A no-show that counts, and that leadership has not answered. */
export const FORGIVABLE: readonly HostNoShowKind[] = [
  'counts',
  'meetup-no-show',
  'meetup-there',
];

/**
 * What a host of the event may press on this row now: only while marks can
 * be changed, and never about themself. One where Meetup and our mark differ
 * is forgiven like any other. Any host may take back what another
 * host forgave. Whether the viewer is a host is the route's to know.
 */
export function forgiveChoice(
  view: Pick<CheckinView, 'phase'>,
  p: Pick<CheckinPerson, 'memberId' | 'noShow'>,
  viewerId: string,
): 'forgive' | 'take-back' | undefined {
  if (
    p.memberId === viewerId ||
    (view.phase !== 'open' && view.phase !== 'after')
  ) {
    return undefined;
  }
  if (p.noShow && FORGIVABLE.includes(p.noShow.kind)) {
    return 'forgive';
  }
  return p.noShow?.kind === 'forgiven' && p.noShow.byId !== undefined
    ? 'take-back'
    : undefined;
}
