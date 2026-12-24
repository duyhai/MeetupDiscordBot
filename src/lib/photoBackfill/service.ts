import { CHECKIN_ID } from '../checkin/types.js';
import {
  KnownPeopleRules,
  KnownPerson,
  LeftOutPerson,
  PersonFacts,
  SaveOutcome,
  leftOutReasons,
} from './types.js';

/** What the list and the save need stored (PostgresPhotoBackfillRepository). */
export interface KnownPeopleStore {
  readonly rules: Readonly<KnownPeopleRules>;
  activePeople(now: Date): Promise<PersonFacts[]>;
  save(input: {
    leaderDiscordId: string;
    memberIds: readonly string[];
    inGroup: ReadonlySet<string>;
    now: Date;
  }): Promise<SaveOutcome>;
}

/**
 * Which of these members are in the Meetup group now (ACTIVE or LEADER).
 * Must throw when Meetup cannot say: an empty answer means nobody is.
 */
export type MembersInGroup = (
  memberIds: readonly string[],
) => Promise<ReadonlySet<string>>;

/**
 * Everyone active in the last months: the people a leader may mark, and
 * the ones left out with every reason. Fails when Meetup cannot be read.
 * Whoever calls this checks first that a leader is asking.
 */
export async function listKnownPeople(deps: {
  store: Pick<KnownPeopleStore, 'activePeople' | 'rules'>;
  membersInGroup: MembersInGroup;
  now: Date;
}): Promise<{ people: KnownPerson[]; leftOut: LeftOutPerson[] }> {
  const active = await deps.store.activePeople(deps.now);
  const people: KnownPerson[] = [];
  const leftOut: LeftOutPerson[] = [];
  if (active.length === 0) {
    return { people, leftOut };
  }
  const inGroup = await deps.membersInGroup(active.map((p) => p.memberId));
  for (const person of active) {
    const { memberId, name, events, lastEvent, notSureAt } = person;
    const reasons = leftOutReasons(
      person,
      inGroup.has(memberId),
      deps.store.rules,
    );
    if (reasons.length === 0) {
      people.push({ memberId, name, events, lastEvent });
    } else {
      leftOut.push({ memberId, reasons, notSureAt });
    }
  }
  return { people, leftOut };
}

/**
 * Marks these people as photo-checked. Meetup is asked first, so a slow
 * answer never holds a database lock; the store checks the rest again as
 * it writes. Whoever calls this checks first that a leader is asking.
 */
export async function saveKnownPeople(deps: {
  store: Pick<KnownPeopleStore, 'save'>;
  membersInGroup: MembersInGroup;
  leaderDiscordId: string;
  memberIds: readonly string[];
  now: Date;
}): Promise<SaveOutcome> {
  const memberIds = [...new Set(deps.memberIds)];
  const inGroup = await deps.membersInGroup(
    memberIds.filter((id) => CHECKIN_ID.test(id)),
  );
  return deps.store.save({
    leaderDiscordId: deps.leaderDiscordId,
    memberIds,
    inGroup,
    now: deps.now,
  });
}
