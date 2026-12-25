import { DASHBOARD_BASE } from '../lib/reports/dashboardPaths.js';

/**
 * Where a staff sign-in goes back to: the page a link (a ban alert's, say)
 * pointed at. Never a free-form address: a path on this site under
 * /dashboard, from a short alphabet, plus the few plain query fields listed
 * here. It is checked when it is taken in and again when it is used; in
 * between it rides in the signed sign-in cookie, never in Discord's address.
 */
const MAX_LENGTH = 200;

/**
 * /dashboard and whole segments. No '.', '%', '\\', ':', '@', '#', ';' or
 * white space, and no empty segment, so no '//' and nothing encoded.
 */
const PAGE_PATH = /^\/dashboard(\/[A-Za-z0-9_-]+)*$/;
/** Signing in and out, the request hop, Meetup's way back, and pictures: not pages to come back to. */
const NEVER = [
  /^\/dashboard\/(login$|logout$|auth(\/|$)|request-link(\/|$)|organizer-login\/|link\/)/i,
  /\/(photo|photo-checks\/photo\/[^/]+|thumb\/[a-z]+)$/i,
];

/** The query fields that say which list, page or ban; any other is dropped. */
const KEPT_FIELDS = ['ban', 'show', 'state', 'page'] as const;
const PLAIN_VALUE = /^[A-Za-z0-9-]{1,40}$/;

/**
 * The dashboard page `value` names, or undefined: an address that is not one,
 * and the dashboard's home, which needs no remembering.
 */
export function dashboardReturnPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_LENGTH * 10) {
    return undefined;
  }
  const at = value.indexOf('?');
  const path = at === -1 ? value : value.slice(0, at);
  if (
    path.length > MAX_LENGTH ||
    path === DASHBOARD_BASE ||
    !PAGE_PATH.test(path) ||
    NEVER.some((page) => page.test(path))
  ) {
    return undefined;
  }
  const given = new URLSearchParams(at === -1 ? '' : value.slice(at + 1));
  const kept = new URLSearchParams();
  for (const field of KEPT_FIELDS) {
    const values = given.getAll(field);
    if (values.length === 1 && PLAIN_VALUE.test(values[0])) {
      kept.set(field, values[0]);
    }
  }
  const query = kept.toString();
  return query ? `${path}?${query}` : path;
}

/** `address` (sign-in or its start), carrying the page to go back to, if any. */
export function withDashboardReturn(
  address: '/dashboard/login' | '/dashboard/auth/start',
  next: string | undefined,
): string {
  return next === undefined
    ? address
    : `${address}?next=${encodeURIComponent(next)}`;
}
