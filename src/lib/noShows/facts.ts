/**
 * What our own side says about no-shows, for the staff numbers. The only
 * file through which a report reaches check-in
 * (tst/lib/checkin/isolation.test.ts holds that).
 *
 * Behind the switch `no-shows-both-sources`: Off gives nothing back and reads
 * none of our tables. A read that fails is thrown, never turned into "Off" or
 * "no marks": a report built on it would quietly hold a smaller number.
 */
import Configuration from '../../configuration.js';
import { isBuilt, isForEveryone } from '../features/flags.js';
import { identityNameKey } from '../helpers/identity/names.js';
import { PostgresFeatureFlagRepository } from '../repositories/postgresFeatureFlagRepository.js';
import { PostgresIdentityRepository } from '../repositories/postgresIdentityRepository.js';
import {
  PostgresNoShowSourcesRepository,
  SeenSide,
} from '../repositories/postgresNoShowSourcesRepository.js';
import { PostgresReportSnapshotRepository } from '../repositories/postgresReportSnapshotRepository.js';
import {
  Period,
  comparePeriods,
  periodEnd,
  periodOf,
  previousPeriod,
} from '../reports/period.js';
import type { ReadLimit } from '../repositories/dashboardPool.js';
import type { AttendanceFact } from './attendance.js';
import type { NoShowPayload } from '../reports/types.js';
import {
  WORKSPACE_FIRST_PERIOD,
  isWorkspaceMonth,
} from '../workspace/months.js';
import { LiveSide, countToDecide } from './marks.js';
import {
  LateDrop,
  NoShowDecision,
  NoShowForgiveness,
  SiteMark,
} from './merge.js';

const SWITCH = 'no-shows-both-sources';

interface OurSide {
  marks: (SiteMark & { markedAt: Date })[];
  /** Always empty for now: nothing counts one before a host can forgive it. */
  lateDrops: LateDrop[];
  decisions: NoShowDecision[];
  forgiveness: NoShowForgiveness[];
}

export interface NoShowSiteFacts {
  /**
   * When the switch was first turned on. Marks count only for events that
   * start after it, so nothing marked while trying check-in out ever does.
   */
  since: Date;
  /** Our side of these events, and what to compare later. */
  forEvents(eventIds: readonly string[]): Promise<OurSide & { seen: SeenSide }>;
  /** Our side of these members, at any event. */
  forMembers(memberIds: readonly string[]): Promise<OurSide>;
  /** Names as last seen in the group; someone never seen is absent. */
  storedNames(memberIds: readonly string[]): Promise<Map<string, string>>;
}

export interface NoShowFactsDeps {
  flags(): Promise<Pick<PostgresFeatureFlagRepository, 'get' | 'firstOnAt'>>;
  sources(): Promise<
    Pick<
      PostgresNoShowSourcesRepository,
      | 'forEvents'
      | 'forMembers'
      | 'monthsDecidedSince'
      | 'marksChangedSince'
      | 'lateCorrections'
      | 'liveSide'
      | 'decide'
      | 'forgive'
      | 'hostForgivenessOutlived'
      | 'storedDifferences'
      | 'forAttendance'
    >
  >;
  names(): Promise<Pick<PostgresIdentityRepository, 'listIdentityNames'>>;
  snapshots(): Promise<Pick<PostgresReportSnapshotRepository, 'usedOurMarks'>>;
}

const production: NoShowFactsDeps = {
  flags: () => PostgresFeatureFlagRepository.instance(),
  sources: () => PostgresNoShowSourcesRepository.instance(),
  names: () => PostgresIdentityRepository.instance(),
  snapshots: () => PostgresReportSnapshotRepository.instance(),
};

/**
 * On only at the last stage: a report is the same for everyone who reads it,
 * so "for some people" has no meaning here. And never while check-in is Off.
 * `limit`: for each read, only for a caller that can do without the answer.
 */
async function switchedOn(
  deps: NoShowFactsDeps,
  limit?: ReadLimit,
): Promise<boolean> {
  if (!isBuilt(SWITCH)) {
    return false;
  }
  const flags = await deps.flags();
  return (
    isForEveryone(SWITCH, await flags.get(SWITCH, limit)) &&
    isBuilt('check-in') &&
    (await flags.get('check-in', limit)).stage !== 'off'
  );
}

async function firstOnAt(
  deps: NoShowFactsDeps,
  limit?: ReadLimit,
): Promise<Date> {
  const since = await (await deps.flags()).firstOnAt(SWITCH, limit);
  if (since === null) {
    throw new Error('The no-show switch is on but never was turned on');
  }
  return since;
}

/** Our side, or undefined while the switch is off. Rejects when that cannot be read. */
export async function openNoShowSiteFacts(
  deps: NoShowFactsDeps = production,
): Promise<NoShowSiteFacts | undefined> {
  if (!(await switchedOn(deps))) {
    return undefined;
  }
  const since = await firstOnAt(deps);
  const sources = await deps.sources();
  return {
    since,
    forEvents: async (eventIds) => ({
      ...(await sources.forEvents(eventIds)),
      lateDrops: [],
    }),
    forMembers: async (memberIds) => ({
      ...(await sources.forMembers(memberIds)),
      lateDrops: [],
    }),
    storedNames: async (memberIds) => {
      const scopeId = Configuration.meetup.groupId;
      const names = await (
        await deps.names()
      ).listIdentityNames(
        memberIds.map((subjectId) => ({
          platform: 'meetup' as const,
          scopeId,
          subjectId,
        })),
      );
      return new Map(
        memberIds.flatMap((id) => {
          const name = names.get(identityNameKey('meetup', scopeId, id));
          return name === undefined ? [] : [[id, name] as const];
        }),
      );
    },
  };
}

/** Stored reports that are no longer what a build would give now. */
export interface ChangedReports {
  /**
   * Months to build again whatever the hour, newest first: an answer has
   * changed them (a decision or a forgiveness), or leadership corrected a
   * mark after its check-in had closed (older than last month only).
   */
  decided: Period[];
  /**
   * Marks its cards count changed after last month's report was built: its
   * own, or older ones that leadership corrected late.
   */
  previousMarks: boolean;
  /**
   * Last month's report was built the other way: with our marks while they
   * do not count now, or without them while they do.
   */
  previousSources: boolean;
}

/**
 * Undefined for a feature that is not built. While the switch (or check-in) is
 * off, only last month's own report is looked at, and none of our tables.
 */
export async function changedNoShowReports(
  now: Date,
  deps: NoShowFactsDeps = production,
): Promise<ChangedReports | undefined> {
  if (!isBuilt(SWITCH)) {
    return undefined;
  }
  const on = await switchedOn(deps);
  const current = periodOf(now);
  const previous = previousPeriod(current);
  // Undefined: no report yet, which the daily builds see to.
  const merged = await (await deps.snapshots()).usedOurMarks(previous);
  if (!on) {
    return {
      decided: [],
      previousMarks: false,
      previousSources: merged === true,
    };
  }
  const since = await firstOnAt(deps);
  const sources = await deps.sources();
  const first = WORKSPACE_FIRST_PERIOD;
  const decided = await sources.monthsDecidedSince({
    first,
    previous,
    current,
  });
  const late = await sources.lateCorrections({ first, previous });
  return {
    decided: [
      ...decided,
      ...late.months.filter(
        (p) => !decided.some((d) => comparePeriods(d, p) === 0),
      ),
    ].sort((a, b) => comparePeriods(b, a)),
    previousMarks: (await sources.marksChangedSince(previous)) || late.previous,
    // Our marks never count in a month that ended before the first switch-on.
    previousSources: merged === false && since < periodEnd(previous),
  };
}

/** Whether the staff pages may show and take answers about marks. */
export const noShowMarksOn = (
  deps: NoShowFactsDeps = production,
): Promise<boolean> => switchedOn(deps);

/** Our marks and the staff's answers as they are now; undefined while the switch is off. */
export async function liveNoShowSide(
  eventIds: readonly string[],
  deps: NoShowFactsDeps = production,
): Promise<LiveSide | undefined> {
  if (!(await switchedOn(deps))) {
    return undefined;
  }
  const since = await firstOnAt(deps);
  return { since, ...(await (await deps.sources()).liveSide(eventIds)) };
}

/** Saves leadership's answer about a difference; undefined while the switch is off. */
export async function decideNoShow(
  input: Parameters<PostgresNoShowSourcesRepository['decide']>[0],
  deps: NoShowFactsDeps = production,
) {
  return (await switchedOn(deps))
    ? (await deps.sources()).decide(input)
    : undefined;
}

/**
 * Forgives a no-show or takes that back, for a host or for leadership;
 * undefined while the switch is off. The caller checks who may speak.
 */
export async function forgiveNoShow(
  input: Parameters<PostgresNoShowSourcesRepository['forgive']>[0],
  deps: NoShowFactsDeps = production,
) {
  return (await switchedOn(deps))
    ? (await deps.sources()).forgive(input)
    : undefined;
}

/**
 * Ends a host's forgiveness of a no-show that is gone from Meetup and was
 * never ours; false while the switch is off. The caller has a whole,
 * successful read from `readAt` that does not have the no-show.
 */
export async function hostForgivenessOutlived(
  input: Parameters<
    PostgresNoShowSourcesRepository['hostForgivenessOutlived']
  >[0],
  deps: NoShowFactsDeps = production,
): Promise<boolean> {
  return (
    (await switchedOn(deps)) &&
    (await deps.sources()).hostForgivenessOutlived(input)
  );
}

/** Marks that wait for leadership's answer, in this month's and last month's reports. */
export interface WaitingMarks {
  count: number;
  /** The older of the two months that has one; absent with none. */
  oldest?: Period;
}

/** Undefined while the switch is off. */
export async function waitingNoShowMarks(
  now: Date,
  limit?: ReadLimit,
  deps: NoShowFactsDeps = production,
): Promise<WaitingMarks | undefined> {
  if (!(await switchedOn(deps))) {
    return undefined;
  }
  const current = periodOf(now);
  const months = [previousPeriod(current), current].filter((p) =>
    isWorkspaceMonth(p, now),
  );
  const sources = await deps.sources();
  const stored = (await sources.storedDifferences(months, limit)).map(
    ({ period, differences }) => ({
      period,
      differences: differences as NoShowPayload['differences'],
    }),
  );
  const eventIds = stored.flatMap(({ differences }) =>
    differences.map((d) => d?.event?.id).filter(Boolean),
  );
  if (eventIds.length === 0) {
    return { count: 0 };
  }
  const since = await firstOnAt(deps);
  const live = { since, ...(await sources.liveSide(eventIds, limit)) };
  // An older one about the same person is in both months' reports: once.
  const seen = new Set<string>();
  const waiting = stored.map(({ period, differences }) => ({
    period,
    count: countToDecide(
      differences.filter((d) => {
        const key = `${d?.event?.id}:${d?.member?.id}`;
        const isNew = !seen.has(key);
        seen.add(key);
        return isNew;
      }),
      live,
    ),
  }));
  const oldest = waiting.find(({ count }) => count > 0)?.period;
  return {
    count: waiting.reduce((sum, { count }) => sum + count, 0),
    ...(oldest && { oldest }),
  };
}

/**
 * Our side of everyone who may not have been at an event, for the numbers
 * that count attendance (attendance.ts has the rule); undefined while the
 * switch is off.
 */
export async function openAttendanceFacts(
  limit?: ReadLimit,
  deps: NoShowFactsDeps = production,
): Promise<{ since: Date; about: AttendanceFact[] } | undefined> {
  if (!(await switchedOn(deps, limit))) {
    return undefined;
  }
  const since = await firstOnAt(deps, limit);
  return { since, about: await (await deps.sources()).forAttendance(limit) };
}
