import type { Request, Response } from 'express';

import { PAY_METHODS } from '../../lib/fees/feeRules.js';
import { clearCookie, parseCookies, serializeCookie } from '../cookies.js';
import { pageLink } from '../html.js';
import { HOST_BASE } from './hostSession.js';
import { isPayPath } from './returnTo.js';

/**
 * The round trip a pay page sends a stale leadership session on.
 *
 * The pay page is outside the sign-in gate, so it cannot re-check a role
 * itself. When a leadership role that is past its ten minutes would change
 * what the page answers, the page sends the browser to PAY_RECHECK_PAGE,
 * which is behind the gate (the gate re-checks the role on the way) and
 * sends it straight back to the same pay page, at its clean address.
 *
 * Nothing in the address marks the way back, so a reload or a pasted
 * address behaves like any other visit. What stops a loop, should the role
 * ever still be stale on return, is a cookie set on the way back and
 * cleared by the pay page: with it, the page does not send anyone again
 * and does not count the stale role.
 *
 * When the role check itself is down, nobody is sent back at all: the gate
 * lets the request through marked `roleUnchecked`, and PAY_RECHECK_PAGE
 * answers with the pay page in place, the role uncounted. No redirect, so
 * nothing can loop whatever the browser does with its cookies.
 */
export const PAY_RECHECK_PAGE = `${HOST_BASE}/recheck`;
export const PAY_RECHECK_COOKIE = 'host_rc';
/** Long enough for one redirect; gone by the next visit. */
const GUARD_MAX_AGE_SEC = 60;

/** The only two things of a pay page's query that survive the trip. */
function extras(query: Request['query']): Record<string, string> {
  const out: Record<string, string> = {};
  const app = PAY_METHODS.find((method) => method === query.app);
  if (app !== undefined) {
    out.app = app;
  }
  if (query.again === '1') {
    out.again = '1';
  }
  return out;
}

/** Where the pay page at `payPath` sends a session to be re-checked. */
export function recheckHref(payPath: string, query: Request['query']): string {
  return pageLink(PAY_RECHECK_PAGE, { next: payPath, ...extras(query) }).href;
}

/**
 * Where a request for PAY_RECHECK_PAGE goes back to: a pay page and nothing
 * else, or undefined. `path` is the bare pay path, `href` has the extras.
 */
export function recheckTarget(query: Request['query']):
  | {
      path: string;
      href: string;
      /** `app` and `again`, validated: the pay page's own query. */
      query: Record<string, string>;
    }
  | undefined {
  const { next } = query;
  if (typeof next !== 'string' || !isPayPath(next)) {
    return undefined;
  }
  const kept = extras(query);
  return { path: next, href: pageLink(next, kept).href, query: kept };
}

/** Back to the pay page, with the one-shot guard set. */
export function sendBackToPay(res: Response, target: { href: string }): void {
  res.append(
    'Set-Cookie',
    serializeCookie(PAY_RECHECK_COOKIE, '1', {
      path: HOST_BASE,
      maxAgeSec: GUARD_MAX_AGE_SEC,
    }),
  );
  res.set('Cache-Control', 'no-store');
  res.redirect(303, target.href);
}

/** Whether this request has just come back from the trip; clears the mark. */
export function takeRecheckGuard(req: Request, res: Response): boolean {
  if (!parseCookies(req.headers.cookie).has(PAY_RECHECK_COOKIE)) {
    return false;
  }
  res.append('Set-Cookie', clearCookie(PAY_RECHECK_COOKIE, HOST_BASE));
  return true;
}
