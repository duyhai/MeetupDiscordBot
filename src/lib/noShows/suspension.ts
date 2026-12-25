import {
  Period,
  comparePeriods,
  periodKey,
  previousPeriod,
} from '../reports/period.js';
import type { NoShowPayload } from '../reports/types.js';
import { linkWindow, workspaceMonths } from '../workspace/months.js';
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

export interface SuspensionNow {
  standing: SuspensionStanding;
  /** Which of the case's counted no-shows wait for an answer. */
  open: MarkEntry[];
  /** Those of them that can decide it, while it 'needs-answer'. */
  asked: MarkEntry[];
}

/** The same rule for every way to record one, on marks that were read already. */
export function suspensionNow(
  payload: NoShowPayload,
  memberId: string,
  entries: readonly MarkEntry[],
): SuspensionNow {
  const noShowCase = payload.cases.find((c) => c?.member?.id === memberId);
  if (!payload.siteRead || noShowCase?.classification !== 'suspension') {
    return { standing: 'no-case', open: [], asked: [] };
  }
  const isSuspension = (list: readonly MarkEntry[]) =>
    caseNow(noShowCase, list, payload.siteRead.eventIds).classification ===
    'suspension';
  const open = entries.filter(
    (e) =>
      e.member.id === memberId &&
      e.undecided &&
      e.now === 'counted' &&
      noShowCase.counted.some(({ id }) => id === e.event.id),
  );
  if (!isSuspension(entries)) {
    return { standing: 'too-few', open, asked: [] };
  }
  /**
   * With only these of the open ones. An answer that stands though a mark
   * changed since (`again`) is an answer.
   */
  const standsWith = (kept: readonly MarkEntry[]) =>
    isSuspension(
      entries.map((e): MarkEntry => {
        return e.undecided && !kept.includes(e) ? { ...e, now: 'none' } : e;
      }),
    );
  if (standsWith([])) {
    return { standing: 'stands', open, asked: [] };
  }
  // Two no-shows make a suspension, so one matters if it tips the scale by
  // itself or beside one other.
  const asked = open.filter((e) =>
    [[], ...open.filter((o) => o !== e).map((o) => [o])].some(
      (others) => !standsWith(others) && standsWith([...others, e]),
    ),
  );
  return { standing: 'needs-answer', open, asked };
}

/** The same, reading our side for this one person. Rejects when `read` does. */
export async function readSuspensionNow(
  payload: NoShowPayload,
  memberId: string,
  /** Our side now; undefined while the switch is off. */
  read: (eventIds: string[]) => Promise<LiveSide | undefined>,
): Promise<SuspensionNow> {
  const mine = aboutMember(payload, memberId);
  if (!payload.siteRead || mine.cases[0]?.classification !== 'suspension') {
    return { standing: 'no-case', open: [], asked: [] };
  }
  const live = await read(markEventIds(mine));
  return live === undefined
    ? { standing: 'stands', open: [], asked: [] }
    : suspensionNow(mine, memberId, markEntries(mine, live));
}

export interface CheckRowsDeps {
  now: Date;
  /** noShowMarksOn. */
  on(): Promise<boolean>;
  /** The month's stored no-show report; undefined without one. */
  report(period: Period): Promise<unknown>;
  /** liveNoShowSide. */
  live(eventIds: string[]): Promise<LiveSide | undefined>;
  /** Their records that are not voided. */
  onFile(
    memberIds: string[],
  ): Promise<readonly { memberId: string; suspendedAt: Date }[]>;
}

/** Why a row is left out. `open`: too few count, and one of those still waits for an answer. */
export type RowRefusal =
  { why: 'needs-answer' } | { why: 'too-few'; open: boolean };

export interface CheckedRows {
  /** The rows to leave out, by row number. */
  refused: Map<number, RowRefusal>;
  /**
   * Let through, and dated before a month whose report has a suspension
   * case for that person that nothing on file or in the file answers: an
   * older suspension, or a mistyped date.
   */
  beforeCase: Set<number>;
}

/** No-shows count for 12 months, so an older report has no case left to record. */
const MONTHS_BACK = 12;

/**
 * Which rows of a suspension file the workspace card would refuse. A row does not say which month it is for, only a date somebody
 * typed. So it is checked against the reports of that month and the one
 * before, as a card links them, and the newest one with a suspension case
 * for that person. Never a report of a month after the date: that suspension
 * is from before the case. A case that stands is enough, unless a record on
 * file already came after it; the file's own rows count as on file for its
 * later-dated ones. A row that is on file itself is left to the import.
 * Rejects when any of that cannot be read.
 */
export async function checkRows(
  rows: readonly { rowNumber: number; memberId: string; suspendedAt: Date }[],
  deps: CheckRowsDeps,
): Promise<CheckedRows> {
  const refused = new Map<number, RowRefusal>();
  const beforeCase = new Set<number>();
  if (!(await deps.on())) {
    return { refused, beforeCase };
  }
  // The rows let through join these.
  const records = [
    ...(await deps.onFile([...new Set(rows.map((r) => r.memberId))])),
  ];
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
  const months = workspaceMonths(deps.now).slice(0, MONTHS_BACK);

  const hasCase = (report: NoShowPayload | undefined, memberId: string) =>
    report?.cases.find((c) => c?.member?.id === memberId)?.classification ===
    'suspension';

  /** Newest first: each month to check, with its report. */
  const casesFor = async (memberId: string, suspendedAt: Date) => {
    const dated: Period = {
      // A stored date is its UTC midnight.
      year: suspendedAt.getUTCFullYear(),
      month: suspendedAt.getUTCMonth() + 1,
    };
    const near = [dated, previousPeriod(dated)].map(periodKey);
    const found: { period: Period; report: NoShowPayload }[] = [];
    for (const period of months) {
      const isNear = near.includes(periodKey(period));
      if (
        comparePeriods(period, dated) <= 0 &&
        (isNear || found.length === 0)
      ) {
        // One at a time: the newest with a case ends the search.
        // eslint-disable-next-line no-await-in-loop
        const report = await reportOf(period);
        if (report && hasCase(report, memberId)) {
          found.push({ period, report });
        }
      }
    }
    return found;
  };

  const byDate = [...rows].sort(
    (a, b) =>
      a.suspendedAt.getTime() - b.suspendedAt.getTime() ||
      a.rowNumber - b.rowNumber,
  );
  const letThrough: typeof byDate = [];
  for (const row of byDate) {
    const { rowNumber, memberId, suspendedAt } = row;
    const theirs = records.filter((r) => r.memberId === memberId);
    if (theirs.some((r) => r.suspendedAt.getTime() === suspendedAt.getTime())) {
      continue;
    }
    const refusals: RowRefusal[] = [];
    let stands = false;
    // eslint-disable-next-line no-await-in-loop
    for (const { period, report } of await casesFor(memberId, suspendedAt)) {
      // eslint-disable-next-line no-await-in-loop
      const { standing, open } = await readSuspensionNow(
        report,
        memberId,
        (ids) => deps.live(ids),
      );
      const { from } = linkWindow(period);
      if (standing === 'stands') {
        stands ||= !theirs.some((r) => r.suspendedAt >= from);
      } else if (standing === 'needs-answer') {
        refusals.push({ why: standing });
      } else if (standing === 'too-few') {
        refusals.push({ why: standing, open: open.length > 0 });
      }
    }
    if (!stands && refusals.length > 0) {
      // An answer can still settle it, so that is what to say first.
      refused.set(
        rowNumber,
        refusals.find(({ why }) => why === 'needs-answer') ?? refusals[0],
      );
    } else {
      records.push({ memberId, suspendedAt });
      letThrough.push(row);
    }
  }

  // Once every row is known: one further down may answer the case. Only a
  // month after the row's own can be left, as a row answers its own month.
  for (const { rowNumber, memberId } of letThrough) {
    const open = months.filter((period) => {
      const { from } = linkWindow(period);
      return !records.some(
        (r) => r.memberId === memberId && r.suspendedAt >= from,
      );
    });
    // eslint-disable-next-line no-await-in-loop
    const reports = await Promise.all(open.map(reportOf));
    if (reports.some((report) => hasCase(report, memberId))) {
      beforeCase.add(rowNumber);
    }
  }
  return { refused, beforeCase };
}
