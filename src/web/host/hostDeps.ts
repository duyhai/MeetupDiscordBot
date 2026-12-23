import crypto from 'crypto';
import { Client } from 'discord.js';
import express from 'express';
import { Logger } from 'tslog';
import {
  snapshotWrapped,
  storedTokenSelfCount,
} from '../../lib/snapshot/wrapped.js';
import { PostgresSnapshotRepository } from '../../lib/repositories/postgresSnapshotRepository.js';
import { PostgresWrappedBackfillRepository } from '../../lib/repositories/postgresWrappedBackfillRepository.js';
import { PostgresWrappedEntryRepository } from '../../lib/repositories/postgresWrappedEntryRepository.js';

import {
  APP_ORIGINS,
  PUBLIC_APP_ORIGIN,
  SERVER_ROLES,
} from '../../constants.js';
import { exchangeMeetupCode } from '../../lib/client/oauth/providers.js';
import { resolveHost } from '../../lib/hosts/eligibility.js';
import {
  HostEventsDeps,
  organizerGroupEvents,
} from '../../lib/hosts/hostEvents.js';
import { LogEntry, logActivity } from '../../lib/helpers/discordLogger.js';
import { withOrganizerMeetup } from '../../lib/reports/organizerMeetup.js';
import { PostgresEventRequestRepository } from '../../lib/repositories/postgresEventRequestRepository.js';
import { getRandomTip } from '../../util/tips.js';
import Configuration from '../../configuration.js';
import { GqlMeetupClient } from '../../lib/client/meetup/gqlClient.js';
import { wrappedBuildLimiter } from '../../lib/wrapped/cache.js';
import {
  forgetMeetupTokens,
  getUsableMeetupTokens,
  moveMeetupTokens,
  storeMeetupTokens,
} from '../../lib/helpers/meetupTokens.js';
import { ApplicationCache } from '../../util/cache.js';
import { ApplicationMemberRepository } from '../../util/memberRepository.js';
import { baseSecurityHeaders } from '../dashboardRouter.js';
import { dashboardDisabledReason, dashboardOrigin } from '../dashboardDeps.js';
import {
  buildDashboardLoginUrl,
  exchangeDashboardCode,
  fetchDiscordIdentity,
  hostRedirectUri,
} from '../discordOAuth.js';
import { html } from '../html.js';
import { discordRoleCheck } from '../roleGate.js';
import { timedCacheFactory } from '../timedCache.js';
import { hostLayout } from './hostLayout.js';
import { registerHostPages } from './hostPages.js';
import { AttendeeAdmission, createHostRouter } from './hostRouter.js';
import { registerCreatePages } from './createPage.js';
import {
  PATH_PAGE,
  FirstRequestDeps,
  PathPageDeps,
  firstRequestAccess,
  pathCard,
  pathNotes,
  registerPathPages,
} from './pathPage.js';
import {
  FLAG_DEADLINE_MS,
  productionFeatures,
} from '../../lib/features/service.js';
import { PostgresFeatureFlagRepository } from '../../lib/repositories/postgresFeatureFlagRepository.js';
import { withDeadline } from '../../util/deadline.js';
import { isPayPath } from './returnTo.js';
import { eventRsvpReader } from '../../lib/fees/rsvpRead.js';
import { readMeetupEventRsvps } from '../../lib/hosts/meetupFeeRsvps.js';
import { PostgresEventFeeRepository } from '../../lib/repositories/postgresEventFeeRepository.js';
import { FeeRouteDeps, feeHomeLine, registerFeeRoutes } from './feeRoutes.js';
import { attendedCount, feedbackOf } from '../../lib/hostingPath/progress.js';
import { readOrUndefined } from '../../lib/hostingPath/readOrUndefined.js';
import { PostgresHostingPathRepository } from '../../lib/repositories/postgresHostingPathRepository.js';
import {
  hostedCounts,
  volunteerFacts,
} from '../../lib/hostingPath/cohostFacts.js';
import { tellCohosts } from '../../lib/hostingPath/cohostMessages.js';
import { PostgresBanRepository } from '../../lib/repositories/postgresBanRepository.js';
import { PostgresCohostRepository } from '../../lib/repositories/postgresCohostRepository.js';
import { PostgresSuspensionRepository } from '../../lib/repositories/postgresSuspensionRepository.js';
import {
  CohostPageDeps,
  cohostHome,
  openEventCount,
  registerCohostPages,
  upcomingAsCohost,
} from './cohostPages.js';
import { requestLink } from './cohostKit.js';
import {
  FeedbackPageDeps,
  feedbackHome,
  registerFeedbackPages,
} from './feedbackPages.js';
import { PostgresFeedbackRepository } from '../../lib/repositories/postgresFeedbackRepository.js';
import { WrappedPageDeps, registerWrappedPage } from './wrappedPage.js';
import { registerLeaderboardPage } from './leaderboardPage.js';
import { PostgresPromotedHostRepository } from '../../lib/repositories/postgresPromotedHostRepository.js';
import { PostgresLeaderboardRepository } from '../../lib/repositories/postgresLeaderboardRepository.js';
import {
  cachedDisplayNames,
  discordUsername,
  displayName,
  displayNames,
  ensureServerMember,
  isServerMember,
} from './serverJoin.js';
import {
  alertVia,
  hostResolveDeps,
  postRequestToChannel,
  productionAnnouncer,
  productionCohostMessages,
  productionHostChanges,
  productionPublisher,
  productionRequestPostDeps,
  requestsChannelId,
  verifyRunner,
} from './hostServices.js';
import { buildHostMeetupAuthUrl, fetchMeetupSelf } from './meetupSignIn.js';

const logger = new Logger({ name: 'hostDashboard' });

// Express boots before Discord logs in; index.ts hands the client over on
// ready, as for the staff dashboard.
let discordClient: Client | undefined;

export function setHostClient(client: Client | undefined) {
  discordClient = client;
}

/** The shared cache behind the dashboard's 2 s deadline (sessions only). */
const hostCache = timedCacheFactory(ApplicationCache);

const auditActivity = async (entry: LogEntry) => {
  if (!discordClient) {
    return false;
  }
  return logActivity(discordClient, entry);
};

function notConfiguredRouter(): express.Router {
  const router = express.Router();
  router.use((_req, res) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    res
      .status(503)
      .set(baseSecurityHeaders(nonce))
      .type('html')
      .send(
        hostLayout({
          title: 'Not available',
          nonce,
          body: html`<div class="card">
            <h1>Not available</h1>
            <p>The host dashboard is not set up yet.</p>
          </div>`,
        }),
      );
  });
  return router;
}

/**
 * The website Wrapped page's production wiring, shared with /wrapped in
 * Discord (defaultWrappedDeps): its cache, slot and lease, the durable store
 * and the queue; the member's own token from the bot's store; the organizer
 * credential as the RSVP fallback. Exported so a test can hold it to that.
 */
export function wrappedPageDeps(): WrappedPageDeps {
  return {
    cache: ApplicationCache,
    memberToken: async (discordUserId) =>
      (await getUsableMeetupTokens(await ApplicationCache(), discordUserId))
        ?.accessToken,
    meetupClient: (accessToken) => new GqlMeetupClient(accessToken),
    organizerRsvps: (meetupId) =>
      withOrganizerMeetup(discordClient, (organizer) =>
        organizer.getMemberRsvpEvents(meetupId, Configuration.meetup.groupId, {
          rsvpStatus: ['YES', 'ATTENDED'],
          eventStatus: ['PAST'],
        }),
      ),
    findByMeetupId: async (meetupId) =>
      (await ApplicationMemberRepository()).findByMeetupId(meetupId),
    isPresent: (discordUserId) =>
      isServerMember(() => discordClient, discordUserId),
    displayName: (discordUserId) =>
      displayName(() => discordClient, discordUserId),
    displayNames: (discordUserIds) =>
      displayNames(() => discordClient, discordUserIds),
    liveDisplayNames: (discordUserIds) =>
      cachedDisplayNames(() => discordClient, discordUserIds),
    limiter: wrappedBuildLimiter,
    alert: alertVia(() => discordClient),
    groupId: Configuration.meetup.groupId,
    snapshot: async () =>
      snapshotWrapped(await PostgresSnapshotRepository.instance()),
    selfPastCount: storedTokenSelfCount,
    // Every past year lives only in wrapped_entries: without this store the
    // page builds each one live and spends the member's hourly slot on it.
    entries: () => PostgresWrappedEntryRepository.instance(),
    queue: () => PostgresWrappedBackfillRepository.instance(),
  };
}

/** Rejects when the snapshot cannot answer; never 0 instead. */
const attendedFromSnapshot = async (meetupId: string) =>
  attendedCount(await PostgresSnapshotRepository.instance(), meetupId);

/**
 * The flag and the reads of steps 1 to 3, for the path page and for the
 * gate that opens a first-timer's event request: one wiring, so the page
 * and the gate cannot disagree.
 */
export function firstRequestDeps(): FirstRequestDeps {
  return {
    features: productionFeatures(),
    attended: attendedFromSnapshot,
    quiz: () => PostgresHostingPathRepository.instance(),
    feedback: async (memberId) =>
      feedbackOf(
        await PostgresFeedbackRepository.instance(),
        memberId,
        new Date(),
      ),
  };
}

/** The hosting path's production wiring: the shared flags, the snapshot, the quiz table. */
export function pathPageDeps(cohost: CohostPageDeps): PathPageDeps {
  return {
    ...firstRequestDeps(),
    openEvents: () => openEventCount(cohost),
    cohosting: (memberId) => upcomingAsCohost(cohost, memberId),
    notes: async (memberId) => {
      const notes = await (
        await PostgresFeedbackRepository.instance()
      ).notesFor(memberId);
      if (notes.length === 0) {
        return [];
      }
      // A name that cannot be read leaves "your host", never hides the note.
      const names = await readOrUndefined('host names', async () =>
        (await PostgresLeaderboardRepository.instance()).hostNames(),
      );
      return pathNotes(notes, names);
    },
  };
}

/** A request's page, for a message or an alert. */
const requestUrl = (id: string) =>
  `${dashboardOrigin()}${requestLink(id).href}`;

/** Co-hosting's production wiring. `events` is Home's: one shared 5-minute cache. */
/**
 * The feedback question's deps. It is live wherever the flag is not Off:
 * someone asked answers even when the flag leaves them out. A note for the
 * co-host is only offered when the flag includes that co-host.
 */
export function feedbackPageDeps(): FeedbackPageDeps {
  const features = productionFeatures();
  return {
    store: () => PostgresFeedbackRepository.instance(),
    names: async () =>
      (await PostgresLeaderboardRepository.instance()).hostNames(),
    active: () =>
      features.enabled('hosting-path', {
        meetupMemberId: '',
        leadership: true,
      }),
    canRead: (aboutId) =>
      features.enabled('hosting-path', {
        meetupMemberId: aboutId,
        leadership: false,
      }),
    tellNote: (aboutId, event) =>
      tellCohosts(
        productionCohostMessages(() => discordClient),
        'note-left',
        event,
        `${dashboardOrigin()}${PATH_PAGE}`,
        [aboutId],
        '',
      ),
    now: () => new Date(),
  };
}

export function cohostPageDeps(events: HostEventsDeps): CohostPageDeps {
  return {
    store: () => PostgresCohostRepository.instance(),
    hosts: {
      ...productionHostChanges(() => discordClient),
      requestUrl,
    },
    tell: (news, event, requestId, toMemberIds, actorId) =>
      tellCohosts(
        productionCohostMessages(() => discordClient),
        news,
        event,
        requestUrl(requestId),
        toMemberIds,
        actorId,
      ),
    upcoming: () => events.fetchGroupEvents({ status: ['ACTIVE'] }),
    facts: (memberId, isHost) =>
      volunteerFacts(
        {
          attended: attendedFromSnapshot,
          quizPassed: async (id) =>
            (await PostgresHostingPathRepository.instance()).hasPassed(id),
          suspensions: () => PostgresSuspensionRepository.instance(),
          bans: () => PostgresBanRepository.instance(),
          now: events.now,
        },
        memberId,
        isHost,
      ),
    hostedCounts: async (memberIds) =>
      hostedCounts(await PostgresSnapshotRepository.instance(), memberIds),
    attended: attendedFromSnapshot,
    isLeadership: discordRoleCheck(
      () => discordClient,
      SERVER_ROLES.leadership,
    ),
    now: events.now,
  };
}

/**
 * Event fees, as production runs them. One RSVP reader for the process, so
 * its 60 seconds per event are shared by every page that asks.
 */
function feeRouteDeps(): FeeRouteDeps {
  return {
    fees: () => PostgresEventFeeRepository.instance(),
    rsvps: eventRsvpReader((meetupEventId) =>
      withOrganizerMeetup(discordClient, (meetup) =>
        readMeetupEventRsvps(meetup, meetupEventId),
      ),
    ),
    features: productionFeatures(),
    audit: auditActivity,
    // Where a pay link in an event description points: the public address.
    origin: PUBLIC_APP_ORIGIN,
  };
}

/**
 * Every page behind the sign-in, as production registers them. Exported so a
 * test can hold it to the order and to Home's hosting path card.
 */
export function hostPagesFromEnv(
  env: Record<string, string | undefined>,
): (router: express.Router) => void {
  const publish = productionPublisher(() => discordClient);
  const channelId = requestsChannelId(env);
  const postToDiscord =
    channelId === undefined
      ? undefined
      : postRequestToChannel(
          () => discordClient,
          channelId,
          productionRequestPostDeps(() => discordClient),
        );
  const events = {
    fetchGroupEvents: organizerGroupEvents(() => discordClient),
    now: () => new Date(),
  };
  return (router) => {
    const cohost = cohostPageDeps(events);
    const path = pathPageDeps(cohost);
    const fees = feeRouteDeps();
    const feedback = feedbackPageDeps();
    // First: it decides whether every page after it shows the nav item.
    registerPathPages(router, path);
    registerHostPages(router, {
      pathCard: (res) => pathCard(path, res),
      cohost: (res, hosting, query) => cohostHome(cohost, res, hosting, query),
      feedback: (res, query) => feedbackHome(feedback, res, query),
      events,
      requests: () => PostgresEventRequestRepository.instance(),
      announce: productionAnnouncer(() => discordClient, events),
      fees: (res, hosting) => feeHomeLine(fees, res, hosting),
    });
    registerFeeRoutes(router, fees);
    registerCreatePages(
      router,
      {
        now: () => new Date(),
        requests: () => PostgresEventRequestRepository.instance(),
        copySource: async (eventId) =>
          (await withOrganizerMeetup(discordClient, (meetup) =>
            meetup.getEventForCopy(eventId),
          )) ?? undefined,
        publish: (id, version, actor) =>
          publish(id, version, actor, ['pending']),
        alert: alertVia(() => discordClient),
        tip: getRandomTip,
        ...(postToDiscord === undefined ? {} : { postToDiscord }),
      },
      dashboardOrigin(),
    );
    registerCohostPages(router, cohost);
    registerFeedbackPages(router, feedback);
    // Snapshot only: no Meetup call on this page.
    registerLeaderboardPage(router, {
      store: () => PostgresLeaderboardRepository.instance(),
      snapshot: () => PostgresSnapshotRepository.instance(),
      now: () => new Date(),
      profiles: {
        hostedEvents: async (meetupId) =>
          (await PostgresSnapshotRepository.instance()).profileEvents(meetupId),
        isPromoted: async (meetupId) =>
          (await PostgresPromotedHostRepository.instance()).isPromoted(
            meetupId,
          ),
      },
    });
    registerWrappedPage(router, wrappedPageDeps());
  };
}

/**
 * Who may hold an attendee session, for now: only people on the beta
 * testers list, and only while the event-fees flag is at Beta. Not by
 * percentage and not at Everyone: until a pay address is checked for a
 * real fee and a live RSVP, the flag alone would hand a session to any
 * Meetup account that asks.
 *
 * THE CLAMP IS THIS FUNCTION. There is deliberately no switch to turn it
 * off: the pay page's PR (event fees PR B, plan Task B5) replaces the body
 * with the fee and visibility checks.
 *
 * The flag and the list are read fresh each time (a sign-in, or a session's
 * 10-minute re-check), so turning the flag off or taking a name off the
 * list ends that person's attendee session within ten minutes. Rejects when
 * the store cannot answer in time: the router then admits nobody new and
 * keeps sessions waiting. A later RSVP source of our own replaces this
 * function, not the router.
 */
export function attendeeAdmission(
  flags: () => Promise<Pick<PostgresFeatureFlagRepository, 'get' | 'isTester'>>,
  deadlineMs: number = FLAG_DEADLINE_MS,
): AttendeeAdmission {
  return async (meetupMemberId, payPath) => {
    if (!isPayPath(payPath)) {
      return false;
    }
    return withDeadline(deadlineMs, async () => {
      const store = await flags();
      const { stage } = await store.get('event-fees');
      if (stage !== 'beta') {
        return false;
      }
      return store.isTester(meetupMemberId);
    });
  };
}

/** Shares DASHBOARD_SESSION_SECRET with the staff dashboard (separate MAC domains). */
export function hostRouterFromEnv(
  env: Record<string, string | undefined> = process.env,
): express.Router {
  const reason = dashboardDisabledReason(env);
  const secret = env.DASHBOARD_SESSION_SECRET;
  if (reason || !secret) {
    logger.warn(`Host dashboard disabled: ${reason}`);
    return notConfiguredRouter();
  }
  const resolveDeps = hostResolveDeps(() => discordClient);
  return createHostRouter({
    cache: hostCache,
    resolve: (who) => resolveHost(resolveDeps, who),
    discord: {
      buildLoginUrl: (state, verifier) =>
        buildDashboardLoginUrl(state, verifier, hostRedirectUri()),
      exchangeCode: (code, verifier) =>
        exchangeDashboardCode(code, verifier, hostRedirectUri()),
      fetchIdentity: fetchDiscordIdentity,
    },
    meetup: {
      buildAuthUrl: buildHostMeetupAuthUrl,
      exchangeCode: exchangeMeetupCode,
      fetchSelf: fetchMeetupSelf,
    },
    sessionSecret: secret,
    origin: dashboardOrigin(),
    allowedOrigins: APP_ORIGINS,
    requireHttps: dashboardOrigin().startsWith('https://'),
    audit: auditActivity,
    attendees: attendeeAdmission(() =>
      PostgresFeatureFlagRepository.instance(),
    ),
    alert: alertVia(() => discordClient),
    // The same store Verify writes and resolveHost reads.
    members: () => ApplicationMemberRepository(),
    discordVerifyUrl: (state, verifier) =>
      buildDashboardLoginUrl(state, verifier, hostRedirectUri(), [
        'identify',
        'guilds.join',
      ]),
    joinServer: async (discordUserId, accessToken) => {
      const { joined, pending } = await ensureServerMember(
        () => discordClient,
        discordUserId,
        accessToken,
      );
      return { joined, pending };
    },
    runVerify: verifyRunner(() => discordClient),
    isServerMember: (discordUserId) =>
      isServerMember(() => discordClient, discordUserId),
    discordUsername: (discordUserId) =>
      discordUsername(() => discordClient, discordUserId),
    // The bot's member token store: the same keys, TTL and refresh.
    meetupTokens: {
      keep: async (owner, tokens) =>
        storeMeetupTokens(await ApplicationCache(), owner, tokens),
      usable: async (owner) =>
        getUsableMeetupTokens(await ApplicationCache(), owner),
      move: async (from, to) =>
        moveMeetupTokens(await ApplicationCache(), from, to),
      forget: async (owner) =>
        forgetMeetupTokens(await ApplicationCache(), owner),
    },
    requestHost: async (id) =>
      (await (await PostgresEventRequestRepository.instance()).get(id))
        ?.meetupMemberId,
    firstRequest: (session) => firstRequestAccess(firstRequestDeps(), session),
    pages: hostPagesFromEnv(env),
  });
}
