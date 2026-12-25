import { Logger } from 'tslog';

import Configuration from '../../configuration.js';
import { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import { ReadNotThere, notThereOrNone } from '../noShows/attendance.js';
import { countHostedEvents } from './countHostedEvents.js';

const logger = new Logger({ name: 'badgeCounts' });

export interface BadgeCounts {
  attendedCount: number;
  hostedCount: number;
  /** Meetup's own count, when a no-show on our site made it smaller. */
  attendedOnMeetup?: number;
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
 * where a host marked the member as a no-show on our site are subtracted.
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
  const missed =
    (await notThereOrNone(readNotThere))?.missedBy(userInfo.self.id) ?? 0;

  // Server-filtered by hostId, so this pages over the member's own hosted
  // events rather than the group's history, then the shared rule (no
  // cancelled events, no Open Houses). Same count getUserRoles relies on
  // for the guest_host role.
  const counts = {
    hostedCount: await countHostedEvents(meetupClient, userInfo.self.id),
    attendedCount: Math.max(0, onMeetup - missed),
    ...(missed > 0 && { attendedOnMeetup: onMeetup }),
  };
  logger.info(`Badge counts: ${JSON.stringify(counts)}`);
  return counts;
}
