import {
  IDENTITY_DIGEST_UTC_HOUR,
  shouldRunIdentityDigestNow,
} from '../helpers/identity/digest.js';
import type { ChangedReports } from '../noShows/facts.js';
import {
  Period,
  comparePeriods,
  periodEnd,
  periodKey,
  periodOf,
  previousPeriod,
} from './period.js';
import { REPORT_TYPES, ReportType } from './types.js';

/** No build is due before 16:00 UTC (≈ 8–9 am Pacific, same calendar day in both zones). */
export const BUILD_UTC_HOUR = 16;

/** Last UTC day of the month on which the previous month is still rebuilt daily. */
export const PREVIOUS_MONTH_LAST_DAILY_DAY = 7;

/**
 * The identity digest's hour (18:00–19:00 UTC). No build starts in it; it
 * delegates to the digest's own schedule check so the two cannot drift.
 */
export function isQuietHour(now: Date): boolean {
  return shouldRunIdentityDigestNow(now);
}

/** Month builds stop STARTING this many minutes before the identity sweep. */
export const SWEEP_LEAD_MINUTES = 15;

/**
 * Whether a month build may start now (job or manual): never from 17:45 UTC
 * (too close to the 18:00 identity sweep, which makes a full-guild member
 * pass on an R14-prone dyno) until 19:00 UTC. The job's own 16:00 start is
 * planDueWork's business, not this rule's.
 */
export function canStartMonthBuild(now: Date): boolean {
  if (isQuietHour(now)) {
    return false;
  }
  return !(
    now.getUTCHours() === IDENTITY_DIGEST_UTC_HOUR - 1 &&
    now.getUTCMinutes() >= 60 - SWEEP_LEAD_MINUTES
  );
}

/** Today's (UTC date) due time: 16:00 UTC. */
export function dueTimeToday(now: Date): Date {
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      BUILD_UTC_HOUR,
    ),
  );
}

export const snapshotKey = (reportType: ReportType, period: Period): string =>
  `${reportType}:${periodKey(period)}`;

export interface DueItem {
  kind: 'month';
  period: Period;
  reason:
    | 'previous-daily'
    | 'previous-catch-up'
    | 'previous-marks'
    | 'previous-sources'
    | 'current'
    | 'decision';
}

export interface DuePlanInput {
  now: Date;
  /** builtAt of the CURRENT snapshot, keyed by snapshotKey; absent when none. */
  builtAt: ReadonlyMap<string, Date>;
  /** What our own side changed since the reports were built; absent while it is in none of them. */
  changed?: ChangedReports;
}

/**
 * What is due now, in order: previous month, current month. (The daily link
 * progress count stopped with its Trends chart, 2026-11-18.)
 *
 * - Nothing in the quiet hour, and before 16:00 UTC only what a leadership
 *   decision changed (below).
 * - Current month (Pacific): either type missing or built before today's
 *   16:00 UTC, so once per UTC day.
 * - Previous month: never on the 1st (a day of grace for late attendance).
 *   On days 2–7 it is rebuilt daily like the current month; on any later day
 *   it catches up when either type has no build made after the month ended
 *   (bot down on the 2nd–7th, or first deploy mid-month), and it is rebuilt
 *   once a day when its check-in marks changed after its build: a mark can be
 *   changed for 7 days, so past the last daily build. The same once it was
 *   built the other way (with our marks while they no longer count, or
 *   without them while they do); its rebuild ends that.
 * - A month a leadership decision about a no-show changed, or one older than
 *   the previous month that a mark leadership corrected late changed: at the
 *   next look, whatever the hour.
 * - No month from 17:45 UTC (canStartMonthBuild).
 */
export function planDueWork({
  now,
  builtAt,
  changed,
}: DuePlanInput): DueItem[] {
  if (!canStartMonthBuild(now)) {
    return [];
  }
  const due = dueTimeToday(now);
  const current = periodOf(now);
  const previous = previousPeriod(current);
  // True when either report type of the month is missing or older than `time`.
  const anyBuiltBefore = (period: Period, time: Date) =>
    REPORT_TYPES.some((type) => {
      const at = builtAt.get(snapshotKey(type, period));
      return at === undefined || at.getTime() < time.getTime();
    });

  const items: DueItem[] = [];
  const day = now.getUTCDate();
  const dailyMayStart = now.getUTCHours() >= BUILD_UTC_HOUR;
  if (dailyMayStart && day >= 2) {
    if (day <= PREVIOUS_MONTH_LAST_DAILY_DAY && anyBuiltBefore(previous, due)) {
      items.push({ kind: 'month', period: previous, reason: 'previous-daily' });
    } else if (anyBuiltBefore(previous, periodEnd(previous))) {
      items.push({
        kind: 'month',
        period: previous,
        reason: 'previous-catch-up',
      });
    } else if (changed?.previousSources && anyBuiltBefore(previous, due)) {
      items.push({
        kind: 'month',
        period: previous,
        reason: 'previous-sources',
      });
    } else if (changed?.previousMarks && anyBuiltBefore(previous, due)) {
      items.push({ kind: 'month', period: previous, reason: 'previous-marks' });
    }
  }
  if (dailyMayStart && anyBuiltBefore(current, due)) {
    items.push({ kind: 'month', period: current, reason: 'current' });
  }
  for (const period of changed?.decided ?? []) {
    if (!items.some((item) => comparePeriods(item.period, period) === 0)) {
      items.push({ kind: 'month', period, reason: 'decision' });
    }
  }
  return items;
}
