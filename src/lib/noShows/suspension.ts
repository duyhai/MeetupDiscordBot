import type { NoShowPayload } from '../reports/types.js';
import {
  LiveSide,
  MarkEntry,
  caseNow,
  markEntries,
  markEventIds,
} from './marks.js';

/**
 * Whether a report's case for suspending someone holds with the marks and
 * answers as they are now. `no-case`: the report has none for them.
 * `too-few`: some stopped counting since, and it is no suspension any more.
 * `needs-answer`: it is one only with a no-show that our site and Meetup
 * disagree about and leadership has not answered. That one counts all the
 * same, but nobody is suspended on it.
 */
export type SuspensionStanding =
  'no-case' | 'stands' | 'too-few' | 'needs-answer';

/** The part of a report that is about one person. */
function aboutMember(payload: NoShowPayload, memberId: string): NoShowPayload {
  const theirs = <T extends { member?: { id?: unknown } }>(list: T[] = []) =>
    list.filter((x) => x?.member?.id === memberId);
  return {
    ...payload,
    cases: theirs(payload.cases),
    differences: theirs(payload.differences),
    forgiven: theirs(payload.forgiven),
  };
}

/** The same rule for every way to record one. Rejects when `read` does. */
export async function suspensionStanding(
  payload: NoShowPayload,
  memberId: string,
  /** Our side now; undefined while the switch is off. */
  read: (eventIds: string[]) => Promise<LiveSide | undefined>,
): Promise<SuspensionStanding> {
  const mine = aboutMember(payload, memberId);
  const [noShowCase] = mine.cases;
  if (!payload.siteRead || noShowCase?.classification !== 'suspension') {
    return 'no-case';
  }
  const live = await read(markEventIds(mine));
  if (live === undefined) {
    return 'stands';
  }
  const entries = markEntries(mine, live);
  const isSuspension = (list: readonly MarkEntry[]) =>
    caseNow(noShowCase, list, payload.siteRead.eventIds).classification ===
    'suspension';
  if (!isSuspension(entries)) {
    return 'too-few';
  }
  // An answer that stands though a mark changed since (`again`) is an answer.
  const withoutOpen = entries.map((e): MarkEntry =>
    e.undecided ? { ...e, now: 'none' } : e,
  );
  return isSuspension(withoutOpen) ? 'stands' : 'needs-answer';
}
