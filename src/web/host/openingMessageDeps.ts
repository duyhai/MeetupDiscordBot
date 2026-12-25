/**
 * The "check-in is open" message, as production sends it. Apart from the
 * check-in pages' own files: it asks who the host site turns away, which
 * those must not know about (tst/lib/checkin/isolation.test.ts).
 */
import type { Client } from 'discord.js';

import { readCheckinEvent } from '../../lib/checkin/meetupEvent.js';
import { pacificMidnight } from '../../lib/checkin/when.js';
import { productionFeatures } from '../../lib/features/service.js';
import type { OpeningTickDeps } from '../../lib/hosts/checkinOpeningTick.js';
import { reminderPayload } from '../../lib/hosts/checkinReminders.js';
import { resolveHost } from '../../lib/hosts/eligibility.js';
import { organizerGroupEvents } from '../../lib/hosts/hostEvents.js';
import { withOrganizerMeetup } from '../../lib/reports/organizerMeetup.js';
import { PostgresCheckinOpeningRepository } from '../../lib/repositories/postgresCheckinOpeningRepository.js';
import { PostgresCheckinReminderRepository } from '../../lib/repositories/postgresCheckinReminderRepository.js';
import { ApplicationCache } from '../../util/cache.js';
import { dashboardOrigin } from '../dashboardDeps.js';
import { alertVia, hostResolveDeps } from './hostServices.js';

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Made once and kept: the list of upcoming events in it is read from Meetup
 * at most every 5 minutes, though the tick runs more often.
 */
export function productionOpeningTickDeps(
  getClient: () => Client | undefined,
): OpeningTickDeps {
  const fetchGroupEvents = organizerGroupEvents(getClient);
  const features = productionFeatures();
  const resolveDeps = hostResolveDeps(getClient);
  return {
    now: () => new Date(),
    cache: () => ApplicationCache(),
    // Asked as leadership: every stage but Off includes them.
    active: () =>
      features.enabled('check-in', { meetupMemberId: '', leadership: true }),
    upcoming: (now) => {
      // The same filter all day, so the kept list is found again.
      const from = pacificMidnight(now);
      return fetchGroupEvents({
        status: ['ACTIVE'],
        afterDateTime: from.toISOString(),
        beforeDateTime: new Date(from.getTime() + TWO_DAYS_MS).toISOString(),
      });
    },
    freshEvent: (eventId) =>
      withOrganizerMeetup(getClient(), (meetup) =>
        readCheckinEvent(meetup, eventId),
      ),
    reach: async (meetupMemberId) => {
      // The site's own sign-in rule. Whether they are a regular host is not
      // needed (a first-time host may check in), so it is not looked up.
      const person = await resolveHost(
        {
          ...resolveDeps,
          hasGuestHostRole: async () => true,
          isPromoted: async () => false,
        },
        { meetupMemberId },
      );
      return person.kind === 'refused' || person.discordUserId === undefined
        ? undefined
        : {
            discordId: person.discordUserId,
            leadership: person.staffRoles?.includes('leadership') === true,
          };
    },
    includes: (who) => features.decide('check-in', who),
    stopped: async (meetupMemberId) =>
      (await PostgresCheckinReminderRepository.instance()).stopped(
        meetupMemberId,
      ),
    store: () => PostgresCheckinOpeningRepository.instance(),
    send: async (discordId, message, whose) => {
      const client = getClient();
      if (!client) {
        throw new Error('Discord client is not ready');
      }
      return client.users.send(
        discordId,
        reminderPayload(message, whose, false, dashboardOrigin()),
      );
    },
    alert: alertVia(getClient),
  };
}
