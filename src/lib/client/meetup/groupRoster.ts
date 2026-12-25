import { MEMBERSHIP_STATUSES, MeetupGroupMember } from './types.js';

/** Meetup's statuses of someone who is in the group (LEADER: an organizer). */
const IN_GROUP: ReadonlySet<string> = new Set(['ACTIVE', 'LEADER']);
const KNOWN: ReadonlySet<string> = new Set(MEMBERSHIP_STATUSES);

/**
 * What a membership status says: `in` the group, `out` of it (asked to join,
 * removed, blocked and the like), or `unknown` when Meetup gave none or one
 * this code does not know. Unknown is never taken for either of the others.
 */
export type GroupStanding = 'in' | 'out' | 'unknown';

export function standingOf(status: string | null | undefined): GroupStanding {
  if (typeof status !== 'string' || !KNOWN.has(status)) {
    return 'unknown';
  }
  return IN_GROUP.has(status) ? 'in' : 'out';
}

export interface RosterPerson {
  member: MeetupGroupMember;
  standing: GroupStanding;
}

const RANK: Record<GroupStanding, number> = { out: 0, unknown: 1, in: 2 };

/**
 * Everyone on the roster by Meetup id, in its order. Meetup's roster also
 * holds people who are not in the group. Someone on it twice counts once, by
 * the row that puts them nearest to being in the group.
 */
export function readRoster(
  roster: readonly MeetupGroupMember[],
): Map<string, RosterPerson> {
  const people = new Map<string, RosterPerson>();
  for (const member of roster) {
    const id = String(member.id).trim();
    const standing = standingOf(member.status);
    const known = people.get(id);
    if (known === undefined || RANK[standing] > RANK[known.standing]) {
      people.set(id, { member, standing });
    }
  }
  return people;
}

/** How many people have each status. One this code does not know is UNKNOWN. */
export function countByStatus(
  people: ReadonlyMap<string, RosterPerson>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { member, standing } of people.values()) {
    const status = standing === 'unknown' ? 'UNKNOWN' : String(member.status);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}
