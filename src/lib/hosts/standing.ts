/**
 * Whether someone who asked for an event is banned or suspended right now,
 * for the leaders who decide on the request. Never for the person
 * themselves, other members or a public channel. It decides nothing itself:
 * publishing refuses someone banned (publishRequest.ts), and a suspension is
 * the leader's call.
 */
import dayjs from 'dayjs';

import {
  isSuspensionActive,
  lastSuspendedDay,
} from '../helpers/suspensionList.js';
import type { PostgresBanRepository } from '../repositories/postgresBanRepository.js';
import type { SuspensionRepository } from '../repositories/types.js';

export interface Standing {
  banned: boolean;
  /** The last day of an active suspension, 'YYYY-MM-DD'. */
  suspendedUntil?: string;
}

export interface StandingSources {
  bans: () => Promise<Pick<PostgresBanRepository, 'activeMemberIds'>>;
  suspensions: () => Promise<Pick<SuspensionRepository, 'listByMemberIds'>>;
  now: () => Date;
}

/**
 * By Meetup id, for everyone asked about. Who counts as banned is the one
 * rule publishing uses too (bannedAccounts.ts). Rejects when either cannot be read; never "fine"
 * instead.
 */
export async function readStandings(
  sources: StandingSources,
  memberIds: string[],
): Promise<Map<string, Standing>> {
  const ids = [...new Set(memberIds)];
  const [banned, records] = await Promise.all([
    sources.bans().then((repo) => repo.activeMemberIds(ids)),
    sources.suspensions().then((repo) => repo.listByMemberIds(ids)),
  ]);
  const now = sources.now();
  return new Map(
    ids.map((id) => {
      const days = records
        .filter((r) => r.memberId === id && isSuspensionActive(r, now))
        .map(lastSuspendedDay)
        .sort();
      return [
        id,
        {
          banned: banned.has(id),
          ...(days.length === 0
            ? {}
            : { suspendedUntil: days[days.length - 1] }),
        },
      ];
    }),
  );
}

/** "Banned", "Suspended until Jan 12, 2027", both or none. */
export function standingLabels(standing: Standing): string[] {
  return [
    ...(standing.banned ? ['Banned'] : []),
    ...(standing.suspendedUntil === undefined
      ? []
      : [
          `Suspended until ${dayjs(standing.suspendedUntil).format('MMM D, YYYY')}`,
        ]),
  ];
}
