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
import { WORKSPACE_FIRST_PERIOD } from '../workspace/months.js';
import { LateDrop, NoShowDecision, SiteMark } from './merge.js';

const SWITCH = 'no-shows-both-sources';

interface OurSide {
  marks: (SiteMark & { markedAt: Date })[];
  /** Always empty for now: nothing counts one before a host can forgive it. */
  lateDrops: LateDrop[];
  decisions: NoShowDecision[];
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
 */
async function switchedOn(deps: NoShowFactsDeps): Promise<boolean> {
  if (!isBuilt(SWITCH)) {
    return false;
  }
  const flags = await deps.flags();
  return (
    isForEveryone(SWITCH, await flags.get(SWITCH)) &&
    isBuilt('check-in') &&
    (await flags.get('check-in')).stage !== 'off'
  );
}

async function firstOnAt(deps: NoShowFactsDeps): Promise<Date> {
  const since = await (await deps.flags()).firstOnAt(SWITCH);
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
   * Months leadership has changed, newest first: by a decision, or by
   * correcting a mark of the month after its check-in had closed.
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
 * Undefined until the feature is built. While the switch (or check-in) is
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
