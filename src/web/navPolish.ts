import type { RequestHandler } from 'express';

import { staticRaw } from './html.js';

/**
 * Hover preload for the host site's menu (Speculation Rules; Chrome and
 * Edge today, ignored elsewhere). Deliberately narrow, after a review of a
 * wider first try:
 *
 * - An allow-list, not "the menu minus exceptions": only pages that change
 *   slowly and only read data. A new menu item is never preloaded unless it
 *   is added here. Home, Co-host, Become a host and Wrapped are left out:
 *   they show what needs you now, or (Wrapped) can start a build.
 * - The server refuses any other preload before doing any work
 *   (refuseOtherPreloads), so a wrong or hand-made rule cannot cost a
 *   Meetup call or a build slot.
 * - The browser keeps a preloaded page for up to five minutes. Every POST
 *   on the host site, sign-out included, tells it to drop them
 *   (clearPreloadsOnPost), so your own actions and signing out never leave
 *   one behind; so does every answer that ends the session. A change made
 *   elsewhere can still show up to five minutes late on these three pages.
 * - Not on phones (mayPreload): see there.
 */
export const PRELOAD_PATHS = [
  '/host/calendar',
  '/host/history',
  '/host/leaderboard',
] as const;

/**
 * The rules, as the browser reads them: menu links to PRELOAD_PATHS, not
 * the page you are on, fetched (never run) when the pointer rests on one.
 * staticRaw takes no interpolation, so the paths are written out again;
 * navPolish.test.ts checks the two agree.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the block is exactly what the browser reads
export const PRELOAD_RULES = staticRaw`{"prefetch":[{"where":{"and":[{"selector_matches":"nav.site a"},{"href_matches":["/host/calendar","/host/history","/host/leaderboard"]},{"not":{"selector_matches":"[aria-current]"}}]},"eagerness":"moderate"}]}`;

/** Whether a Sec-Purpose (or older Purpose, X-Moz) header says "fetched ahead". */
export const isPreload = (purpose: string | undefined) =>
  purpose?.trimStart().toLowerCase().startsWith('prefetch') ?? false;

/**
 * Refuses a browser preload of anything outside PRELOAD_PATHS, before the
 * session is read or any page work starts. The browser throws a refused
 * preload away and makes a normal request when the link is clicked.
 */
export const refuseOtherPreloads: RequestHandler = (req, res, next) => {
  if (!isPreload(req.get('sec-purpose'))) {
    next();
    return;
  }
  const path = `${req.baseUrl}${req.path}`;
  if (
    req.method === 'GET' &&
    (PRELOAD_PATHS as readonly string[]).includes(path)
  ) {
    next();
    return;
  }
  res
    .status(403)
    .set('Cache-Control', 'no-store')
    .type('text/plain')
    .send('This page is not preloaded.');
};

/** The Clear-Site-Data value that drops preloaded pages and nothing else. */
export const CLEAR_PRELOADS = '"prefetchCache"';

/**
 * A phone has no hover, and recent Chrome on Android may treat "moderate" as
 * "the link is on screen": the bottom bar would then preload pages on every
 * view. Chrome and Edge say which they are in a header they always send.
 */
export const mayPreload = (req: { get(name: string): string | undefined }) =>
  req.get('sec-ch-ua-mobile') !== '?1';

/** Has the browser drop every preloaded page after any POST, sign-out included. */
export const clearPreloadsOnPost: RequestHandler = (req, res, next) => {
  if (req.method === 'POST') {
    res.set('Clear-Site-Data', CLEAR_PRELOADS);
  }
  next();
};
