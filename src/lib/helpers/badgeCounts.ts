import { Logger } from 'tslog';

import Configuration from '../../configuration.js';
import { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import { ReadNotThere, tryNotThere } from '../noShows/attendance.js';
import { countHostedEvents } from './countHostedEvents.js';

const logger = new Logger({ name: 'badgeCounts' });

export interface BadgeCounts {
  attendedCount: number;
  hostedCount: number;
  /** Meetup's own count, when a no-show on our site made it smaller. */
  attendedOnMeetup?: number;
  /**
   * Our no-shows could not be read, so attendedCount may hold one: no badge
   * may be given for it, as a badge stays.
   */
  marksUnread?: true;
}

/**
 * How many of the events the member missed Meetup still counts for them. It
 * takes some people out itself, so their own past events are listed; only
 * someone with such a mark costs this read. When it fails, all of them: the
 * lowest count gives no badge that would then stay, and the caller keeps the
 * ones Meetup's own count stands for (attendedOnMeetup).
 */
async function stillCounted(
  meetupClient: GqlMeetupClient,
  groupId: string,
  missed: readonly string[],
): Promise<number> {
  if (missed.length === 0) {
    return 0;
  }
  try {
    const { events } = await meetupClient.getSelfPastRsvpEvents(groupId);
    const listed = new Set(events.map(({ id }) => id));
    return missed.filter((id) => listed.has(id)).length;
  } catch (error: unknown) {
    logger.warn(
      `Own past events not readable, counting as low as it can be: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return missed.length;
  }
}

/**
 * Hosted and attended counts for the member behind this client.
 *
 * Both questions are answered by server-side filters instead of scanning the
 * group. The previous approach paginated every past event of the group
 * (~1,400) and then, through Promise.all, every RSVP page of each of those
 * events -- thousands of requests resident at once, which exhausted the
 * dyno's memory quota and flooded the log badly enough to destroy retention.
 *
 * Attendance uses self.rsvps with rsvpStatus [YES, ATTENDED], the same statuses
 * the old per-event scan filtered on, so the counts keep their meaning. It is
 * a server-side total, so the shared counting rule cannot be applied to it
 * without listing every RSVP; hosted events are listed and filtered. Events
 * where a host marked the member as a no-show on our site are subtracted
 * (stillCounted).
 *
 * Note for anyone extending this: self.memberEvents looks like the natural
 * source but serves only UPCOMING events -- eventStatus: PAST returns nothing
 * there, and its membershipsFilter does not appear to apply. Counting from it
 * silently yields zero, which strips every member's badges.
 */
export async function getBadgeCounts(
  meetupClient: GqlMeetupClient,
  readNotThere?: ReadNotThere,
): Promise<BadgeCounts> {
  const { groupId } = Configuration.meetup;
  const userInfo = await meetupClient.getUserInfo();

  const onMeetup = await meetupClient.getSelfPastRsvpCount(groupId);
  const { notThere, unread } = await tryNotThere(readNotThere);
  const missed = await stillCounted(
    meetupClient,
    groupId,
    notThere?.missedBy(userInfo.self.id) ?? [],
  );

  // Server-filtered by hostId, so this pages over the member's own hosted
  // events rather than the group's history, then the shared rule (no
  // cancelled events, no Open Houses). Same count getUserRoles relies on
  // for the guest_host role.
  const counts = {
    hostedCount: await countHostedEvents(meetupClient, userInfo.self.id),
    attendedCount: Math.max(0, onMeetup - missed),
    ...(missed > 0 && { attendedOnMeetup: onMeetup }),
    ...(unread && { marksUnread: true as const }),
  };
  logger.info(`Badge counts: ${JSON.stringify(counts)}`);
  return counts;
}
