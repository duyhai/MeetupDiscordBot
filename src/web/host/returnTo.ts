import crypto from 'crypto';

import { safeEqual } from '../session.js';

/**
 * Where a sign-in goes back to. The address is never a free-form URL: it is
 * a path on this site under /host, from a short alphabet, checked when it is
 * taken in and again when it is used. Between the two it rides in its own
 * cookie, signed together with the sign-in's state, so it cannot be edited,
 * moved to another sign-in, or supplied by the callback's query.
 */
export const HOST_NEXT_COOKIE = 'host_next';
export const NEXT_MAX_AGE_SEC = 600;
/** Its MAC domain: a session id or an OAuth cookie never verifies as one. */
const HOST_NEXT_DOMAIN = 'host-next';
const MAX_LENGTH = 200;

/** A pay page: /host/pay/<slug>, six characters of the slug alphabet. */
export const PAY_PATH = /^\/host\/pay\/[abcdefghjkmnpqrstuvwxyz23456789]{6}$/;

/**
 * /host, then whole segments, then at most one plain query. No '%', so
 * nothing encoded; no '\', ':', '@', '#', ';' or white space; no empty
 * segment, so no '//'.
 */
const RETURN_PATH = /^\/host(\/[A-Za-z0-9._~-]+)*(\?[A-Za-z0-9._~=&-]*)?$/;
const DOT_SEGMENT = /\/\.{1,2}(\/|$)/;
/** Sign-in itself and sign-out are never somewhere to return to. */
const NEVER = /^\/host\/(auth(\/|$)|login$|logout$)/;

/** A path on this site under /host that a sign-in may return to, or undefined. */
export function safeReturnPath(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > MAX_LENGTH ||
    !RETURN_PATH.test(value)
  ) {
    return undefined;
  }
  const path = value.split('?')[0];
  if (DOT_SEGMENT.test(path) || NEVER.test(path)) {
    return undefined;
  }
  return value;
}

export function isPayPath(path: string): boolean {
  return PAY_PATH.test(path);
}

/**
 * An address about money owed, loosely: anything under /host/pay (a pay
 * page, what it posts to, a mistyped or cut-off link to one) and
 * /host/recheck. Only for how a refusal there looks (plain, no drawing):
 * never a check that a pay page exists. Case is ignored, as the router
 * ignores it.
 */
export function isMoneyPath(path: string): boolean {
  return /^\/host\/(pay|recheck)(?![a-z0-9])/i.test(path);
}

/**
 * The same, for the address a request arrived with, however it was written:
 * absolute form, a query, an encoded letter, a doubled slash. Decoded once.
 * When the address cannot be read it counts as money: the plain page.
 */
export function isMoneyAddress(address: string): boolean {
  try {
    // A leading '//' would read as a host name.
    const { pathname } = new URL(address.replace(/^\/+/, '/'), 'http://x');
    return isMoneyPath(decodeURIComponent(pathname).replace(/\/{2,}/g, '/'));
  } catch {
    return true;
  }
}

const mac = (body: string, state: string, secret: string) =>
  crypto
    .createHmac('sha256', secret)
    .update(`${HOST_NEXT_DOMAIN}:${state}:${body}`)
    .digest('base64url');

/** The cookie value for `path`, good only for the sign-in that carries `state`. */
export function sealNext(path: string, state: string, secret: string): string {
  const body = Buffer.from(path, 'utf8').toString('base64url');
  return `${body}.${mac(body, state, secret)}`;
}

/**
 * The path a cookie value carries, or undefined when it was not sealed by
 * us for this state, or is not an address safeReturnPath accepts.
 */
export function openNext(
  value: string,
  state: string,
  secret: string,
): string | undefined {
  const dot = value.lastIndexOf('.');
  if (dot <= 0 || !state) {
    return undefined;
  }
  const body = value.slice(0, dot);
  if (!safeEqual(value.slice(dot + 1), mac(body, state, secret))) {
    return undefined;
  }
  return safeReturnPath(Buffer.from(body, 'base64url').toString('utf8'));
}
