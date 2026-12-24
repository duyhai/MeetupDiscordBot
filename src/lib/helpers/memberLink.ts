import {
  CommandInteraction,
  MessageContextMenuCommandInteraction,
  UserContextMenuCommandInteraction,
} from 'discord.js';
import { Logger } from 'tslog';

import { ApplicationCache } from '../../util/cache.js';
import { linkStr } from '../../util/discord.js';
import { ApplicationMemberRepository } from '../../util/memberRepository.js';
import { checkBanLive, productionBanLiveDeps } from '../bans/watch/live.js';
import { MeetupIdConflictError } from '../repositories/types.js';
import { logActivity, logAlert } from './discordLogger.js';
import { forgetMeetupTokens } from './meetupTokens.js';
import { VerifyContext } from './verifyContext.js';

const logger = new Logger({ name: 'memberLink' });

const strings = {
  // Names the account because a common cause is a browser still logged in
  // to someone else's meetup.com account, and reconnecting alone hands that
  // same account straight back.
  duplicateAccount: (meetupName: string) =>
    `The Meetup account you connected, "${meetupName}", is already linked ` +
    "to another Discord account. If that's the wrong account, log out of " +
    'meetup.com in your browser, log back in with your own account, and ' +
    'try again. If it is your account, please contact the mods.',
};

export class DuplicateMeetupAccountError extends Error {
  // The duplicate alert is posted where this is thrown; the marker tells
  // discordCommandWrapper to skip its generic failure alert.
  readonly alertHandled = true;
}

/**
 * The member connected a Meetup account that belongs to someone else. Their
 * saved connection has to go with the block: kept, it would be reused
 * silently on every retry and they could never choose a different account.
 * Best-effort, because a cache failure must not turn the block into a pass.
 */
async function forgetBlockedConnection(discordUserId: string) {
  try {
    await forgetMeetupTokens(await ApplicationCache(), discordUserId);
  } catch (error) {
    logger.error(
      `Could not clear the blocked Meetup connection: ${String(error)}`,
    );
  }
}

export interface MeetupLinkInfo {
  meetupId: string;
  meetupMemberUrl: string;
  meetupName: string;
}

/**
 * Records a successful Meetup link in the members table.
 * - Blocks (throws DuplicateMeetupAccountError) when the Meetup account is
 *   already linked to a different Discord user.
 * - Alerts (but allows) when this Discord user switches Meetup accounts.
 * - Repository failures never block onboarding: they alert instead.
 * - Ban watch: a saved link is compared with the ban list, unless the caller
 *   already did that itself (`banWatch: false`, as a verify does).
 * Returns whether the link was saved.
 */
export async function recordMeetupLink(
  member: Pick<VerifyContext, 'client' | 'userId' | 'username'>,
  info: MeetupLinkInfo,
  method: 'self_onboard' | 'sync_v2' | 'web_link',
  { banWatch = true }: { banWatch?: boolean } = {},
): Promise<boolean> {
  const { client } = member;
  const user = {
    id: member.userId,
    username: member.username,
    toString: () => `<@${member.userId}>`,
  };
  const meetupLink = linkStr(info.meetupName, info.meetupMemberUrl);
  try {
    const repo = await ApplicationMemberRepository();

    const claimedBy = await repo.findByMeetupId(info.meetupId);
    if (claimedBy && claimedBy.discordUserId !== user.id) {
      await logAlert(client, {
        title: 'Duplicate Meetup link blocked',
        description: `${user.toString()} tried to link ${meetupLink}, already linked to <@${
          claimedBy.discordUserId
        }>.`,
        fields: [{ name: 'Meetup ID', value: info.meetupId }],
      });
      await forgetBlockedConnection(user.id);
      throw new DuplicateMeetupAccountError(
        strings.duplicateAccount(info.meetupName),
      );
    }

    const existing = await repo.findByDiscordId(user.id);
    if (existing?.meetupId && existing.meetupId !== info.meetupId) {
      await logAlert(client, {
        title: 'Meetup account changed',
        description: `${user.toString()} switched their linked Meetup account.`,
        fields: [
          { name: 'Old Meetup ID', value: existing.meetupId, inline: true },
          { name: 'New Meetup ID', value: info.meetupId, inline: true },
        ],
      });
    }

    await repo.upsert({
      discordUserId: user.id,
      meetupId: info.meetupId,
      meetupName: info.meetupName,
      meetupMemberUrl: info.meetupMemberUrl,
      onboardMethod: method,
      onboardedBy: null,
    });

    // Ban watch, once the link is saved (a link that fails is not reported
    // as one): alerts leadership when this account or name is on the ban
    // list. It only reports, and it never throws.
    if (banWatch) {
      await checkBanLive(productionBanLiveDeps(client), 'link', {
        meetupId: info.meetupId,
        discordId: user.id,
        name: info.meetupName,
      });
    }

    // The host dashboard posts its own line for a website link.
    if (method !== 'web_link') {
      await logActivity(client, {
        title: 'Meetup account linked',
        description: `${user.toString()} (${user.username}) ↔ ${meetupLink}`,
        fields: [
          { name: 'Meetup ID', value: info.meetupId, inline: true },
          { name: 'Method', value: method, inline: true },
        ],
      });
    }
    return true;
  } catch (error) {
    if (error instanceof DuplicateMeetupAccountError) {
      throw error;
    }
    // The unique constraint caught a concurrent link that slipped past the
    // pre-check above; treat it exactly like the pre-checked duplicate.
    if (error instanceof MeetupIdConflictError) {
      await logAlert(client, {
        title: 'Duplicate Meetup link blocked',
        description: `${user.toString()} tried to link ${meetupLink}, already linked to another member (caught by unique constraint).`,
        fields: [{ name: 'Meetup ID', value: info.meetupId }],
      });
      await forgetBlockedConnection(user.id);
      throw new DuplicateMeetupAccountError(
        strings.duplicateAccount(info.meetupName),
      );
    }
    logger.error(`Failed to record Meetup link: ${String(error)}`);
    await logAlert(client, {
      title: 'Database write failed during onboarding',
      description: `Could not record Meetup link for ${user.toString()}: ${String(
        error,
      )}`,
    });
    return false;
  }
}

/**
 * Records a manual (mod-driven) onboard as a meetup_id=NULL row. The manual
 * flow is deprecated; every use is also alerted. Never throws, and never
 * downgrades an existing linked row.
 */
export async function recordManualOnboard(
  interaction:
    | CommandInteraction
    | MessageContextMenuCommandInteraction
    | UserContextMenuCommandInteraction,
  targetUserId: string,
): Promise<void> {
  const { client, user: mod } = interaction;
  try {
    const repo = await ApplicationMemberRepository();

    const existing = await repo.findByDiscordId(targetUserId);
    if (!existing?.meetupId) {
      await repo.upsert({
        discordUserId: targetUserId,
        meetupId: null,
        meetupName: null,
        meetupMemberUrl: null,
        onboardMethod: 'manual',
        onboardedBy: mod.id,
      });
    }
  } catch (error) {
    logger.error(`Failed to record manual onboard: ${String(error)}`);
  }
  // The deprecated-flow alert must reach moderators even when the DB is
  // unavailable; logAlert never throws.
  const message =
    `${mod.toString()} manually onboarded <@${targetUserId}>. ` +
    `They have no Meetup account on record and should go through automated verification.`;
  await logAlert(client, {
    title: 'Manual onboard used (deprecated flow)',
    description: message,
  });
}
