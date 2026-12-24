/**
 * Marking people the Leadership Team already knows as photo-checked, so
 * hosts need not check them at the door.
 *
 * Apart from src/lib/checkin on purpose: this list asks about bans, and
 * check-in code may not know they exist (tst/lib/checkin/isolation.test.ts).
 */

/** Who belongs on the list. Leadership's choices, each easy to change. */
export interface KnownPeopleRules {
  /** Active means: came to, or hosted, an event in this many months. */
  activeMonths: number;
  /** ... and to at least this many events. */
  activeMinEvents: number;
  /** Nobody can have been checked against a photo that is not there. */
  leaveOffNoPhoto: boolean;
  /** A host looked and had a doubt, which memory should not overrule. */
  leaveOffNotSure: boolean;
  /** A suspension is about attendance, not about who someone is. */
  leaveOffSuspended: boolean;
}

export const KNOWN_PEOPLE_RULES: Readonly<KnownPeopleRules> = {
  activeMonths: 12,
  activeMinEvents: 1,
  leaveOffNoPhoto: true,
  leaveOffNotSure: true,
  leaveOffSuspended: false,
};

/** What our own database says about one person. */
export interface PersonFacts {
  memberId: string;
  /** Null when Meetup's name is not stored. */
  name: string | null;
  /** Events they came to or hosted in the active months. */
  events: number;
  lastEvent: Date | null;
  /** The group's member pass has stored them at some time. */
  onFile: boolean;
  hasPhoto: boolean;
  photoChecked: boolean;
  banned: boolean;
  suspended: boolean;
  /** When a host last answered "not sure", with no later match. */
  notSureAt: Date | null;
}

export type LeftOutReason =
  | 'banned'
  | 'not-on-our-list'
  | 'left-group'
  | 'already-checked'
  | 'not-sure'
  | 'no-photo'
  | 'no-recent-event'
  | 'suspended';

/**
 * Every reason this person is left off, the one to show first; none means
 * they are on the list. Someone we hold nothing about is only "not on our
 * list": the other reasons would all be true and say nothing.
 */
export function leftOutReasons(
  person: PersonFacts,
  inGroup: boolean,
  rules: Readonly<KnownPeopleRules> = KNOWN_PEOPLE_RULES,
): LeftOutReason[] {
  const banned: LeftOutReason[] = person.banned ? ['banned'] : [];
  if (
    !person.onFile &&
    person.events === 0 &&
    !person.photoChecked &&
    person.notSureAt === null
  ) {
    return [...banned, 'not-on-our-list'];
  }
  const rest: [LeftOutReason, boolean][] = [
    ['left-group', !inGroup],
    ['already-checked', person.photoChecked],
    ['not-sure', rules.leaveOffNotSure && person.notSureAt !== null],
    ['no-photo', rules.leaveOffNoPhoto && !person.hasPhoto],
    ['no-recent-event', person.events < rules.activeMinEvents],
    ['suspended', rules.leaveOffSuspended && person.suspended],
  ];
  return [
    ...banned,
    ...rest.filter(([, applies]) => applies).map(([reason]) => reason),
  ];
}

export interface KnownPerson {
  memberId: string;
  name: string | null;
  events: number;
  lastEvent: Date | null;
}

/** Never carries a name: some of these people are banned. */
export interface LeftOutPerson {
  memberId: string;
  reasons: LeftOutReason[];
  /** For "not sure": when the host said so. */
  notSureAt: Date | null;
}

export type SaveOutcome =
  | {
      kind: 'saved';
      batchId: number;
      marked: string[];
      /** Left as they were: the first record stands. */
      alreadyChecked: string[];
    }
  /** Everyone was photo-checked already; no save was made. */
  | { kind: 'nothing-new'; alreadyChecked: string[] }
  /** Someone no longer belongs on the list. Nobody was marked. */
  | { kind: 'dropped-off'; people: LeftOutPerson[] }
  /** The leader has no linked Meetup account. Nobody was marked. */
  | { kind: 'not-linked' };

export type UndoOutcome =
  | {
      kind: 'undone';
      /** Not photo-checked any more. */
      removed: string[];
      /** Still photo-checked: a host matched them at the door meanwhile. */
      keptAsHostCheck: string[];
    }
  | { kind: 'already-undone' }
  | { kind: 'not-found' };
