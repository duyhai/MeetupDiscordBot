import { countsAsHosted } from '../helpers/countedEvents.js';
import { isSuspensionActive } from '../helpers/suspensionList.js';
import type { PostgresBanRepository } from '../repositories/postgresBanRepository.js';
import type { PostgresSnapshotRepository } from '../repositories/postgresSnapshotRepository.js';
import type { SuspensionRepository } from '../repositories/types.js';
import type { VolunteerFacts } from './cohostRules.js';
import { readOrUndefined } from './readOrUndefined.js';

/** Each rejects when its source cannot answer; never 0 or "no" instead. */
export interface FactSources {
  attended: (memberId: string) => Promise<number>;
  quizPassed: (memberId: string) => Promise<boolean>;
  suspensions: () => Promise<Pick<SuspensionRepository, 'listByMemberId'>>;
  bans: () => Promise<Pick<PostgresBanRepository, 'isBanned'>>;
  now: () => Date;
  /** Tests only. */
  deadlineMs?: number;
}

/** An active suspension. Rejects when that cannot be read. */
export const suspendedNow = async (
  sources: Pick<FactSources, 'suspensions' | 'now'>,
  memberId: string,
): Promise<boolean> =>
  (await (await sources.suspensions()).listByMemberId(memberId)).some(
    (record) => isSuspensionActive(record, sources.now()),
  );

const bannedNow = async (
  sources: Pick<FactSources, 'bans'>,
  memberId: string,
): Promise<boolean> =>
  (await sources.bans()).isBanned({ meetupIds: [memberId], discordIds: [] });

/** An active ban or suspension. Rejects when either cannot be read; never "no" instead. */
export async function barredNow(
  sources: Pick<FactSources, 'suspensions' | 'bans' | 'now'>,
  memberId: string,
): Promise<boolean> {
  const [suspended, banned] = await Promise.all([
    suspendedNow(sources, memberId),
    bannedNow(sources, memberId),
  ]);
  return suspended || banned;
}

/** Read afresh on every call; a fact that cannot be read is undefined. */
export async function volunteerFacts(
  sources: FactSources,
  memberId: string,
  isHost: boolean,
): Promise<VolunteerFacts> {
  const read = <T>(what: string, fn: () => Promise<T>) =>
    readOrUndefined(what, fn, sources.deadlineMs);
  const [attended, quizPassed, suspended, banned] = await Promise.all([
    read('attendance', async () => sources.attended(memberId)),
    read('quiz', async () => sources.quizPassed(memberId)),
    read('suspension', async () => suspendedNow(sources, memberId)),
    read('ban', async () => bannedNow(sources, memberId)),
  ]);
  return { isHost, attended, quizPassed, suspended, banned };
}

/**
 * How many counted past events each member hosted, from the snapshot: 0 for
 * someone with none. Rejects when the snapshot cannot answer, including
 * before its first full pull.
 */
export async function hostedCounts(
  store: Pick<PostgresSnapshotRepository, 'isReady' | 'hostedTitles'>,
  memberIds: string[],
): Promise<Map<string, number>> {
  if (!(await store.isReady())) {
    throw new Error('the event snapshot is not ready');
  }
  const counts = new Map(memberIds.map((id) => [id, 0]));
  for (const { memberId, title } of await store.hostedTitles([
    ...counts.keys(),
  ])) {
    if (countsAsHosted({ title })) {
      counts.set(memberId, (counts.get(memberId) ?? 0) + 1);
    }
  }
  return counts;
}
