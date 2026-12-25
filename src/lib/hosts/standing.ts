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
import type { RequestHost } from './ownRequest.js';

export interface Standing {
  banned: boolean;
  /** The last day of an active suspension, 'YYYY-MM-DD'. */
  suspendedUntil?: string;
}

export interface StandingSources {
  bans: () => Promise<Pick<PostgresBanRepository, 'bannedAmong'>>;
  suspensions: () => Promise<Pick<SuspensionRepository, 'listByMemberIds'>>;
  now: () => Date;
}

/**
 * One answer for each request, in their order. Who counts as banned is the
 * one rule publishing uses too (bannedAccounts.ts), asked about both accounts
 * on the request. A suspension goes by the Meetup account. Rejects when
 * either cannot be read; never "fine" instead.
 */
export async function readStandings(
  sources: StandingSources,
  requests: RequestHost[],
): Promise<Standing[]> {
  const ids = [...new Set(requests.map((r) => r.meetupMemberId))];
  const discordIds = requests
    .map((r) => r.discordUserId)
    .filter((id) => id !== null);
  const [banned, records] = await Promise.all([
    sources
      .bans()
      .then((repo) => repo.bannedAmong({ meetupIds: ids, discordIds })),
    sources.suspensions().then((repo) => repo.listByMemberIds(ids)),
  ]);
  const now = sources.now();
  return requests.map(({ meetupMemberId, discordUserId }) => {
    const days = records
      .filter(
        (r) => r.memberId === meetupMemberId && isSuspensionActive(r, now),
      )
      .map(lastSuspendedDay)
      .sort();
    return {
      banned:
        banned.meetupIds.includes(meetupMemberId) ||
        (discordUserId !== null && banned.discordIds.includes(discordUserId)),
      ...(days.length === 0 ? {} : { suspendedUntil: days[days.length - 1] }),
    };
  });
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
