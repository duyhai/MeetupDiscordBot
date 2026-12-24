import type { BanIdentityDeps } from '../lib/bans/identities.js';
import { staffRolesIn } from './roleBadges.js';

export interface StaffAccountDeps {
  /** The member's Discord role ids, asked live; none when not in the server. */
  roleIds(discordUserId: string): Promise<readonly string[]>;
  /** The Discord account linked to a Meetup account, if any. */
  linkedDiscordId(meetupId: string): Promise<string | undefined>;
  /** The Meetup account linked to a Discord account, if any. */
  linkedMeetupId(discordUserId: string): Promise<string | undefined>;
  /** Meetup's status in the group (LEADER is an organizer); undefined when not in it. */
  meetupStatus(meetupId: string): Promise<string | undefined>;
}

/**
 * Whether an account is a staff member's: it holds the Leadership,
 * Moderator or Organizer role on Discord, or is an organizer of the group
 * on Meetup. Either kind of account is also judged by the one linked to it.
 * Rejects when a source it still needs cannot answer.
 */
export function staffAccountCheck(
  deps: StaffAccountDeps,
): BanIdentityDeps['isStaffAccount'] {
  const holdsStaffRole = async (discordUserId: string) =>
    staffRolesIn(await deps.roleIds(discordUserId)).length > 0;
  return async (kind, value) => {
    const discordId =
      kind === 'discord' ? value : await deps.linkedDiscordId(value);
    if (discordId !== undefined && (await holdsStaffRole(discordId))) {
      return true;
    }
    const meetupId =
      kind === 'meetup' ? value : await deps.linkedMeetupId(value);
    return (
      meetupId !== undefined && (await deps.meetupStatus(meetupId)) === 'LEADER'
    );
  };
}
