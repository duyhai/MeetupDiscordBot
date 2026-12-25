import type { ViewerMeetupIds } from '../../lib/hosts/ownRequest.js';
import { COUNT_READ_LIMIT } from '../menuCounts.js';
import type { DashboardPageDeps } from './dashboardPages.js';

/**
 * Who the viewer is on Meetup, for everything that shows, counts or asks for
 * co-host feedback, or says who is banned or suspended: none of it may be
 * about them. Someone who has since linked another Meetup account is still
 * known by the requests they sent. Rejects when either cannot be read, or
 * their requests cannot be read in time: then nothing of this is read about
 * anyone.
 */
export async function viewerMeetupIds(
  deps: Pick<DashboardPageDeps, 'viewerMeetupId' | 'eventRequests'>,
  discordUserId: string,
): Promise<ViewerMeetupIds> {
  const [linked, sentAs] = await Promise.all([
    deps.viewerMeetupId?.(discordUserId),
    deps
      .eventRequests()
      .then((store) => store.meetupIdsOf(discordUserId, COUNT_READ_LIMIT)),
  ]);
  return {
    linked,
    all: new Set(linked === undefined ? sentAs : [linked, ...sentAs]),
  };
}
