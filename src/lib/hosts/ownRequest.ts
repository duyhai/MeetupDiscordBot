import type { EventRequest } from '../repositories/postgresEventRequestRepository.js';

/** The accounts saved on a request: whose it is, and who the ban check is about. */
export type RequestHost = Pick<
  EventRequest,
  'discordUserId' | 'meetupMemberId'
>;

/** Every Meetup member we know a leader to be. */
export interface ViewerMeetupIds {
  /** The Meetup account linked to their Discord account; undefined: none. */
  linked: string | undefined;
  /** That one, and each one they sent a request as with this Discord account. */
  all: ReadonlySet<string>;
}

/**
 * The viewer's own request: by the Discord account on it, or by any Meetup
 * member they are known to be. Nothing about the viewer is read, in the
 * queue, on Home or in Discord.
 */
export const isOwnRequest = (
  r: RequestHost,
  viewer: { discordUserId: string; meetupIds: ReadonlySet<string> },
): boolean =>
  r.discordUserId === viewer.discordUserId ||
  viewer.meetupIds.has(r.meetupMemberId);

/**
 * Whether a request may be the viewer's own without us knowing: they have
 * no linked Meetup account, and no Discord account was saved on it. What is
 * known or was said about its host is then neither read nor shown.
 */
export const mayBeOwnRequest = (
  r: Pick<EventRequest, 'discordUserId'>,
  viewer: { meetupId: string | undefined },
): boolean => viewer.meetupId === undefined && r.discordUserId === null;
