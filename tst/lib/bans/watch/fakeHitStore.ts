import { vi } from 'vitest';

import {
  BAN_HIT_LEASE_MINUTES,
  BanHitClaim,
  banHitId,
  BanHitKey,
  banHitPersonId,
} from '../../../../src/lib/bans/types.js';
import { BanAlertDeps } from '../../../../src/lib/bans/watch/alert.js';
import { LogEntry } from '../../../../src/lib/helpers/discordLogger.js';

interface Row {
  claim: BanHitClaim;
  claimedAt: number;
  posted: boolean;
  token: string;
}

/**
 * member_ban_hits in memory, with the repository's rules: a claim is held
 * for the lease, a posted row is never claimed again, a released one is free
 * at once. A Discord account seen by the verify, link or server check is one
 * sighting whichever saw it: posted or held in one place, it is not claimed in
 * another. Time only moves when a test moves it.
 */
export function fakeHitStore() {
  const rows = new Map<string, Row>();
  const lease = BAN_HIT_LEASE_MINUTES * 60_000;
  let now = 1_000_000_000;
  let tokens = 0;
  const nextToken = (): string => {
    tokens += 1;
    return `token-${tokens}`;
  };
  /** The other rows for the same person and ban (see banHitPersonId). */
  const siblings = (key: BanHitKey): Row[] =>
    [...rows.values()].filter(
      (row) =>
        banHitId(row.claim) !== banHitId(key) &&
        banHitPersonId(row.claim) === banHitPersonId(key),
    );
  const isPosted = (key: BanHitKey): boolean =>
    rows.get(banHitId(key))?.posted === true ||
    siblings(key).some((row) => row.posted);
  return {
    rows,
    advance(ms: number): void {
      now += ms;
    },
    claimHit: async (claim: BanHitClaim): Promise<string | undefined> => {
      const row = rows.get(banHitId(claim));
      const token = nextToken();
      if (
        siblings(claim).some(
          (other) => other.posted || now - other.claimedAt <= lease,
        )
      ) {
        return undefined;
      }
      if (row === undefined) {
        rows.set(banHitId(claim), {
          claim,
          claimedAt: now,
          posted: false,
          token,
        });
        return token;
      }
      if (row.posted || now - row.claimedAt <= lease) {
        return undefined;
      }
      row.claimedAt = now;
      row.token = token;
      return token;
    },
    markPosted: async (key: BanHitKey, token: string): Promise<void> => {
      const row = rows.get(banHitId(key));
      if (row && row.token === token) row.posted = true;
    },
    release: async (key: BanHitKey, token: string): Promise<void> => {
      const row = rows.get(banHitId(key));
      if (row && !row.posted && row.token === token) row.claimedAt = -Infinity;
    },
    posted: async (keys: readonly BanHitKey[]): Promise<string[]> =>
      keys.filter(isPosted).map(banHitId),
    unposted: async (): Promise<BanHitClaim[]> =>
      [...rows.values()]
        .filter((row) => !isPosted(row.claim) && now - row.claimedAt > lease)
        .map((row) => row.claim),
    postedCount: (): number =>
      [...rows.values()].filter((row) => row.posted).length,
  };
}

export type FakeHitStore = ReturnType<typeof fakeHitStore>;

/**
 * Alert deps over a fake store, recording what was posted. `postOk` may be
 * changed between calls, or be a function of the entry.
 */
export function fakeAlertDeps(
  options: {
    enabled?: boolean;
    postOk?: boolean | ((entry: LogEntry) => boolean);
    store?: FakeHitStore;
  } = {},
) {
  const store = options.store ?? fakeHitStore();
  const posted: LogEntry[] = [];
  const state = { postOk: options.postOk ?? true };
  const deps: BanAlertDeps = {
    enabled: vi.fn(async () => options.enabled ?? true),
    posted: vi.fn(store.posted),
    claimHit: vi.fn(store.claimHit),
    markPosted: vi.fn(store.markPosted),
    release: vi.fn(store.release),
    post: vi.fn(async (entry: LogEntry) => {
      const ok =
        typeof state.postOk === 'function' ? state.postOk(entry) : state.postOk;
      if (ok) posted.push(entry);
      return ok;
    }),
  };
  return { deps, store, posted, state };
}
