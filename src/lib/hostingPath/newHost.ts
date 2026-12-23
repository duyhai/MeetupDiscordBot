import { withDeadline } from '../../util/deadline.js';
import type { FeatureService } from '../features/service.js';
import { countsAsHosted } from '../helpers/countedEvents.js';
import type {
  HostedWith,
  PostgresSnapshotRepository,
} from '../repositories/postgresSnapshotRepository.js';
import { READ_DEADLINE_MS, readOrUndefined } from './readOrUndefined.js';

export type { HostedWith } from '../repositories/postgresSnapshotRepository.js';

/** This many hosted events end New host status, even with none hosted alone. */
export const NEW_HOST_UNTIL_HOSTED = 3;

/**
 * The snapshot is pulled about once a day. Past this age its answer is too
 * old to show as someone's record, and reads as unavailable.
 */
export const HOST_RECORD_MAX_AGE_MS = 48 * 60 * 60 * 1000;

export interface HostRecord {
  newHost: boolean;
  /** Their counted past events, newest first. */
  hosted: HostedWith[];
}

/**
 * Never the only host of a past event, and fewer than NEW_HOST_UNTIL_HOSTED
 * hosted. `counted` is their own events only. The one place that decides it.
 */
export function isNewHost(memberId: string, counted: HostedWith[]): boolean {
  return (
    counted.length < NEW_HOST_UNTIL_HOSTED &&
    !counted.some(({ hostIds }) => hostIds.every((id) => id === memberId))
  );
}

/**
 * A record for every id; someone with no events is a new host. Rejects when
 * the snapshot cannot answer, including before its first full pull:
 * everyone would read as new then.
 */
export async function hostRecords(
  store: Pick<PostgresSnapshotRepository, 'isReady' | 'hostedWith'>,
  memberIds: string[],
): Promise<Map<string, HostRecord>> {
  if (!(await store.isReady())) {
    throw new Error('the event snapshot is not ready');
  }
  const counted = (await store.hostedWith(memberIds)).filter(countsAsHosted);
  return new Map(
    memberIds.map((id) => {
      const hosted = counted.filter(({ hostIds }) => hostIds.includes(id));
      return [id, { newHost: isNewHost(id, hosted), hosted }];
    }),
  );
}

type RecordStore = Pick<
  PostgresSnapshotRepository,
  'isReady' | 'hostedWith' | 'lastCompleteListing'
>;

/**
 * hostRecords, only from a snapshot that can be trusted: its latest run
 * listed every event, at most HOST_RECORD_MAX_AGE_MS ago. Rejects
 * otherwise. `asOf` is when that listing ended.
 */
export async function freshHostRecords(
  store: RecordStore,
  memberIds: string[],
  now: number,
): Promise<{ records: Map<string, HostRecord>; asOf: Date }> {
  const [records, asOf] = await Promise.all([
    hostRecords(store, memberIds),
    // Not updatedAt(): a run still finishes after a short listing,
    // and the stored events are then missing some.
    store.lastCompleteListing(),
  ]);
  if (!asOf || now - asOf.getTime() > HOST_RECORD_MAX_AGE_MS) {
    throw new Error('the event snapshot is too old or incomplete');
  }
  return { records, asOf };
}

export interface NewHosts {
  records: Map<string, HostRecord>;
  /** Host names by Meetup id; one that is not known is left out. */
  names: Map<string, string>;
  /** When the snapshot behind the records last listed every event. */
  asOf: Date;
}

/**
 * For leadership's pages: undefined while the feature is off, and also when
 * its flag cannot be read (the flag service cannot tell the two apart).
 * Rejects when the records cannot be read, or the snapshot's latest run
 * did not list every event, or listed them more than HOST_RECORD_MAX_AGE_MS
 * ago; the names alone are only left out.
 */
export function newHostReader(deps: {
  features: Pick<FeatureService, 'enabled'>;
  snapshot: () => Promise<RecordStore>;
  names: () => Promise<Map<string, string>>;
  /** Tests only. */
  deadlineMs?: number;
  /** Tests only. */
  now?: () => number;
}): (memberIds: string[]) => Promise<NewHosts | undefined> {
  const deadlineMs = deps.deadlineMs ?? READ_DEADLINE_MS;
  const now = deps.now ?? Date.now;
  return async (memberIds) => {
    // Every stage but Off includes leadership, whoever they are on Meetup.
    const on = await deps.features.enabled('hosting-path', {
      meetupMemberId: '',
      leadership: true,
    });
    if (!on) {
      return undefined;
    }
    const [read, names] = await Promise.all([
      withDeadline(deadlineMs, async () =>
        freshHostRecords(await deps.snapshot(), memberIds, now()),
      ),
      readOrUndefined('host names', deps.names, deadlineMs),
    ]);
    return { ...read, names: names ?? new Map<string, string>() };
  };
}

/**
 * One member, for the Discord warning: 'off' while the feature is off.
 * Rejects whenever newHostReader does, and when the answer has no record
 * for them: never "not new" from a read that failed.
 */
export function newHostCheck(
  read: (memberIds: string[]) => Promise<NewHosts | undefined>,
): (memberId: string) => Promise<'new' | 'not-new' | 'off'> {
  return async (memberId) => {
    const found = await read([memberId]);
    if (found === undefined) {
      return 'off';
    }
    const record = found.records.get(memberId);
    if (record === undefined) {
      throw new Error('no hosting record');
    }
    return record.newHost ? 'new' : 'not-new';
  };
}
