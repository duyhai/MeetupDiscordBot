import { COUNT_READ_LIMIT } from '../menuCounts.js';
import type { DashboardPageDeps } from './dashboardPages.js';

/** Every Meetup member we know the viewer to be. */
export interface ViewerMeetupIds {
  /** The Meetup account linked to their Discord account; undefined: none. */
  linked: string | undefined;
  /** That one, and each one they sent a request as with this Discord account. */
  all: ReadonlySet<string>;
}

/**
 * Who the viewer is on Meetup, for everything that shows, counts or asks for
 * co-host feedback: none of it may be about them. Someone who has since
 * linked another Meetup account is still known by the requests they sent.
 * Rejects when either cannot be read, or their requests cannot be read in
 * time: then nobody's feedback is read.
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
