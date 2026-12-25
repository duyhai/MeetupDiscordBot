import { Client } from 'discord.js';

import { checkBanLive, productionBanLiveDeps } from '../lib/bans/watch/live.js';
import { exchangeMeetupCode } from '../lib/client/oauth/providers.js';
import { logActivity } from '../lib/helpers/discordLogger.js';
import { storeMeetupTokens } from '../lib/helpers/meetupTokens.js';
import { LinkMeetupDeps } from '../lib/hosts/linkMeetup.js';
import { ApplicationCache } from '../util/cache.js';
import { ApplicationMemberRepository } from '../util/memberRepository.js';
import {
  alertVia,
  hostResolveDeps,
  verifyRunner,
} from './host/hostServices.js';
import { fetchMeetupSelf } from './host/meetupSignIn.js';
import { isServerMember } from './host/serverJoin.js';
import { organizerMemberId } from './organizerLoginDeps.js';

/** Production wiring for linkMeetupAccount, the same on both sites. */
export function linkMeetupDeps(
  getClient: () => Client | undefined,
): LinkMeetupDeps {
  return {
    organizerMemberId,
    exchangeCode: exchangeMeetupCode,
    fetchSelf: fetchMeetupSelf,
    watchBans: async (subject) => {
      const client = getClient();
      if (client) {
        await checkBanLive(productionBanLiveDeps(client), 'link', subject);
      }
    },
    // The same read, with the same time limit, as at every sign-in.
    isBanned: hostResolveDeps(getClient).isBanned,
    members: () => ApplicationMemberRepository(),
    verify: verifyRunner(getClient),
    isServerMember: (discordUserId) => isServerMember(getClient, discordUserId),
    keepTokens: async (discordUserId, tokens) =>
      storeMeetupTokens(await ApplicationCache(), discordUserId, tokens),
    activity: async (entry) => {
      const client = getClient();
      return client ? logActivity(client, entry) : false;
    },
    alert: alertVia(getClient),
  };
}
