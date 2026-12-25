import { generateState } from 'arctic';

import { GUEST_HOST_BLACKLIST } from '../../constants.js';
import type {
  HostIdentity,
  HostResolution,
} from '../../lib/hosts/eligibility.js';
import { SafeUrl, html, pageLink } from '../html.js';
import { openOAuthCookie, sealOAuthCookie } from '../oauthCookie.js';
import { hostLayout } from './hostLayout.js';
import { HOST_BASE } from './hostSession.js';

/**
 * Check-in for someone on the Leadership Team who has never hosted and has
 * not linked their accounts, arriving from a check-in address.
 *
 * They sign in with Meetup, as everyone does, and then with Discord. So both
 * of their ids are known, each from its own sign-in, and every rule that
 * needs the viewer's Meetup id (nobody marks themself, who made a mark)
 * works as it does for anyone else. Nothing is linked or stored but the
 * session, whose role `leader` opens the check-in routes and nothing more.
 */

/** Carries the Meetup account from the first sign-in to the second. */
export const HOST_LEADER_COOKIE = 'host_leader';
/** Its MAC domain: no other cookie of ours opens as this one, nor it as one. */
const DOMAIN = 'host-leader';
const DISCORD_ID = /^[0-9]{17,20}$/;
const MEETUP_ID = /^[1-9][0-9]{0,19}$/;

/** A sign-in state is base64url, so only this step's has the dot. */
const LEADER_STATE = /^lead\.[A-Za-z0-9_-]{16,128}$/;
export const newLeaderState = (): string => `lead.${generateState()}`;
export const isLeaderState = (state: string): boolean =>
  LEADER_STATE.test(state);

/** The Meetup account a browser has just signed in with. */
export interface MeetupProof {
  meetupMemberId: string;
  name: string;
}

/** The proof, good only for the Discord sign-in that carries `state`. */
export function sealMeetupProof(
  proof: MeetupProof,
  state: string,
  expiresAt: number,
  secret: string,
): string {
  return sealOAuthCookie(
    {
      state,
      verifier: JSON.stringify([proof.meetupMemberId, proof.name]),
      expiresAt,
    },
    secret,
    DOMAIN,
  );
}

/** Undefined when it was not sealed by us, for this state, or has run out. */
export function openMeetupProof(
  value: string,
  state: string,
  now: number,
  secret: string,
): MeetupProof | undefined {
  const opened = openOAuthCookie(value, secret, now, DOMAIN);
  if (!opened || !isLeaderState(state) || opened.state !== state) {
    return undefined;
  }
  // Sealed by us, so it is the pair sealMeetupProof wrote.
  const [meetupMemberId, name] = JSON.parse(opened.verifier) as [
    string,
    string,
  ];
  return MEETUP_ID.test(meetupMemberId) ? { meetupMemberId, name } : undefined;
}

export type LeaderCheck =
  | { kind: 'leader' }
  /** The Meetup account signs in on its own by now: linked, or has hosted. */
  | {
      kind: 'known';
      resolution: Exclude<HostResolution, { kind: 'refused' }>;
    }
  | {
      kind: 'refused';
      reason: string;
      /** On the blocklist, with both accounts linked: linking is no way on. */
      linked?: boolean;
    };

export interface LeaderCheckDeps {
  resolve: (who: HostIdentity) => Promise<HostResolution>;
  /** The live Leadership Team check; no for someone not in our server. */
  isLeadership: (discordUserId: string) => Promise<boolean>;
}

/**
 * Whether these two accounts, both signed in to by one person, open check-in
 * as leadership now. Asked at sign-in and at every re-check. Each account
 * goes through resolveHost first, so a ban or a blocklist entry on either
 * one closes this way in as it closes every other. Neither may be linked: a
 * Discord account linked to another Meetup account must use that one, so
 * nobody has two Meetup ids here. Rejects when it cannot tell.
 */
export async function checkLeader(
  deps: LeaderCheckDeps,
  who: { meetupMemberId: string; discordUserId: string },
): Promise<LeaderCheck> {
  const { meetupMemberId, discordUserId } = who;
  if (!DISCORD_ID.test(discordUserId)) {
    return { kind: 'refused', reason: 'not a Discord id' };
  }
  const meetup = await deps.resolve({
    meetupMemberId,
    alsoDiscordId: discordUserId,
  });
  if (meetup.kind !== 'refused') {
    return { kind: 'known', resolution: meetup };
  }
  if (meetup.reason !== 'not-linked') {
    return meetup;
  }
  const discord = await deps.resolve({ discordUserId });
  if (discord.kind !== 'refused') {
    return { kind: 'refused', reason: 'linked to another Meetup account' };
  }
  if (discord.reason !== 'not-linked') {
    return discord;
  }
  if (GUEST_HOST_BLACKLIST.includes(discordUserId)) {
    return { kind: 'refused', reason: 'blacklisted' };
  }
  return (await deps.isLeadership(discordUserId)) === true
    ? { kind: 'leader' }
    : { kind: 'refused', reason: 'not on the Leadership Team' };
}

/** For a leader session anywhere but check-in. */
export const LEADER_ONLY_MESSAGE =
  'This sign-in opens check-in only. To use the other pages, sign in again ' +
  'and link your accounts.';

/**
 * After the Meetup sign-in: the Discord one, or linking, which starts at the
 * site's own Discord sign-in and comes back to `next`.
 */
export function leaderStepPage(
  nonce: string,
  discordHref: SafeUrl,
  next: string,
): string {
  return hostLayout({
    title: 'One more step',
    nonce,
    body: html`<div class="card">
      <h1>One more step</h1>
      <p>Your Meetup account is not linked to Discord yet.</p>
      <p>
        <strong>On the Leadership Team?</strong> Sign in with Discord too, so we
        can check your role. Then check-in opens. This does not link your
        accounts.
      </p>
      <p><a class="button" href="${discordHref}">Continue with Discord</a></p>
      <p>
        <strong>Everyone else:</strong> link your Meetup and Discord accounts
        first.
        <a href="${pageLink(`${HOST_BASE}/auth/discord/start`, { next })}"
          >Link your accounts</a
        >
      </p>
    </div>`,
  });
}
