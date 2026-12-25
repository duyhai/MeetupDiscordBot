import { Period, periodKey, previousPeriod } from '../reports/period.js';
import type { NoShowPayload } from '../reports/types.js';
import { isWorkspaceMonth } from '../workspace/months.js';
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
  const withoutOpen = entries.map((e): MarkEntry => {
    return e.undecided ? { ...e, now: 'none' } : e;
  });
  return isSuspension(withoutOpen) ? 'stands' : 'needs-answer';
}

export interface RowsNeedingAnswerDeps {
  now: Date;
  /** noShowMarksOn. */
  on(): Promise<boolean>;
  /** The month's stored no-show report; undefined without one. */
  report(period: Period): Promise<unknown>;
  /** liveNoShowSide. */
  live(eventIds: string[]): Promise<LiveSide | undefined>;
}

/**
 * The rows of a suspension file that wait for leadership's answer, by row
 * number. A file does not say which month a row is for, so it is about the
 * cases whose card could link it (linkWindow): the month it is dated in and
 * the one before. A case that stands without an open no-show is enough.
 * Rejects when that cannot be read.
 */
export async function rowsNeedingAnswer(
  rows: readonly { rowNumber: number; memberId: string; suspendedAt: Date }[],
  deps: RowsNeedingAnswerDeps,
): Promise<Set<number>> {
  if (!(await deps.on())) {
    return new Set();
  }
  const reports = new Map<string, Promise<NoShowPayload | undefined>>();
  const reportOf = (period: Period) => {
    const key = periodKey(period);
    const read =
      reports.get(key) ??
      deps.report(period).then((payload) => {
        const report = payload as NoShowPayload | undefined;
        return Array.isArray(report?.cases) ? report : undefined;
      });
    reports.set(key, read);
    return read;
  };
  const waiting = new Set<number>();
  for (const { rowNumber, memberId, suspendedAt } of rows) {
    // A stored date is its UTC midnight.
    const dated: Period = {
      year: suspendedAt.getUTCFullYear(),
      month: suspendedAt.getUTCMonth() + 1,
    };
    const standings: SuspensionStanding[] = [];
    for (const period of [dated, previousPeriod(dated)]) {
      if (isWorkspaceMonth(period, deps.now)) {
        // One at a time: a file has few rows, and most need no read of marks.
        // eslint-disable-next-line no-await-in-loop
        const report = await reportOf(period);
        if (report) {
          standings.push(
            // eslint-disable-next-line no-await-in-loop
            await suspensionStanding(report, memberId, (ids) => deps.live(ids)),
          );
        }
      }
    }
    if (standings.includes('needs-answer') && !standings.includes('stands')) {
      waiting.add(rowNumber);
    }
  }
  return waiting;
}
