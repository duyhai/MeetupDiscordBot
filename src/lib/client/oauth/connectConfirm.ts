import crypto from 'crypto';

import { ApplicationCache } from '../../../util/cache.js';
import { Tokens } from '../discord/types.js';

/**
 * The second half of "Connect to Meetup". After Meetup approves, the
 * approval waits here under a new state until the member confirms with
 * Discord. Then it is saved.
 *
 * No cookie is involved, so it still works when a phone finishes the Discord
 * step in the app or in another browser.
 */
const PENDING_KEY_PREFIX = 'meetup-connect-pending-';
const PENDING_TTL_SEC = 10 * 60;

const CONFIRM_STATE = /^connect-[A-Za-z0-9_-]{43}$/;

export interface PendingConnection {
  /** The member the link was made for. */
  discordUserId: string;
  /** PKCE verifier of the Discord sign-in. */
  codeVerifier: string;
  tokens: Tokens;
}

/** Whether a Discord callback's state belongs to this step. */
export function isConnectConfirmState(state: unknown): state is string {
  return typeof state === 'string' && CONFIRM_STATE.test(state);
}

/** Parks an approval; returns the state for the Discord sign-in. */
export async function parkConnection(
  pending: PendingConnection,
): Promise<string> {
  const state = `connect-${crypto.randomBytes(32).toString('base64url')}`;
  const cache = await ApplicationCache();
  await cache.set(
    `${PENDING_KEY_PREFIX}${state}`,
    JSON.stringify(pending),
    PENDING_TTL_SEC,
  );
  return state;
}

export async function findConnection(
  state: string,
): Promise<PendingConnection | undefined> {
  const cache = await ApplicationCache();
  const raw = await cache.get(`${PENDING_KEY_PREFIX}${state}`);
  return raw ? (JSON.parse(raw) as PendingConnection) : undefined;
}

export async function dropConnection(state: string): Promise<void> {
  const cache = await ApplicationCache();
  await cache.remove(`${PENDING_KEY_PREFIX}${state}`);
}
