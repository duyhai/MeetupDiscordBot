import { Guild, CommandInteraction, User } from 'discord.js';
import { Logger } from 'tslog';
import {
  RewardRoleLevels,
  RewardRoles,
  REWARD_ROLES,
  ServerRoles,
  SERVER_ROLES,
} from '../../constants.js';
import { ApplicationCache } from '../../util/cache.js';
import { isAdmin, linkStr } from '../../util/discord.js';
import { checkBanLive, productionBanLiveDeps } from '../bans/watch/live.js';
import { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import { MemberGender } from '../client/meetup/types.js';
import { logAlert } from './discordLogger.js';
import { updateBaselineSilently } from './identity/monitor.js';
import { forgetMeetupTokens } from './meetupTokens.js';
import { recordManualOnboard, recordMeetupLink } from './memberLink.js';
import { VerifyContext } from './verifyContext.js';

/**
 * A Meetup account that is not in the group. The alert naming the person is
 * posted where this is thrown, so discordCommandWrapper must skip its generic
 * failure alert rather than report the same event twice.
 */
export class NonMemberError extends Error {
  readonly alertHandled = true;
}

const strings = {
  welcomeMsg: (user: User) =>
    `
Welcome ${user.toString()}. \
Please go to <id:browse> in the left menu to join different discussion channels. \
Have fun exploring the server!
`,
  // Names the account because the usual cause is a browser logged in to
  // meetup.com with a different account than the one in the group, and
  // reconnecting alone hands that same account straight back.
  notGroupMember: (meetupName: string) =>
    `You're not a member of our Meetup group. You connected the Meetup ` +
    `account "${meetupName}". If that's the wrong account, log out of ` +
    'meetup.com in your browser, log back in with the account you joined ' +
    'the group with, and try again. If it is the right account, join the ' +
    'group on Meetup first and then try again.',
  replyToModerator:
    'User is onboarded! Please make sure you checked their intro, Meetup profile and name (FirstName + LastName/Initial)',
  invisibleCharacter: ' ',
};

const logger = new Logger({ name: 'onboardUserHelper' });

export async function addServerRole(
  guild: Guild,
  userId: string,
  role: ServerRoles,
) {
  const user = await guild.members.fetch(userId);
  const serverRole = await guild.roles.fetch(SERVER_ROLES[role]);
  await user.roles.add(serverRole);
}

export async function removeServerRole(
  guild: Guild,
  userId: string,
  role: ServerRoles,
) {
  const user = await guild.members.fetch(userId);
  const serverRole = await guild.roles.fetch(SERVER_ROLES[role]);
  await user.roles.remove(serverRole);
}

/**
 * Brings a member's reward roles in line with the levels they earned, using at
 * most one request.
 *
 * The previous shape of this -- remove all six levels of a category, then add
 * back the earned one -- cost 12 DELETEs plus up to 2 PUTs on every
 * verification, even for a member whose badges had not changed. discord.js
 * sends one REST call per role and they share a rate-limit bucket, so they
 * queue serially: measured at 9s of a ~11s verification in production on
 * 2026-08-16. Diffing first means an unchanged member costs nothing and a
 * changed one costs a single PATCH.
 *
 * Only the categories present in `targets` are rewritten. Everything else the
 * member holds -- organizer, moderator, the retired Discord-linked badge --
 * is carried through untouched.
 *
 * A level of `undefined` means "earned nothing here" and strips the category.
 * That case is load-bearing: it comes from `levels.find(...)` returning
 * undefined, and the old code path fetched roles by id without guarding it,
 * which resolved to EVERY role in the guild and produced
 * DiscordAPIError[50013] Missing Permissions.
 *
 * `keep`: the highest level of a category the member may keep if they hold
 * it already. It is never given to someone who does not.
 */
export async function syncRewardRoles(
  guild: Guild,
  userId: string,
  targets: Partial<Record<RewardRoles, RewardRoleLevels | undefined>>,
  keep: Partial<Record<RewardRoles, RewardRoleLevels | undefined>> = {},
) {
  const member = await guild.members.fetch(userId);

  const categories = Object.keys(targets) as RewardRoles[];
  // Every id we are responsible for, across the requested categories only.
  const managed = new Set(
    categories.flatMap((category) => Object.values(REWARD_ROLES[category])),
  );
  const earned = categories
    .map((category) => {
      const held = (
        Object.keys(REWARD_ROLES[category]).map(Number) as RewardRoleLevels[]
      ).filter(
        (kept) =>
          kept <= (keep[category] ?? 0) &&
          member.roles.cache.has(REWARD_ROLES[category][kept]),
      );
      const highest = Math.max(targets[category] ?? 0, ...held);
      const level = highest === 0 ? undefined : (highest as RewardRoleLevels);
      return level === undefined ? undefined : REWARD_ROLES[category][level];
    })
    .filter((id): id is string => Boolean(id));

  const current = [...member.roles.cache.keys()];
  const desired = new Set([
    ...current.filter((id) => !managed.has(id)),
    ...earned,
  ]);

  const unchanged =
    desired.size === current.length && current.every((id) => desired.has(id));
  if (unchanged) {
    logger.info(`Reward roles already correct for ${userId}; no change`);
    return;
  }

  // Logged on both sides of the call: the old remove-then-add path emitted
  // nothing once it succeeded, which is why its cost stayed invisible in
  // production until someone timed the gap between surrounding log lines.
  logger.info(`Updating reward roles for ${userId}`);
  await member.roles.set([...desired]);
  logger.info(`Reward roles updated for ${userId}`);
}

export async function onboardUserCommon(
  { guild, client }: Pick<VerifyContext, 'guild' | 'client'>,
  userId: string,
  gender: MemberGender,
  nickname?: string,
) {
  const user = await client.users.fetch(userId);
  const fullUsername = user.tag;

  logger.info(`User ${fullUsername} is getting onboarded`);

  const guildMember = await guild.members.fetch(userId);
  if (!isAdmin(guildMember)) {
    let targetNickName = nickname || guildMember.nickname;
    if (!targetNickName) {
      const { username } = user;
      // Ugly hack because of this:
      // https://github.com/discord/discord-api-docs/issues/667
      targetNickName = Array.from(username).join(strings.invisibleCharacter);
    }
    await guildMember.setNickname(targetNickName);
    logger.info(
      `Explicitly set ${fullUsername}'s nickname to ${targetNickName}`,
    );
    // Advance the baseline so the daily sweep does not report the bot's own
    // write as a suspicious name change. Failure is swallowed: this is a
    // background monitoring write, and onboarding (role assignment below)
    // outranks it -- it must complete even if the identity repository is
    // down. Losing one baseline update is survivable, since the next sweep
    // re-derives it from the member's actual current state.
    try {
      await updateBaselineSilently(guildMember);
    } catch (error: unknown) {
      logger.error(
        `Failed to update identity baseline for ${fullUsername}: ${String(error)}`,
      );
    }
  }

  switch (gender) {
    case 'MALE': {
      await addServerRole(guild, user.id, 'gents_lounge');
      logger.info(`User ${fullUsername} added to GentsLounge`);
      break;
    }
    case 'FEMALE': {
      await addServerRole(guild, user.id, 'ladies_lounge');
      logger.info(`User ${fullUsername} added to LadiesLounge`);
      break;
    }
    default:
      break;
  }
  await removeServerRole(guild, user.id, 'onboarding');
  logger.info(`User ${fullUsername} onboarded!`);
}

/*
 * Function to onboard a target user
 */
export async function onboardUser(
  interaction: CommandInteraction,
  userId: string,
  gender: MemberGender,
) {
  const { client } = interaction;
  const user = await client.users.fetch(userId);

  await onboardUserCommon(interaction, userId, gender);
  await recordManualOnboard(interaction, userId);
  await interaction.followUp({
    content: strings.replyToModerator,
    ephemeral: true,
  });
  await interaction.followUp({
    content: strings.welcomeMsg(user),
  });
}

/*
 * Function to onboard self
 */
export async function selfOnboardUser(
  meetupClient: GqlMeetupClient,
  member: VerifyContext,
): Promise<{ meetupMemberUrl: string; meetupName: string }> {
  const discordUser = {
    id: member.userId,
    username: member.username,
    toString: () => `<@${member.userId}>`,
  };

  const userInfo = await meetupClient.getUserInfo();
  const membershipInfo = await meetupClient.getUserMembershipInfo();

  // Ban watch, before the member check so a banned account that is not in
  // the group is seen too. It only reports: verification goes on whatever
  // it finds (the non-member alert below still fires), and it never throws.
  if (member.banWatch !== false) {
    await checkBanLive(productionBanLiveDeps(member.client), 'verify', {
      meetupId: userInfo.self.id,
      discordId: member.userId,
      name: userInfo.self.name,
    });
  }

  const isMeetupGroupMember = membershipInfo.groupByUrlname.isMember;

  if (!isMeetupGroupMember) {
    const cache = await ApplicationCache();
    await forgetMeetupTokens(cache, member.userId);

    logger.warn(
      `Non-member user failed to onboard: ${member.username}.
            Membership info: ${JSON.stringify(membershipInfo)}`,
    );

    // These are real people who wanted in and bounced off, so the alert
    // carries enough to reach them: the Meetup account they authorized with
    // is theirs even though they never joined the group.
    const { id: meetupId, name: meetupName, memberUrl } = userInfo.self;
    const profile = memberUrl
      ? linkStr(meetupName, memberUrl)
      : `${meetupName} (no profile url)`;

    await logAlert(member.client, {
      title: 'Non-member tried to verify',
      description: `${discordUser.toString()} (${
        discordUser.username
      }) authorized Meetup as ${profile} but is not in the group.`,
      fields: [
        { inline: true, name: 'Meetup ID', value: meetupId },
        {
          inline: true,
          name: 'Attempt',
          value: member.attempt,
        },
      ],
    });

    throw new NonMemberError(strings.notGroupMember(meetupName));
  }

  const { name } = userInfo.self;
  const cleanedName = name
    .split(' ')
    .filter(Boolean)
    .map((namePart, index) => {
      const formattedPart =
        namePart.charAt(0).toUpperCase() + namePart.slice(1).toLowerCase();

      if (index === 0) {
        return formattedPart;
      }
      return `${formattedPart.at(0)}.`;
    })
    .join(' ');

  logger.info(
    `Updating ${discordUser.username}'s display name to ${cleanedName} (Meetup name: ${name}).`,
  );
  const link = {
    meetupId: userInfo.self.id,
    meetupName: userInfo.self.name,
    meetupMemberUrl: userInfo.self.memberUrl,
  };
  if (member.saveLink) {
    await member.saveLink(link);
  } else {
    await recordMeetupLink(
      member,
      link,
      member.linkMethod ?? 'self_onboard',
      // The verify check above already compared this account: one check, one
      // alert and one wait per verify.
      { banWatch: false },
    );
  }
  await onboardUserCommon(
    member,
    discordUser.id,
    userInfo.self.gender,
    cleanedName,
  );
  return { meetupName: name, meetupMemberUrl: userInfo.self.memberUrl };
}
