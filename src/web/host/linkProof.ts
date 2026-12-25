import { serializeCookie } from '../cookies.js';
import { openOAuthCookie, sealOAuthCookie } from '../oauthCookie.js';
import { safeReturnPath } from './returnTo.js';

/**
 * Which Discord account this browser has just proven, kept while its owner
 * signs in to Meetup to link it. Set by the Discord sign-in's own answer and
 * nowhere else, so the account that gets linked never comes from a form or
 * an address. __Host- and Path=/: no other subdomain can set it. Signed, not
 * encrypted: it holds nothing secret.
 */
export const HOST_LINK_COOKIE = '__Host-host_link';
const LINK_TTL_SEC = 15 * 60;
/** Its MAC domain: no other cookie of ours opens as this one. */
const HOST_LINK_DOMAIN = 'host-link-proof';
const DISCORD_ID = /^[0-9]{17,20}$/;

export interface LinkProof {
  /** The Meetup sign-in this goes with. */
  state: string;
  discordUserId: string;
  discordName: string;
  /** Where the sign-in was going, when it was going somewhere. */
  next?: string;
}

/** The Set-Cookie line for a proof made now. */
export function linkProofCookie(
  { state, discordUserId, discordName, next }: LinkProof,
  secret: string,
  now: number,
): string {
  const sealed = sealOAuthCookie(
    {
      state,
      verifier: JSON.stringify({ d: discordUserId, n: discordName, x: next }),
      expiresAt: now + LINK_TTL_SEC * 1000,
    },
    secret,
    HOST_LINK_DOMAIN,
  );
  return serializeCookie(HOST_LINK_COOKIE, sealed, {
    path: '/',
    maxAgeSec: LINK_TTL_SEC,
  });
}

/** The proof in a cookie value, or undefined when forged, malformed or expired. */
export function openLinkProof(
  value: string,
  secret: string,
  now: number,
): LinkProof | undefined {
  const opened = openOAuthCookie(value, secret, now, HOST_LINK_DOMAIN);
  if (!opened) {
    return undefined;
  }
  let parsed: { d?: unknown; n?: unknown; x?: unknown };
  try {
    parsed = (JSON.parse(opened.verifier) ?? {}) as typeof parsed;
  } catch {
    return undefined;
  }
  const { d, n, x } = parsed;
  if (typeof d !== 'string' || !DISCORD_ID.test(d) || typeof n !== 'string') {
    return undefined;
  }
  return {
    state: opened.state,
    discordUserId: d,
    discordName: n,
    next: safeReturnPath(x),
  };
}
