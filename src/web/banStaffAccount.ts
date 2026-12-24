import type { BanIdentityDeps } from '../lib/bans/identities.js';
import { staffRolesIn } from './roleBadges.js';

export interface StaffAccountDeps {
  /** The member's Discord role ids, asked live; none when not in the server. */
  roleIds(discordUserId: string): Promise<readonly string[]>;
  /** The Discord account linked to a Meetup account, if any. */
  linkedDiscordId(meetupId: string): Promise<string | undefined>;
  /** Meetup's status in the group (LEADER is an organizer); undefined when not in it. */
  meetupStatus(meetupId: string): Promise<string | undefined>;
}

/**
 * Whether an account is a staff member's: it holds the Leadership,
 * Moderator or Organizer role on Discord (a Meetup account through its
 * link), or is an organizer of the group on Meetup. Rejects when a source
 * it still needs cannot answer.
 */
export function staffAccountCheck(
  deps: StaffAccountDeps,
): BanIdentityDeps['isStaffAccount'] {
  const holdsStaffRole = async (discordUserId: string) =>
    staffRolesIn(await deps.roleIds(discordUserId)).length > 0;
  return async (kind, value) => {
    if (kind === 'discord') {
      return holdsStaffRole(value);
    }
    const linked = await deps.linkedDiscordId(value);
    if (linked !== undefined && (await holdsStaffRole(linked))) {
      return true;
    }
    return (await deps.meetupStatus(value)) === 'LEADER';
  };
}
