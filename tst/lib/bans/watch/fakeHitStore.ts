import { vi } from 'vitest';

import {
  BAN_HIT_LEASE_MINUTES,
  BanHitClaim,
  banHitId,
  BanHitKey,
  banHitPersonId,
  BanHitReason,
  BanPlace,
  BanSighting,
  isCertainReason,
} from '../../../../src/lib/bans/types.js';
import { BanAlertDeps } from '../../../../src/lib/bans/watch/alert.js';
import { LogEntry } from '../../../../src/lib/helpers/discordLogger.js';

interface Row {
  claim: BanHitClaim;
  claimedAt: number;
  posted: boolean;
  token: string;
  /** When last seen while the alert was due, and when they left (0: here). */
  firstAt: number;
  leftAt: number;
  postedAt: number;
}

/**
 * member_ban_hits in memory, with the repository's rules: a claim is held
 * for the lease, a posted row is never claimed again, a released one is free
 * at once. A Discord account seen by the verify, link or server check is one
 * sighting whichever saw it: posted or held in one place, it is not claimed in
 * another. An id match takes over from a name match, and a posted row whose
 * person left before the sighting is claimed again. `listed` says whether a
 * ban still lists what a claim matched on. Time only moves when a test moves
 * it, but for one tick per write.
 */
export function fakeHitStore() {
  const rows = new Map<string, Row>();
  const lease = BAN_HIT_LEASE_MINUTES * 60_000;
  let now = Date.UTC(2026, 11, 20, 12);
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
  let clock = 0;
  const tick = (): number => {
    clock += 1;
    return now + clock;
  };
  const asSure = (row: Row, reason: BanHitReason): boolean =>
    isCertainReason(row.claim.reason) || !isCertainReason(reason);
  type Asked = BanHitKey & { reason?: BanHitReason; seenAt?: Date };
  const state = { listed: (_claim: BanHitClaim): boolean => true };
  /** The repository's ALERTED_SQL. */
  const alerted = (key: Asked, seenAt: number): boolean =>
    [rows.get(banHitId(key)), ...siblings(key)].some(
      (row) =>
        row?.posted === true &&
        (row.leftAt === 0 || row.leftAt >= seenAt) &&
        asSure(row, key.reason ?? 'name'),
    );
  const timeOf = ({ seenAt }: { seenAt?: Date }): number =>
    seenAt?.getTime() ?? tick();
  /** Whether a sighting is to be alerted whatever the row's lease says. */
  const reopens = (row: Row, claim: BanHitClaim, seenAt: number): boolean =>
    (row.posted && row.leftAt > 0 && row.leftAt < seenAt) ||
    !asSure(row, claim.reason);
  /** Whether it may take over a row whose alert was never posted. */
  const takesOver = (row: Row, claim: BanHitClaim): boolean =>
    !row.posted &&
    (asSure({ ...row, claim }, row.claim.reason) || !state.listed(row.claim));
  const put = (
    { seenAt: _, ...claim }: BanHitClaim,
    seenAt: number,
    claimedAt: number,
    token: string,
  ): void => {
    const row = rows.get(banHitId(claim));
    rows.set(banHitId(claim), {
      claim,
      claimedAt,
      posted: false,
      token,
      firstAt: Math.max(row?.firstAt ?? 0, seenAt),
      leftAt: 0,
      postedAt: 0,
    });
  };
  return {
    rows,
    state,
    clock: async (): Promise<Date> => new Date(tick()),
    advance(ms: number): void {
      now += ms;
    },
    claimHit: async (claim: BanHitClaim): Promise<string | undefined> => {
      const row = rows.get(banHitId(claim));
      const seenAt = timeOf(claim);
      if (
        !state.listed(claim) ||
        siblings(claim).some(
          (other) =>
            asSure(other, claim.reason) &&
            (other.posted
              ? other.leftAt === 0 || other.leftAt >= seenAt
              : now - other.claimedAt <= lease),
        )
      ) {
        return undefined;
      }
      if (
        row !== undefined &&
        !reopens(row, claim, seenAt) &&
        !(takesOver(row, claim) && now - row.claimedAt > lease)
      ) {
        return undefined;
      }
      const token = nextToken();
      put(claim, seenAt, now, token);
      return token;
    },
    storeHits: async (claims: readonly BanHitClaim[]): Promise<void> => {
      for (const claim of claims) {
        const row = rows.get(banHitId(claim));
        const seenAt = timeOf(claim);
        if (state.listed(claim) && !alerted(claim, seenAt)) {
          if (row === undefined || reopens(row, claim, seenAt)) {
            put(claim, seenAt, -Infinity, '');
          } else if (takesOver(row, claim)) {
            put(claim, seenAt, row.claimedAt, row.token);
          }
        }
      }
    },
    sightings: async (): Promise<BanSighting[]> =>
      [...rows.values()]
        .filter((row) => row.posted && row.claim.source !== 'rsvp')
        .map((row) => ({ ...row.claim, left: row.leftAt > 0 })),
    markLeft: async (
      place: BanPlace,
      ids: readonly string[],
      before?: Date,
    ) => {
      const sources = {
        group: ['roster'],
        pending: ['pending'],
        server: ['verify', 'link', 'server-join'],
      }[place];
      const keys = ids.map((id) => `${place === 'server' ? 'd' : 'm'}:${id}`);
      for (const row of rows.values()) {
        if (
          row.posted &&
          row.leftAt === 0 &&
          row.postedAt < (before?.getTime() ?? Infinity) &&
          sources.includes(row.claim.source) &&
          keys.includes(row.claim.subjectKey)
        ) {
          row.leftAt = tick();
        }
      }
    },
    settle: async (hits: readonly (BanHitKey & { seenAt: Date })[]) => {
      for (const hit of hits) {
        const row = rows.get(banHitId(hit));
        if (
          row &&
          !row.posted &&
          now - row.claimedAt > lease &&
          row.firstAt <= hit.seenAt.getTime()
        ) {
          row.posted = true;
          row.postedAt = tick();
          row.leftAt = row.firstAt;
        }
      }
    },
    markPosted: async (key: BanHitKey, token: string): Promise<void> => {
      const row = rows.get(banHitId(key));
      if (row && row.token === token) {
        row.posted = true;
        row.postedAt = tick();
      }
    },
    release: async (key: BanHitKey, token: string): Promise<void> => {
      const row = rows.get(banHitId(key));
      if (row && !row.posted && row.token === token) row.claimedAt = -Infinity;
    },
    posted: async (keys: readonly Asked[]): Promise<string[]> =>
      keys.filter((key) => alerted(key, timeOf(key))).map(banHitId),
    unposted: async (): Promise<BanHitClaim[]> =>
      [...rows.values()]
        .filter(
          (row) =>
            !row.posted &&
            !alerted(row.claim, row.firstAt) &&
            now - row.claimedAt > lease,
        )
        .map((row) => ({ ...row.claim, seenAt: new Date(row.firstAt) })),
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
