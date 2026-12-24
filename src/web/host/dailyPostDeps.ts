import { Client, MessageFlags, PermissionFlagsBits } from 'discord.js';

import { isForEveryone } from '../../lib/features/flags.js';
import type { DailyPostDeps } from '../../lib/hostingPath/dailyPost.js';
import { organizerGroupEvents } from '../../lib/hosts/hostEvents.js';
import { PostgresCohostRepository } from '../../lib/repositories/postgresCohostRepository.js';
import { PostgresFeatureFlagRepository } from '../../lib/repositories/postgresFeatureFlagRepository.js';
import { ApplicationCache } from '../../util/cache.js';
import { dashboardOrigin } from '../dashboardDeps.js';
import { openAmong } from './cohostList.js';
import { alertVia } from './hostServices.js';
import { COHOST_PAGE } from './pathPage.js';

/**
 * The daily co-host post's production deps. The stored stages decide, not
 * one person's answer: it runs only with its own switch and the hosting
 * path both at Everyone. An unreadable flag rejects, so nothing is posted
 * and the failures are alerted.
 */
export function productionDailyPostDeps(
  getClient: () => Client | undefined,
  channelId: string,
): DailyPostDeps {
  const now = () => new Date();
  const upcoming = organizerGroupEvents(getClient);
  const store = () => PostgresCohostRepository.instance();
  return {
    now,
    cache: () => ApplicationCache(),
    active: async () => {
      const flags = await PostgresFeatureFlagRepository.instance();
      return (
        isForEveryone('hosting-path', await flags.get('hosting-path')) &&
        isForEveryone('cohost-daily-post', await flags.get('cohost-daily-post'))
      );
    },
    store,
    openAmong: async (eventIds) => {
      const events = await upcoming({ status: ['ACTIVE'] });
      const open = await openAmong(
        { store, now },
        events.filter((e) => eventIds.includes(e.id)),
      );
      return open.map(({ event }) => event);
    },
    channel: async () => {
      const client = getClient();
      if (!client?.user) {
        throw new Error('Discord client is not ready');
      }
      const channel = await client.channels.fetch(channelId);
      if (
        !channel?.isSendable() ||
        ('permissionsFor' in channel &&
          !channel
            .permissionsFor(client.user)
            ?.has([
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
            ]))
      ) {
        throw new Error('The co-host channel cannot be posted in');
      }
      return (content, nonce) =>
        channel.send({
          content,
          nonce,
          enforceNonce: true,
          allowedMentions: { parse: [] },
          flags: [MessageFlags.SuppressEmbeds],
        });
    },
    alert: alertVia(getClient),
    link: `${dashboardOrigin()}${COHOST_PAGE}`,
  };
}
