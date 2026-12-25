import { Logger } from 'tslog';
import { RewardRoleLevels } from '../../constants.js';
import { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import { ReadNotThere } from '../noShows/attendance.js';
import { BadgeCounts, getBadgeCounts } from './badgeCounts.js';
import { syncRewardRoles } from './onboardUser.js';
import { VerifyContext } from './verifyContext.js';

const logger = new Logger({ name: 'getUserRoles' });

/**
 * Applies the activity badges and reports the counts behind them, so the
 * caller can fold them into one summary.
 */
export async function getBadges(
  meetupClient: GqlMeetupClient,
  {
    guild,
    userId,
    username,
  }: Pick<VerifyContext, 'guild' | 'userId' | 'username'>,
  /** Tests only: our own no-shows. */
  readNotThere?: ReadNotThere,
): Promise<BadgeCounts> {
  logger.info(`Getting badges for ${username}`);

  const { hostedCount, attendedCount, attendedOnMeetup, marksUnread } =
    await getBadgeCounts(meetupClient, readNotThere);
  logger.info(JSON.stringify({ hostedCount, attendedCount }));

  const levels: RewardRoleLevels[] = [500, 100, 50, 20, 5, 1];
  const hostingRewards = levels.find((num) => hostedCount >= num);
  const attendanceRewards = levels.find((num) => attendedCount >= num);
  logger.info(JSON.stringify({ hostingRewards, attendanceRewards }));

  await syncRewardRoles(
    guild,
    userId,
    // With our no-shows unreadable the attendance badges stay as they are,
    // none given and none taken: the next sync that can read them decides.
    marksUnread
      ? { hosting: hostingRewards }
      : { hosting: hostingRewards, attendance: attendanceRewards },
    // A no-show on our site never takes a badge away that they already have.
    attendedOnMeetup === undefined
      ? {}
      : { attendance: levels.find((num) => attendedOnMeetup >= num) },
  );

  return { hostedCount, attendedCount };
}
