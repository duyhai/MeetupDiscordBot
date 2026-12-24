import { Logger } from 'tslog';

import type { RequestNews } from '../../lib/hostingPath/cohostMessages.js';
import { isTakenOn } from '../../lib/hostingPath/cohostRules.js';
import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import type { CohostRequest } from '../../lib/repositories/postgresCohostRepository.js';
import type { CohostPageDeps } from './cohostKit.js';

const logger = new Logger({ name: 'hostDashboard' });

/** Whom each kind of news is for; the person who acted is left out later. */
const READERS: Record<RequestNews, { volunteer: boolean; hosts: boolean }> = {
  volunteered: { volunteer: false, hosts: true },
  withdrawn: { volunteer: false, hosts: true },
  'stepped-down': { volunteer: false, hosts: true },
  accepted: { volunteer: true, hosts: false },
  declined: { volunteer: true, hosts: false },
  removed: { volunteer: true, hosts: false },
  commented: { volunteer: true, hosts: true },
};

/**
 * The event's hosts who can open its requests. A co-host added here may
 * have never hosted before, and the request pages are for hosts.
 */
export async function hostsToTell(
  deps: Pick<CohostPageDeps, 'store' | 'hostedCounts'>,
  event: HostEvent,
): Promise<string[]> {
  const requests = await (await deps.store()).forEvents([event.id]);
  const added = new Set(
    requests.filter(isTakenOn).map((r) => r.meetupMemberId),
  );
  const ids = event.hosts.map((h) => h.id);
  const joined = ids.filter((id) => added.has(id));
  const counts =
    joined.length === 0
      ? new Map<string, number>()
      : await deps.hostedCounts(joined);
  return ids.filter((id) => !added.has(id) || (counts.get(id) ?? 0) > 0);
}

/**
 * Sends the Discord messages about what `actor` just did, without the page
 * waiting for them: whatever fails is only logged. Nothing for an event that
 * is not coming up, or could not be read.
 */
export function announceNews(
  deps: CohostPageDeps,
  news: RequestNews,
  request: Pick<CohostRequest, 'id' | 'meetupMemberId'>,
  event: HostEvent | undefined,
  actor: string,
): void {
  if (event === undefined) {
    return;
  }
  const readers = READERS[news];
  const run = async () => {
    const to = [
      ...(readers.volunteer ? [request.meetupMemberId] : []),
      ...(readers.hosts ? await hostsToTell(deps, event) : []),
    ].filter((id) => id !== actor);
    if (to.length > 0) {
      await deps.tell(
        news,
        { id: event.id, title: event.title },
        request.id,
        to,
        actor,
      );
    }
  };
  run().catch((error: unknown) => {
    logger.warn(
      `Co-host message (${news}) not sent: ${error instanceof Error ? error.name : 'Error'}`,
    );
  });
}
