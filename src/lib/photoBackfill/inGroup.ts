import type { MembersInGroup } from './service.js';

/** Meetup's statuses of someone who is in the group (LEADER: an organizer). */
const IN_GROUP: ReadonlySet<string> = new Set(['ACTIVE', 'LEADER']);

/**
 * Who of the asked people is in the group now. `read` must fail on any
 * answer it cannot use whole (getGroupMembershipsByIds with `strict`):
 * someone missing from it is taken to have left.
 */
export function membersInGroupFrom(
  read: (
    memberIds: string[],
  ) => Promise<ReadonlyMap<string, { status: string }>>,
): MembersInGroup {
  return async (memberIds) => {
    if (memberIds.length === 0) {
      return new Set();
    }
    const found = await read([...memberIds]);
    return new Set(
      memberIds.filter((id) => IN_GROUP.has(found.get(id)?.status ?? '')),
    );
  };
}
