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
import { isSiteHost, resolveHost } from '../../lib/hosts/eligibility.js';
import { linkMeetupAccount } from '../../lib/hosts/linkMeetup.js';
import {
  HostEventsDeps,
  organizerGroupEvents,
} from '../../lib/hosts/hostEvents.js';
import { hostRequestUrl } from '../../lib/hosts/requestPost.js';
import { LogEntry, logActivity } from '../../lib/helpers/discordLogger.js';
import { withOrganizerMeetup } from '../../lib/reports/organizerMeetup.js';
import type { CheckinEntryDeps } from '../../lib/checkin/entry.js';
import { readCheckinEvent } from '../../lib/checkin/meetupEvent.js';
import {
  forgiveNoShow,
  liveNoShowSide,
  hostForgivenessOutlived,
  openNoShowSiteFacts,
} from '../../lib/noShows/facts.js';
import { PostgresCheckinRepository } from '../../lib/repositories/postgresCheckinRepository.js';
import { PostgresCheckinReminderRepository } from '../../lib/repositories/postgresCheckinReminderRepository.js';
import { PostgresHostOutcomeRepository } from '../../lib/repositories/postgresHostOutcomeRepository.js';
import { PostgresIdentityRepository } from '../../lib/repositories/postgresIdentityRepository.js';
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
import { linkMeetupDeps } from '../linkMeetupDeps.js';
import { discordRoleCheck } from '../roleGate.js';
import { timedCacheFactory } from '../timedCache.js';
import { hostLayout } from './hostLayout.js';
import { registerHostPages } from './hostPages.js';
import { AttendeeAdmission, createHostRouter } from './hostRouter.js';
import { CREATE_PATHS, registerCreatePages } from './createPage.js';
import {
  COHOST_PAGE,
  PATH_PAGE,
  FirstRequestDeps,
  PathPageDeps,
  firstRequestAccess,
  pathCard,
  pathNotes,
  registerPathPages,
} from './pathPage.js';
import {
  DecidingFeatureService,
  FLAG_DEADLINE_MS,
  productionFeatures,
} from '../../lib/features/service.js';
import { withDeadline } from '../../util/deadline.js';
import { isPayPath } from './returnTo.js';
import { paidBefore } from '../../lib/fees/payView.js';
import {
  EventNotFoundError,
  EventRsvps,
  eventRsvpReader,
} from '../../lib/fees/rsvpRead.js';
import { readMeetupEventRsvps } from '../../lib/hosts/meetupFeeRsvps.js';
import { PostgresEventFeeRepository } from '../../lib/repositories/postgresEventFeeRepository.js';
import { CheckinRouteDeps, registerCheckinRoutes } from './checkinRoutes.js';
import {
  CheckinReminderDeps,
  askCheckin,
  registerCheckinReminders,
} from './checkinReminders.js';
import {
  FeeRouteDeps,
  feesOnHome,
  paidListLinks,
  registerFeeRoutes,
} from './feeRoutes.js';
import {
  PaymentDetailsDeps,
  askPaymentDetails,
  registerPaymentDetails,
} from './paymentDetails.js';
import {
  PayRouteDeps,
  registerPayActions,
  registerPayPage,
} from './payRoutes.js';
import type { OutcomeTickDeps } from '../../lib/hostingPath/outcomeTick.js';
import { attendedCount, feedbackOf } from '../../lib/hostingPath/progress.js';
import { readOrUndefined } from '../../lib/hostingPath/readOrUndefined.js';
import { PostgresHostingPathRepository } from '../../lib/repositories/postgresHostingPathRepository.js';
import {
  hostedCounts,
  suspendedNow,
  volunteerFacts,
} from '../../lib/hostingPath/cohostFacts.js';
import { tellCohosts } from '../../lib/hostingPath/cohostMessages.js';
import type { DoubtTickDeps } from '../../lib/checkin/doubtTick.js';
import type { FinishTickDeps } from '../../lib/hostingPath/finishTick.js';
import type { ReminderTickDeps } from '../../lib/hostingPath/reminderTick.js';
import { mayCohost } from './cohostActions.js';
import { announceNews, hostsToTell } from './cohostTell.js';
import type { ReadLimit } from '../../lib/repositories/dashboardPool.js';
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
  feedbackOnHome,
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
  const resolveDeps = hostResolveDeps(() => discordClient);
  return {
    isSiteHost: (memberId) => isSiteHost(resolveDeps, memberId),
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

/** For this process: after a restart the reads start at the oldest again. */
const outcomeLastRead = { requestId: '0' };

/**
 * The outcome tick's production deps. Any stage but Off for the tick; each
 * person is then asked about on their own, and as a leader too, so the
 * leaders' own trial tells them as well.
 */
export function productionOutcomeTickDeps(): OutcomeTickDeps {
  const cohost = cohostPageDeps({
    fetchGroupEvents: organizerGroupEvents(() => discordClient),
    now: () => new Date(),
  });
  const { discordIdFor, send } = productionCohostMessages(() => discordClient);
  const { isBanned } = hostResolveDeps(() => discordClient);
  const inFlag = (meetupMemberId: string, leadership: boolean) =>
    productionFeatures().enabled('hosting-path', {
      meetupMemberId,
      leadership,
    });
  return {
    now: cohost.now,
    cache: () => ApplicationCache(),
    active: () => inFlag('', true),
    outcomes: () => PostgresHostOutcomeRepository.instance(),
    cohosts: () => PostgresCohostRepository.instance(),
    upcoming: cohost.upcoming,
    read: cohost.hosts.read,
    discordIdFor,
    included: async (memberId, discordId) =>
      (await inFlag(memberId, false)) ||
      ((await cohost.isLeadership(discordId)) &&
        (await inFlag(memberId, true))),
    standing: async (memberId, discordId) => {
      const [banned, suspended] = await Promise.all([
        isBanned({ meetupIds: [memberId], discordIds: [discordId] }),
        suspendedNow(
          {
            suspensions: () => PostgresSuspensionRepository.instance(),
            now: cohost.now,
          },
          memberId,
        ),
      ]);
      return { banned, suspended };
    },
    send,
    links: {
      newEvent: `${dashboardOrigin()}${CREATE_PATHS.create}`,
      openEvents: `${dashboardOrigin()}${COHOST_PAGE}`,
      ownEvent: (id) => hostRequestUrl(dashboardOrigin(), id),
      ownCohost: requestUrl,
    },
    lastRead: outcomeLastRead,
  };
}

/**
 * One reader of check-in lists for the process, kept 60 seconds per event
 * as the fee reads are, with the same organizer credential. Read only.
 */
const checkinEvents = eventRsvpReader((meetupEventId) =>
  withOrganizerMeetup(discordClient, (meetup) =>
    readCheckinEvent(meetup, meetupEventId),
  ),
);

/**
 * Host check-in, as production runs it. The stores are opened on first
 * use, so with the flag Off nothing here touches the database.
 */
export function checkinRouteDeps(): CheckinRouteDeps {
  return {
    features: productionFeatures(),
    event: checkinEvents,
    store: () => PostgresCheckinRepository.instance(),
    photos: async () => {
      const identity = await PostgresIdentityRepository.instance();
      return {
        facts: (memberIds) => identity.meetupPhotoFacts(memberIds),
        thumb: (memberId) => identity.meetupPhotoThumb(memberId),
      };
    },
    isLeadership: discordRoleCheck(
      () => discordClient,
      SERVER_ROLES.leadership,
    ),
    alert: alertVia(() => discordClient),
    noShows: {
      live: (eventIds) => liveNoShowSide(eventIds),
      forgive: (input) => forgiveNoShow(input),
      outlived: (input) => hostForgivenessOutlived(input),
    },
  };
}

/** Sends what leadership has not been told yet, on the routes' own deps. */
export function productionDoubtTickDeps(): DoubtTickDeps {
  const { event, alert } = checkinRouteDeps();
  return {
    now: () => new Date(),
    // Asked as leadership: every stage but Off includes them.
    active: () =>
      productionFeatures().enabled('check-in', {
        meetupMemberId: '',
        leadership: true,
      }),
    store: () => PostgresCheckinRepository.instance(),
    event,
    alert,
  };
}

/**
 * The ways in to check-in on Home and My hosting: the check-in page's own
 * switch, event reader and store, and Home's kept list of the group's events.
 */
export function checkinEntryDeps(events: HostEventsDeps): CheckinEntryDeps {
  const { features, event, store } = checkinRouteDeps();
  return {
    features,
    event,
    store,
    groupEvents: events.fetchGroupEvents,
    countedSince: async () => (await openNoShowSiteFacts())?.since,
    now: events.now,
  };
}

/** The Check-in reminders page: the check-in switch, the saved choice, the live link. */
function checkinReminderDeps(): CheckinReminderDeps {
  return {
    features: productionFeatures(),
    store: () => PostgresCheckinReminderRepository.instance(),
    linkedDiscordId: async (meetupMemberId) =>
      (
        await (
          await ApplicationMemberRepository()
        ).findByMeetupId(meetupMemberId)
      )?.discordUserId,
  };
}

/** Asked as leadership: every stage but Off includes them. */
const hostingPathNotOff = () =>
  productionFeatures().enabled('hosting-path', {
    meetupMemberId: '',
    leadership: true,
  });

/**
 * The reminder tick's production deps. Any stage but Off: the hosts were
 * asked whatever the flag says about them, and can open the request. The
 * link is to the request, never Home, which shows them nothing outside the
 * flag.
 */
export function productionReminderTickDeps(): ReminderTickDeps {
  const cohost = cohostPageDeps({
    fetchGroupEvents: organizerGroupEvents(() => discordClient),
    now: () => new Date(),
  });
  return {
    now: cohost.now,
    cache: () => ApplicationCache(),
    active: hostingPathNotOff,
    store: () => PostgresCohostRepository.instance(),
    upcoming: cohost.upcoming,
    hostsToTell: (event) => hostsToTell(cohost, event),
    canAccept: (eventId) => cohost.hosts.writesAllowed(eventId),
    tell: (event, requestId, to) =>
      cohost.tell('request-reminder', event, requestId, to, ''),
  };
}

/**
 * The finish tick's production deps. The volunteer reads what an accepted one
 * always does; the event's other hosts hear that nothing is left to do.
 */
export function productionFinishTickDeps(): FinishTickDeps {
  const cohost = cohostPageDeps({
    fetchGroupEvents: organizerGroupEvents(() => discordClient),
    now: () => new Date(),
  });
  return {
    now: cohost.now,
    cache: () => ApplicationCache(),
    active: hostingPathNotOff,
    store: () => PostgresCohostRepository.instance(),
    upcoming: cohost.upcoming,
    read: cohost.hosts.read,
    mayCohost: (memberId) => mayCohost(cohost, memberId),
    announce: (request, event) => {
      announceNews(cohost, 'accepted', request, event, '');
      announceNews(cohost, 'finished', request, event, request.meetupMemberId);
    },
  };
}

/**
 * Event fees, as production runs them. One RSVP reader for the process
 * (feeRsvps), so its 60 seconds per event are shared by the set-fee pages,
 * the pay page and attendee admission.
 */
const feeRsvps = eventRsvpReader((meetupEventId) =>
  withOrganizerMeetup(discordClient, (meetup) =>
    readMeetupEventRsvps(meetup, meetupEventId),
  ),
);

/** The longest a pay page waits for feeHostCannotSettle. */
const SETTLE_DEADLINE_MS = 4_500;
/** The database ends each of its statements after this long. */
const SETTLE_READ: ReadLimit = { timeoutMs: 2_000 };
const settleChecks = new Map<string, Promise<boolean>>();

/**
 * Whether the host of a fee cannot settle it now. Views of the same host that
 * arrive while one look-up runs share its answer; no answer is kept after
 * that. Makes no table and waits for none. Rejects when it cannot tell.
 */
export function feeHostCannotSettle(hostMemberId: string): Promise<boolean> {
  const running = settleChecks.get(hostMemberId);
  if (running !== undefined) {
    return running;
  }
  const check = withDeadline(SETTLE_DEADLINE_MS, async () =>
    PostgresBanRepository.withoutSchema().isBanned(
      { meetupIds: [hostMemberId], discordIds: [] },
      SETTLE_READ,
    ),
  ).finally(() => settleChecks.delete(hostMemberId));
  settleChecks.set(hostMemberId, check);
  return check;
}

/**
 * The pay page and its two buttons, on the same store and RSVP reader.
 * ONE object for the process: the page-view limit is kept per deps object
 * (payRoutes limiterOf), and the pay page is reachable by two doors, the
 * public address and /host/recheck, which must share one count.
 */
let sharedPayRouteDeps: PayRouteDeps | undefined;
function payRouteDeps(): PayRouteDeps {
  sharedPayRouteDeps ??= {
    fees: () => PostgresEventFeeRepository.instance(),
    rsvps: feeRsvps,
    features: productionFeatures(),
    hostCannotSettle: feeHostCannotSettle,
  };
  return sharedPayRouteDeps;
}

/**
 * The pages production mounts outside the sign-in gate. Exported so a test
 * can hold them, with hostPagesFromEnv, to one page-view limit.
 */
export function hostPublicPagesFromEnv(): NonNullable<
  Parameters<typeof createHostRouter>[0]['publicPages']
> {
  return (router, tools) => registerPayPage(router, tools, payRouteDeps());
}

function feeRouteDeps(): FeeRouteDeps {
  return {
    fees: () => PostgresEventFeeRepository.instance(),
    rsvps: feeRsvps,
    names: async (meetupMemberIds) => {
      const identity = await PostgresIdentityRepository.instance();
      const stored = await identity.listMeetupMembers(meetupMemberIds);
      return new Map(
        [...stored].flatMap(([id, { name }]): Array<[string, string]> => {
          return name ? [[id, name]] : [];
        }),
      );
    },
    features: productionFeatures(),
    audit: auditActivity,
    // Where a pay link in an event description points: the public address.
    origin: PUBLIC_APP_ORIGIN,
  };
}

const paymentDetailsDeps = (): PaymentDetailsDeps => ({
  fees: () => PostgresEventFeeRepository.instance(),
  features: productionFeatures(),
});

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
    const details = paymentDetailsDeps();
    const feedback = feedbackPageDeps();
    const reminders = checkinReminderDeps();
    // First, all three: they decide whether every page after them shows the menu
    // items, and registerPathPages adds pages of its own.
    askCheckin(router, reminders);
    askPaymentDetails(router, {
      fees: async () => PostgresEventFeeRepository.withoutSchema(),
      features: details.features,
    });
    registerPathPages(router, path);
    registerCheckinReminders(router, reminders);
    registerHostPages(router, {
      pathCard: (res) => pathCard(path, res),
      cohost: (res, hosting, query) => cohostHome(cohost, res, hosting, query),
      feedback: (res, query) => feedbackOnHome(feedback, res, query),
      events,
      requests: () => PostgresEventRequestRepository.instance(),
      announce: productionAnnouncer(() => discordClient, events),
      fees: (res, hosting, limitMs) => feesOnHome(fees, res, hosting, limitMs),
      paidLists: (res) => paidListLinks(fees, res),
      checkin: checkinEntryDeps(events),
    });
    registerFeeRoutes(router, fees);
    registerPaymentDetails(router, details);
    registerPayActions(router, payRouteDeps());
    registerCheckinRoutes(router, checkinRouteDeps());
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

/** The longest an admission waits for Meetup's RSVP list. */
export const ADMISSION_RSVP_DEADLINE_MS = 8_000;

export interface AttendeeAdmissionDeps {
  fees: () => Promise<
    Pick<PostgresEventFeeRepository, 'feeBySlug' | 'paymentOf'>
  >;
  /** Live RSVPs. Rejects when it cannot tell. */
  rsvps: (meetupEventId: string) => Promise<EventRsvps>;
  /** `decide`, not `enabled`: an unreadable flag must reject, not say no. */
  features: Pick<DecidingFeatureService, 'decide'>;
  /** For the fee store and the flag; default FLAG_DEADLINE_MS. */
  deadlineMs?: number;
  rsvpDeadlineMs?: number;
}

/**
 * Who may hold an attendee session: a Meetup member the host dashboard
 * refuses, who signed in from a pay address, when ALL of these hold:
 *
 * 1. the address is a pay address with an active fee behind it;
 * 2. event fees are on for this person or for the host whose fee it is;
 * 3. Meetup, read now, lists them as going to that event, on its waitlist
 *    (they get the "don't pay yet" page), or as one of its hosts; or they
 *    have a payment row of their own for this fee, and either the event is
 *    cancelled or the row says they paid or said so (paidBefore). They see
 *    their own code and payment, never where to pay.
 *
 * Asked at sign-in, and again when the session opens a page behind the gate
 * and its last check is over ten minutes old: a "no" then ends it. The pay
 * page is outside the gate and does not ask this. It decides on every view
 * what to show (payView), from an RSVP answer at most RSVP_TTL_MS old, so
 * the session itself never shows anyone a handle.
 *
 * Rejects when the fee store, the flag or Meetup cannot answer in time: an
 * outage is never a "no". The router then admits nobody new and keeps
 * sessions waiting. An RSVP source of our own would replace `rsvps`, not
 * this function or the router.
 */
export function attendeeAdmission(
  deps: AttendeeAdmissionDeps,
): AttendeeAdmission {
  const deadlineMs = deps.deadlineMs ?? FLAG_DEADLINE_MS;
  const rsvpDeadlineMs = deps.rsvpDeadlineMs ?? ADMISSION_RSVP_DEADLINE_MS;
  const on = (meetupMemberId: string) =>
    deps.features.decide('event-fees', { meetupMemberId, leadership: false });
  return async (meetupMemberId, payPath) => {
    if (!isPayPath(payPath)) {
      return false;
    }
    const slug = payPath.slice(payPath.lastIndexOf('/') + 1);
    const fee = await withDeadline(deadlineMs, async () =>
      (await deps.fees()).feeBySlug(slug),
    );
    if (!fee || fee.state !== 'active') {
      return false;
    }
    if (!(await on(meetupMemberId)) && !(await on(fee.hostMemberId))) {
      return false;
    }
    let rsvps: EventRsvps;
    try {
      rsvps = await withDeadline(rsvpDeadlineMs, () =>
        deps.rsvps(fee.meetupEventId),
      );
    } catch (error: unknown) {
      // The event is gone from Meetup, cancelled or not this group's: an
      // answer ("no"), where anything else is an outage.
      if (error instanceof EventNotFoundError) {
        return false;
      }
      throw error;
    }
    if (
      !rsvps.cancelled &&
      (rsvps.standingOf(meetupMemberId).status !== 'none' ||
        rsvps.hostIds.includes(meetupMemberId))
    ) {
      return true;
    }
    const payment = await withDeadline(deadlineMs, async () =>
      (await deps.fees()).paymentOf(fee.id, meetupMemberId),
    );
    // Cancelled on Meetup: nobody is going any more, so having opened the
    // pay page while they were (any row) is enough. Otherwise they left,
    // and only someone who paid or said so has anything to see.
    return rsvps.cancelled ? payment !== undefined : paidBefore(payment);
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
  const linkDeps = linkMeetupDeps(() => discordClient);
  return createHostRouter({
    cache: hostCache,
    resolve: (who) => resolveHost(resolveDeps, who),
    isBanned: resolveDeps.isBanned,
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
    linkMeetup: (input) =>
      linkMeetupAccount(linkDeps, { ...input, site: 'host' }),
    sessionSecret: secret,
    origin: dashboardOrigin(),
    allowedOrigins: APP_ORIGINS,
    requireHttps: dashboardOrigin().startsWith('https://'),
    audit: auditActivity,
    attendees: attendeeAdmission({
      fees: () => PostgresEventFeeRepository.instance(),
      rsvps: feeRsvps,
      features: productionFeatures(),
    }),
    publicPages: hostPublicPagesFromEnv(),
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
    // The same question the check-in routes ask, for the router's gates.
    checkin: (session) =>
      productionFeatures().decide('check-in', {
        meetupMemberId: session.userId,
        leadership: session.staffRoles?.includes('leadership') === true,
      }),
    isLeadership: discordRoleCheck(
      () => discordClient,
      SERVER_ROLES.leadership,
    ),
    // The same for event fees, for the limit on paid list presses.
    feePresses: (session) =>
      productionFeatures().decide('event-fees', {
        meetupMemberId: session.userId,
        leadership: session.staffRoles?.includes('leadership') === true,
      }),
    pages: hostPagesFromEnv(env),
  });
}
