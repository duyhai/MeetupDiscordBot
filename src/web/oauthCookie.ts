import crypto from 'crypto';

import { safeEqual } from './session.js';

/**
 * Sign-in state kept in the browser instead of Redis, so an unauthenticated
 * request never writes to the shared cache. The cookie is
 * `base64url(JSON {s, v, e, n?}).HMAC-SHA256(secret, 'oauth:' + that part)`.
 * Single use comes from the callback always clearing it, the 10-minute
 * expiry, and Discord codes being single-use.
 */
export interface OAuthCookiePayload {
  state: string;
  verifier: string;
  /** Epoch ms after which the cookie is refused. */
  expiresAt: number;
  /** The page to go back to; whoever opens the cookie checks it again. */
  next?: string;
}

/**
 * `oauth:` keeps this MAC apart from the session id's (`sid:`); the host
 * dashboard's cookie uses `host-oauth:`, so neither site's cookie opens on
 * the other.
 */
const mac = (body: string, secret: string, domain: string) =>
  crypto
    .createHmac('sha256', secret)
    .update(`${domain}:${body}`)
    .digest('base64url');

export function sealOAuthCookie(
  { state, verifier, expiresAt, next }: OAuthCookiePayload,
  secret: string,
  domain = 'oauth',
): string {
  const body = Buffer.from(
    JSON.stringify({ s: state, v: verifier, e: expiresAt, n: next }),
  ).toString('base64url');
  return `${body}.${mac(body, secret, domain)}`;
}

/** The state and verifier, or undefined when forged, malformed or expired. */
export function openOAuthCookie(
  value: string,
  secret: string,
  now: number,
  domain = 'oauth',
): { state: string; verifier: string; next?: string } | undefined {
  const dot = value.lastIndexOf('.');
  if (dot <= 0) {
    return undefined;
  }
  const body = value.slice(0, dot);
  if (!safeEqual(value.slice(dot + 1), mac(body, secret, domain))) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  const { s, v, e, n } = (parsed ?? {}) as Record<string, unknown>;
  if (
    typeof s !== 'string' ||
    typeof v !== 'string' ||
    typeof e !== 'number' ||
    !s ||
    !v ||
    !(now < e)
  ) {
    return undefined;
  }
  return {
    state: s,
    verifier: v,
    ...(typeof n === 'string' && { next: n }),
  };
}
