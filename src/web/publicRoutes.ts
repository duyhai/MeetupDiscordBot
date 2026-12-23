import express, { RequestHandler } from 'express';

import {
  BASE_DISCORD_BOT_URL,
  LEGACY_APP_ORIGIN,
  PUBLIC_APP_ORIGIN,
  SHORT_LINKS,
} from '../constants.js';
import { HOST_BASE } from './host/hostSession.js';
import { dashboardRequestHop } from './requestLink.js';
import { REQUEST_ID_ONLY } from '../lib/hosts/requestPost.js';
import { isSlug } from '../lib/fees/payCode.js';

/**
 * Paths the herokuapp address keeps serving itself: the OAuth callbacks
 * Discord and Meetup have registered there, and the /redirect trampoline
 * Meetup's callback passes through. A sign-in started before the move, or
 * an old link in a DM, still completes.
 */
const LEGACY_KEPT_PATHS = new Set([
  '/dashboard/auth/callback',
  '/host/auth/discord/callback',
  '/connect/meetup/callback',
]);
const LEGACY_KEPT_PREFIXES = ['/redirect/'];

export function keptOnLegacyHost(path: string): boolean {
  return (
    LEGACY_KEPT_PATHS.has(path) ||
    LEGACY_KEPT_PREFIXES.some((prefix) => path.startsWith(prefix))
  );
}

/** The Host header's name, lowercased, without a port. */
function hostName(header: string | undefined): string {
  return (header ?? '').toLowerCase().replace(/:\d+$/, '');
}

/**
 * GET and HEAD on the herokuapp address go to the same path and query on
 * the main origin with a 302 (temporary while the move settles). POSTs stay:
 * a form loaded on the old address still submits there (its Origin is
 * allowed), where a redirect would turn it into a GET. Reads the Host header
 * itself, not req.hostname, so X-Forwarded-Host cannot steer it; the target
 * is the configured origin plus the request's own path.
 */
export function legacyHostRedirect(
  legacyOrigin: string = LEGACY_APP_ORIGIN,
  mainOrigin: string = PUBLIC_APP_ORIGIN,
): RequestHandler {
  const legacyHost = new URL(legacyOrigin).hostname;
  const active = legacyOrigin !== mainOrigin;
  return (req, res, next) => {
    if (
      !active ||
      (req.method !== 'GET' && req.method !== 'HEAD') ||
      hostName(req.headers.host) !== legacyHost ||
      keptOnLegacyHost(req.path)
    ) {
      next();
      return;
    }
    // An absolute-form request line (GET https://x/ HTTP/1.1) has no leading
    // '/': send it to the root rather than glue a host onto the origin.
    const path = req.originalUrl.startsWith('/') ? req.originalUrl : '/';
    res.redirect(302, `${mainOrigin}${path}`);
  };
}

/**
 * Public, no session: the short links (to their fixed targets, with no
 * query passed on) and the root, which sends visitors to the host and member
 * sign-in front door, and a request post's Dashboard button (any other
 * /requests/... falls through to the 404).
 */
export function publicRoutes(): express.Router {
  const router = express.Router({ caseSensitive: true, strict: false });
  for (const [path, target] of Object.entries(SHORT_LINKS)) {
    router.get(path, (_req, res) => {
      res.redirect(302, target);
    });
  }
  router.get('/', (_req, res) => {
    res.redirect(302, HOST_BASE);
  });
  // The pay link a host pastes into an event description: short, and on
  // the public address. Only a well-formed slug is passed on; whether a
  // fee is behind it is the pay page's answer.
  router.get('/pay/:slug', (req, res, next) => {
    const { slug } = req.params;
    if (!isSlug(slug)) {
      next();
      return;
    }
    res.redirect(302, `${HOST_BASE}/pay/${slug}`);
  });
  router.get('/requests/:id', (req, res, next) => {
    const id = req.params.id;
    if (!REQUEST_ID_ONLY.test(id)) {
      next();
      return;
    }
    res.redirect(302, dashboardRequestHop(id));
  });
  return router;
}

/**
 * Where a Meetup callback hands the browser on (a host sign-in, an organizer
 * renewal): the main origin, whose cookies hold the sign-in's state, even
 * when Meetup sent the member back through the herokuapp address. Local dev
 * stays on localhost.
 */
export const meetupCallbackForwardBase = () => BASE_DISCORD_BOT_URL;
