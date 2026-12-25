import { Logger } from 'tslog';

import type { RequestNews } from '../../lib/hostingPath/cohostMessages.js';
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
  finished: { volunteer: false, hosts: true },
  declined: { volunteer: true, hosts: false },
  removed: { volunteer: true, hosts: false },
  commented: { volunteer: true, hosts: true },
};

/**
 * The event's hosts who can open its requests: the request pages are for
 * hosts, and a first-time co-host, added here or on Meetup, is not one yet.
 */
export async function hostsToTell(
  deps: Pick<CohostPageDeps, 'isSiteHost'>,
  event: HostEvent,
): Promise<string[]> {
  const ids = event.hosts.map((host) => host.id);
  const open = await Promise.all(ids.map((id) => deps.isSiteHost(id)));
  return ids.filter((_, i) => open[i]);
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
  // This is sent once and never tried again, so a host who cannot be checked
  // right now is told: a link that may not open beats no message.
  const isSiteHost = async (id: string) => {
    try {
      return await deps.isSiteHost(id);
    } catch (error: unknown) {
      logger.warn(
        `Host check failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return true;
    }
  };
  const run = async () => {
    const to = [
      ...(readers.volunteer ? [request.meetupMemberId] : []),
      ...(readers.hosts ? await hostsToTell({ isSiteHost }, event) : []),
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
