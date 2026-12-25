import { standingOf } from '../client/meetup/groupRoster.js';
import type { MembersInGroup } from './service.js';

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
      memberIds.filter((id) => standingOf(found.get(id)?.status) === 'in'),
    );
  };
}
