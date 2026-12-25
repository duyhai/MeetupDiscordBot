import type { HostResolveDeps } from '../lib/hosts/eligibility.js';
import { withDeadline } from '../util/deadline.js';

/**
 * The longest the staff ban check may take, link look-up included: the page
 * that triggered a re-check waits for it.
 */
export const BAN_READ_DEADLINE_MS = 5_000;

/**
 * Whether an active ban records a staff member's Discord account, or the
 * Meetup account linked to it. The host site's own look-ups, so both sites
 * always agree. Rejects when either cannot be read: never "not banned".
 */
export function staffBanCheck(
  deps: Pick<HostResolveDeps, 'isBanned' | 'meetupIdForDiscord'>,
): (discordUserId: string) => Promise<boolean> {
  return (discordUserId) =>
    withDeadline(BAN_READ_DEADLINE_MS, async () => {
      const meetupId = await deps.meetupIdForDiscord(discordUserId);
      return deps.isBanned({
        meetupIds: meetupId === undefined ? [] : [meetupId],
        discordIds: [discordUserId],
      });
    });
}
