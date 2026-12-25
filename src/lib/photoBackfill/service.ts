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
  /**
   * Which reading of the group's events what is stored comes from; null
   * while one is under way, or before the first full one ended.
   */
  eventsRead(): Promise<number | null>;
  /** The same facts about exactly these people, in the list's order. */
  peopleById(memberIds: readonly string[], now: Date): Promise<PersonFacts[]>;
  /** photoPrint of each stored photo that can be shown. */
  photoPrints(memberIds: readonly string[]): Promise<Map<string, string>>;
  save(input: {
    leaderDiscordId: string;
    memberIds: readonly string[];
    /** Shown on the same page and left unticked. */
    leftOut: readonly string[];
    inGroup: ReadonlySet<string>;
    /** photoPrint of the photo this leader was shown of each person. */
    seenPhotos: ReadonlyMap<string, string>;
    now: Date;
  }): Promise<SaveOutcome>;
  /** Who of these this leader left out before. For that leader only. */
  leftOutBy(input: {
    leaderDiscordId: string;
    memberIds: readonly string[];
    now: Date;
  }): Promise<Set<string>>;
  /**
   * Ends it, for every leader, for these people, for whoever is not among
   * `cameWithPhoto` (KnownPeoplePage), and where it is too old. The second
   * only while `eventsRead` is still the answer to eventsRead, and never for
   * someone a host marked as a no-show in the months that count.
   */
  forgetLeftOut(input: {
    goneIds: readonly string[];
    cameWithPhoto: readonly string[];
    eventsRead: number | null;
    now: Date;
  }): Promise<void>;
}

/** People on one page, and the most one save may hold. */
export const KNOWN_PEOPLE_PAGE = 50;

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
  leftOut: readonly string[];
  seenPhotos: ReadonlyMap<string, string>;
  now: Date;
}): Promise<SaveOutcome> {
  const memberIds = [...new Set(deps.memberIds)];
  if (memberIds.length > KNOWN_PEOPLE_PAGE) {
    throw new RangeError('more people than one page shows');
  }
  const inGroup = await deps.membersInGroup(
    memberIds.filter((id) => CHECKIN_ID.test(id)),
  );
  return deps.store.save({
    leaderDiscordId: deps.leaderDiscordId,
    memberIds,
    leftOut: deps.leftOut,
    inGroup,
    seenPhotos: deps.seenPhotos,
    now: deps.now,
  });
}

/** Someone on the marking page. */
export interface ShownPerson extends KnownPerson {
  /** Null when the stored photo cannot be shown: they cannot be marked. */
  photo: string | null;
}

const inOurOwnRecords = (person: PersonFacts, rules: KnownPeopleRules) =>
  leftOutReasons(person, true, rules);

/**
 * About how many people wait to be marked, and how many are left off only
 * for having no photo. From our own records: Meetup is not asked who left.
 */
export async function knownPeopleCounts(deps: {
  store: Pick<KnownPeopleStore, 'activePeople' | 'rules'>;
  now: Date;
}): Promise<{ waiting: number; noPhoto: number }> {
  const reasons = (await deps.store.activePeople(deps.now)).map((person) =>
    inOurOwnRecords(person, deps.store.rules),
  );
  return {
    waiting: reasons.filter((why) => why.length === 0).length,
    noPhoto: reasons.filter((why) => why.join() === 'no-photo').length,
  };
}

async function withPhotos(
  store: Pick<KnownPeopleStore, 'photoPrints'>,
  people: readonly PersonFacts[],
): Promise<ShownPerson[]> {
  const prints =
    people.length === 0
      ? new Map<string, string>()
      : await store.photoPrints(people.map((p) => p.memberId));
  return people.map(({ memberId, name, events, lastEvent }) => ({
    memberId,
    name,
    events,
    lastEvent,
    photo: prints.get(memberId) ?? null,
  }));
}

export interface KnownPeoplePage {
  people: ShownPerson[];
  /** Where this page starts, counted in people on the list. */
  skip: number;
  /** How many of the list this page covers, with the people who left. */
  covers: number;
  /** Everyone on the list by our own records. */
  total: number;
  /** People this page covers who are not in the group any more. */
  goneIds: string[];
  /**
   * Everyone, on any page, who came lately and has a photo on Meetup. Some
   * are off the list, but an undo, a match, a lifted ban or our copy of the
   * photo arriving can bring them back. Someone whose only event is a
   * no-show that counts is not here, and comes back when it is corrected. Nobody
   * else comes up on a page, so Meetup is never asked about them.
   */
  cameWithPhoto: string[];
  /** What the events were, before anyone was looked up in them. */
  eventsRead: number | null;
}

/**
 * The next people to mark, most events first. Meetup is asked only about
 * these, and nobody is shown when it cannot say who of them is in the
 * group. Whoever calls this checks first that a leader is asking.
 */
export async function knownPeoplePage(deps: {
  store: Pick<
    KnownPeopleStore,
    'activePeople' | 'eventsRead' | 'photoPrints' | 'rules'
  >;
  membersInGroup: MembersInGroup;
  skip: number;
  now: Date;
}): Promise<KnownPeoplePage> {
  const { store, skip } = deps;
  // First, so that a reading that ends from here on shows.
  const eventsRead = await store.eventsRead();
  const active = (await store.activePeople(deps.now)).map((person) => ({
    ...person,
    reasons: inOurOwnRecords(person, store.rules),
  }));
  const list = active.filter((person) => person.reasons.length === 0);
  const covered = list.slice(skip, skip + KNOWN_PEOPLE_PAGE);
  const inGroup =
    covered.length === 0
      ? new Set<string>()
      : await deps.membersInGroup(covered.map((p) => p.memberId));
  const here = covered.filter((p) => inGroup.has(p.memberId));
  return {
    people: await withPhotos(store, here),
    skip,
    covers: covered.length,
    total: list.length,
    goneIds: covered
      .filter((p) => !inGroup.has(p.memberId))
      .map((p) => p.memberId),
    cameWithPhoto: active.filter((p) => p.photoOnMeetup).map((p) => p.memberId),
    eventsRead,
  };
}

/**
 * The same people again after a save that did not happen, without those who
 * are off the list by now. Nobody new comes in, since nobody new was looked
 * at. Meetup is not asked: it was, for the save.
 */
export async function samePeopleAgain(deps: {
  store: Pick<KnownPeopleStore, 'peopleById' | 'photoPrints' | 'rules'>;
  memberIds: readonly string[];
  without: ReadonlySet<string>;
  now: Date;
}): Promise<ShownPerson[]> {
  const { store } = deps;
  const ids = [...new Set(deps.memberIds)]
    .filter((id) => CHECKIN_ID.test(id) && !deps.without.has(id))
    .slice(0, KNOWN_PEOPLE_PAGE);
  const people = ids.length === 0 ? [] : await store.peopleById(ids, deps.now);
  return withPhotos(
    store,
    people.filter((p) => inOurOwnRecords(p, store.rules).length === 0),
  );
}
