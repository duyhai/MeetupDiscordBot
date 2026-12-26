import crypto from 'crypto';
import { Client } from 'discord.js';
import express from 'express';
import { Logger } from 'tslog';

import {
  APP_ORIGINS,
  BASE_DISCORD_BOT_URL,
  SERVER_ROLES,
} from '../constants.js';
import { buildMeetupAuthUrl } from '../lib/client/oauth/providers.js';
import {
  claimOAuthState,
  createStaffLinkState,
  resolveOAuthState,
} from '../lib/client/oauth/state.js';
import { linkMeetupAccount } from '../lib/hosts/linkMeetup.js';
import {
  LogEntry,
  logActivity,
  logModeration,
} from '../lib/helpers/discordLogger.js';
import {
  MarkAnswerDeps,
  decideMark,
  forgiveMark,
} from '../lib/noShows/decide.js';
import {
  decideNoShow,
  forgiveNoShow,
  liveNoShowSide,
  noShowMarksOn,
  waitingNoShowMarks,
} from '../lib/noShows/facts.js';
import {
  BuildJobDeps,
  defaultBuildJobDeps,
  requestRebuild,
} from '../lib/reports/buildJob.js';
import { PostgresReportSnapshotRepository } from '../lib/repositories/postgresReportSnapshotRepository.js';
import { PostgresPhotoBackfillRepository } from '../lib/repositories/postgresPhotoBackfillRepository.js';
import { membersInGroupFrom } from '../lib/photoBackfill/inGroup.js';
import { PostgresIdentityRepository } from '../lib/repositories/postgresIdentityRepository.js';
import { PostgresMemberRepository } from '../lib/repositories/postgresMemberRepository.js';
import { PostgresNoShowWorkspaceRepository } from '../lib/repositories/postgresNoShowWorkspaceRepository.js';
import { PostgresBanRepository } from '../lib/repositories/postgresBanRepository.js';
import {
  BanServiceDeps,
  importBans,
  liftBan,
  recordBan,
  uploadBanPhoto,
} from '../lib/bans/service.js';
import {
  BanIdentityDeps,
  addBanIdentity,
  removeBanIdentity,
} from '../lib/bans/identities.js';
import {
  BAN_EVENTS_READ,
  BanAccounts,
  BanEventsDeps,
  BanEventsTime,
  readBanEvents,
  rememberFailure,
} from '../lib/bans/events.js';
import { PostgresEventFeeRepository } from '../lib/repositories/postgresEventFeeRepository.js';
import { PostgresSuspensionRepository } from '../lib/repositories/postgresSuspensionRepository.js';
import {
  AddSuspensionDeps,
  recordSuspensionFromForm,
  reviewSuspension,
} from '../lib/suspensions/add.js';
import { addSuspensionComment } from '../lib/suspensions/comment.js';
import { editSuspensionDate } from '../lib/suspensions/dateEdit.js';
import { PostgresPromotedHostRepository } from '../lib/repositories/postgresPromotedHostRepository.js';
import { PostgresFeatureFlagRepository } from '../lib/repositories/postgresFeatureFlagRepository.js';
import { productionFeatures } from '../lib/features/service.js';
import { newHostReader } from '../lib/hostingPath/newHost.js';
import { PostgresEventAuditRepository } from '../lib/repositories/postgresEventAuditRepository.js';
import {
  defaultEventAuditDeps,
  requestEventAudit,
} from '../lib/eventAudit/job.js';
import { hostedEvents, organizerGroupEvents } from '../lib/hosts/hostEvents.js';
import {
  promotionCandidates,
  singleFlight,
} from '../lib/hosts/promotionCandidates.js';
import { withOrganizerMeetup } from '../lib/reports/organizerMeetup.js';
import { PostgresEventRequestRepository } from '../lib/repositories/postgresEventRequestRepository.js';
import {
  performWorkspaceAction,
  syncWorkspace,
} from '../lib/workspace/service.js';
import {
  createUpcomingLoader,
  organizerFetchMany,
} from '../lib/workspace/upcoming.js';
import { ApplicationCache } from '../util/cache.js';
import { resolveDisplayNames } from '../lib/wrapped/displayNames.js';
import { cachedDisplayNames, displayNames } from './host/serverJoin.js';
import { STAFF_NAMES_BUDGET_MS } from './staffNames.js';
import { createReadOnlyLeaderboardLoader } from '../lib/leaderboard/leaderboard.js';
import { PostgresLeaderboardRepository } from '../lib/repositories/postgresLeaderboardRepository.js';
import { PostgresRetentionRepository } from '../lib/repositories/postgresRetentionRepository.js';
import { PostgresCohostOverviewRepository } from '../lib/repositories/postgresCohostOverviewRepository.js';
import { PostgresFeedbackRepository } from '../lib/repositories/postgresFeedbackRepository.js';
import { PostgresNewMemberRepository } from '../lib/repositories/postgresNewMemberRepository.js';
import { PostgresSnapshotRepository } from '../lib/repositories/postgresSnapshotRepository.js';
import { createRetentionLoader } from '../lib/retention/retention.js';
import {
  LastSnapshotTick,
  RSVP_SETTLE_DAYS,
  SNAPSHOT_LAST_TICK_KEY,
  SNAPSHOT_RUN_NOW_KEY,
  SNAPSHOT_RUN_NOW_TTL_SEC,
  snapshotTuning,
} from '../lib/snapshot/ingest.js';
import { PostgresWrappedBackfillRepository } from '../lib/repositories/postgresWrappedBackfillRepository.js';
import {
  BackfillLastError,
  LAST_ERROR_KEY,
  RUN_NOW_KEY,
  RUN_NOW_TTL_SEC,
  requestWrappedRebuild,
} from '../lib/wrapped/backfill.js';
import { recordedNextTick } from '../lib/wrapped/queue.js';
import { PostgresWrappedEntryRepository } from '../lib/repositories/postgresWrappedEntryRepository.js';
import {
  baseSecurityHeaders,
  createDashboardRouter,
} from './dashboardRouter.js';
import {
  buildDashboardLoginUrl,
  exchangeDashboardCode,
  fetchDiscordIdentity,
} from './discordOAuth.js';
import { html } from './html.js';
import { mirrorDecision } from '../lib/hosts/requestPost.js';
import {
  alertVia,
  hostResolveDeps,
  productionPublishDeps,
  productionPublisher,
  revokeHostSessions,
} from './host/hostServices.js';
import { linkMeetupDeps } from './linkMeetupDeps.js';
import { organizerLoginDeps } from './organizerLoginDeps.js';
import { staffBanCheck } from './staffBan.js';
import { cachedHostedCounts } from './hostedCounts.js';
import { staffAccountCheck } from './banStaffAccount.js';
import { layout } from './pages.js';
import {
  dashboardRoleChecks,
  discordRoleCheck,
  discordRoleIds,
} from './roleGate.js';
import {
  BanActions,
  DashboardPageDeps,
  registerAllProtectedRoutes,
} from './routes/dashboardPages.js';
import { createMenuCounts } from './menuCounts.js';
import { renderHomeReports, renderSettingsCards } from './routes/home.js';
import { SessionStore } from './session.js';
import {
  DASHBOARD_CACHE_TIMEOUT_MS,
  releaseLateBuildLease,
  timedCacheFactory,
} from './timedCache.js';

export const MIN_SESSION_SECRET_LENGTH = 32;

const logger = new Logger({ name: 'dashboard' });

/** Why the dashboard is disabled, or undefined when it is configured. Never includes the secret. */
export function dashboardDisabledReason(
  env: Record<string, string | undefined>,
): string | undefined {
  const secret = env.DASHBOARD_SESSION_SECRET;
  if (!secret) {
    return 'DASHBOARD_SESSION_SECRET is not set';
  }
  if (secret.length < MIN_SESSION_SECRET_LENGTH) {
    return `DASHBOARD_SESSION_SECRET is shorter than ${MIN_SESSION_SECRET_LENGTH} characters`;
  }
  return undefined;
}

// Express boots before Discord logs in; index.ts hands the client over on
// ready, exactly as it does for the OAuth alert client.
let discordClient: Client | undefined;

export function setDashboardClient(client: Client | undefined) {
  discordClient = client;
}

/**
 * The main Origin a dashboard POST may carry (APP_ORIGINS adds the others).
 * URL#origin never has a trailing slash or path, matching what browsers send; a trailing slash here would make
 * every POST fail closed.
 */
export function dashboardOrigin(baseUrl: string = BASE_DISCORD_BOT_URL) {
  return new URL(baseUrl).origin;
}

function notConfiguredRouter(): express.Router {
  const router = express.Router();
  router.use((_req, res) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    res
      .status(503)
      .set(baseSecurityHeaders(nonce))
      .type('html')
      .send(
        layout({
          title: 'Not available',
          nonce,
          body: html`<div class="card">
            <h1>Not available</h1>
            <p>The staff dashboard is not set up yet.</p>
          </div>`,
        }),
      );
  });
  return router;
}

/**
 * The dashboard's cache: the shared client behind a 2 s deadline, so a Redis
 * outage answers 503 instead of hanging. Only the dashboard uses this; the
 * build job, the identity sweep and the token store keep the untimed
 * ApplicationCache.
 */
const dashboardCache = timedCacheFactory(ApplicationCache);

/**
 * Manual rebuilds (the refresh route) get the same deadline, so the route
 * cannot hang. A build lease granted after its request timed out is released
 * at once through the untimed cache.
 */
export const dashboardRebuildCache = timedCacheFactory(
  ApplicationCache,
  DASHBOARD_CACHE_TIMEOUT_MS,
  releaseLateBuildLease(ApplicationCache),
);

/**
 * Build job deps for a staff member's refresh: the job's own, with the timed
 * rebuild cache for the request phase (refusal checks, cooldown and lease
 * acquire, with the late-lease release) and the untimed shared cache for the
 * detached build and its lease release, which wait for Redis as long as it
 * takes.
 */
export async function manualRebuildDeps(client: Client): Promise<BuildJobDeps> {
  return {
    ...(await defaultBuildJobDeps(client)),
    cache: dashboardRebuildCache,
    backgroundCache: ApplicationCache,
  };
}

/**
 * Live upcoming RSVPs for the workspace cards. Created once, so its
 * single-flight map is shared by every request; cached (derived fields only,
 * 6 h) in the dashboard's timed cache.
 */
const upcomingLoader = createUpcomingLoader({
  now: () => new Date(),
  cache: dashboardCache,
  fetchMany: organizerFetchMany(() => discordClient),
});

const auditActivity = async (entry: LogEntry) => {
  if (!discordClient) {
    return false;
  }
  return logActivity(discordClient, entry);
};

/** The moderation log for workspace actions and refusals: embed only, no pings. */
const workspaceModerationLog = async (entry: LogEntry) => {
  if (!discordClient) {
    return false;
  }
  return logModeration(discordClient, entry);
};

/**
 * One per process: the group's upcoming events are kept 5 minutes, and that
 * Meetup did not answer for 30 seconds.
 */
const banGroupEvents = organizerGroupEvents(() => discordClient);
const banUpcoming = rememberFailure(() =>
  banGroupEvents({ status: ['ACTIVE'] }),
);

/** What a ban looks at before it is saved; everything here only reads. */
const banEventsDeps = (): BanEventsDeps => ({
  now: () => new Date(),
  live: (limitMs) => banUpcoming.read(limitMs),
  copy: async (memberIds, since) =>
    (await PostgresSnapshotRepository.instance()).upcomingOf(
      memberIds,
      since,
      BAN_EVENTS_READ,
    ),
  linkedMeetupId: async (discordUserId) =>
    (
      await (
        await PostgresMemberRepository.instance()
      ).findByDiscordId(discordUserId, BAN_EVENTS_READ)
    )?.meetupId ?? undefined,
  // Every stage but Off includes leadership, the only people who see this.
  feesOn: () =>
    productionFeatures().decide('event-fees', {
      meetupMemberId: '',
      leadership: true,
    }),
  fees: () => PostgresEventFeeRepository.instance(),
  names: async (memberIds) =>
    new Map(
      [
        ...(await (
          await PostgresIdentityRepository.instance()
        ).listMeetupMembers(memberIds, BAN_EVENTS_READ)),
      ].map(([id, { name }]) => [id, name ?? '']),
    ),
});

/**
 * The ban service bound to its production deps. moderationLog is
 * logModeration: an embed only, allowedMentions { parse: [] }, no content.
 */
function banActions(
  isLeadership: (id: string) => Promise<boolean>,
): BanActions {
  const eventsOf = (accounts: BanAccounts, time?: BanEventsTime) =>
    readBanEvents(banEventsDeps(), accounts, time);
  const deps: BanServiceDeps = {
    eventsOf,
    now: () => new Date(),
    repository: () => PostgresBanRepository.instance(),
    moderationLog: workspaceModerationLog,
    isLeadership,
    // A blank Name on Add ban: the member's name from the group roster
    // (current members only; someone already removed stays blank). Not asked
    // while Meetup is known not to answer: the ban is saved without it.
    meetupMemberName: async (memberId) => {
      return banUpcoming.failed() ? undefined : meetupMemberName(memberId);
    },
  };
  const identityDeps: BanIdentityDeps = {
    eventsOf,
    now: () => new Date(),
    repository: () => PostgresBanRepository.instance(),
    moderationLog: workspaceModerationLog,
    isLeadership,
    isStaffAccount: staffAccountCheck({
      roleIds: discordRoleIds(() => discordClient),
      linkedDiscordId: async (meetupId) =>
        (
          await (
            await PostgresMemberRepository.instance()
          ).findByMeetupId(meetupId)
        )?.discordUserId,
      linkedMeetupId: async (discordUserId) =>
        (
          await (
            await PostgresMemberRepository.instance()
          ).findByDiscordId(discordUserId)
        )?.meetupId ?? undefined,
      meetupStatus: async (meetupId) =>
        (
          await withOrganizerMeetup(discordClient, (meetup) =>
            meetup.getGroupMembershipsByIds([meetupId]),
          )
        ).get(meetupId)?.status,
    }),
  };
  return {
    eventsOf,
    record: (input) => recordBan(deps, input),
    import: (input) => importBans(deps, input),
    lift: (input) => liftBan(deps, input),
    uploadPhoto: (input) => uploadBanPhoto(deps, input),
    addIdentity: (input) => addBanIdentity(identityDeps, input),
    removeIdentity: (input) => removeBanIdentity(identityDeps, input),
  };
}

/**
 * The current group member's Meetup name (undefined when Meetup does not
 * list them), on the organizer credential as Add ban's name fill. Rejects
 * when Meetup cannot answer, and Add suspension then records nothing.
 */
const meetupMemberName = async (memberId: string) =>
  (
    await withOrganizerMeetup(discordClient, (meetup) =>
      meetup.getGroupMembersByIds([memberId]),
    )
  ).find((m) => String(m.id) === memberId)?.name;

/** Add suspension's production deps: the CSV command's repository and the moderation log. */
const addSuspensionDeps: AddSuspensionDeps = {
  now: () => new Date(),
  repository: () => PostgresSuspensionRepository.instance(),
  bans: () => PostgresBanRepository.instance(),
  moderationLog: workspaceModerationLog,
  meetupMemberName,
};

/**
 * The queue cards' hosted counts: the Discord post's organizer read
 * (hostResolveDeps.pastHostedCount), cached per host for the process.
 */
const queueHostedCounts = cachedHostedCounts((meetupId) =>
  hostResolveDeps(() => discordClient).pastHostedCount(meetupId),
);

/** The candidates are kept 30 minutes: a cold read is a year of events plus a count per host. */
const CANDIDATES_TTL_MS = 30 * 60 * 1000;
/** A hung Meetup read gives up after this, so the next load starts afresh. */
const CANDIDATES_READ_TIMEOUT_MS = 2 * 60 * 1000;

/** The promotion pages' organizer reads, shared by every request. */
function promotionReads(getClient: () => Client | undefined) {
  const fetchGroupEvents = organizerGroupEvents(getClient);
  const now = () => new Date();
  const isOrganizerRole = discordRoleCheck(getClient, SERVER_ROLES.organizer);
  const candidates = singleFlight(
    () =>
      promotionCandidates(
        {
          fetchGroupEvents,
          now,
          pastHostedEvents: (meetupId) =>
            hostedEvents({ fetchGroupEvents, now }, meetupId, 'past'),
          memberships: (meetupIds) =>
            withOrganizerMeetup(getClient(), (meetup) =>
              meetup.getGroupMembershipsByIds(meetupIds),
            ),
          // The Organizer Discord role, through the identity link; an
          // unlinked member is judged by Meetup's LEADER status alone.
          isOrganizer: async (meetupId) => {
            const linked = await (
              await PostgresMemberRepository.instance()
            ).findByMeetupId(meetupId);
            return linked?.discordUserId
              ? isOrganizerRole(linked.discordUserId)
              : false;
          },
        },
        new Set(),
      ),
    CANDIDATES_TTL_MS,
    {
      // A list missing some hosts is shown, not kept: the next load asks
      // Meetup again.
      keep: (list) => list.uncounted === 0,
      timeoutMs: CANDIDATES_READ_TIMEOUT_MS,
    },
  );
  return {
    promotionCandidates: candidates,
    promotionReady: () => candidates.peek(),
    hostPastEvents: (meetupId: string) =>
      hostedEvents({ fetchGroupEvents, now }, meetupId, 'past'),
  };
}

/** One per process: it holds the Retention page's per-snapshot-run cache. */
const retentionLoader = createRetentionLoader({
  store: () => PostgresRetentionRepository.instance(),
  snapshot: () => PostgresSnapshotRepository.instance(),
  now: () => new Date(),
});

/** One per process: it holds the Top hosts page's per-snapshot-run cache. */
const leaderboardLoader = createReadOnlyLeaderboardLoader({
  store: () => PostgresLeaderboardRepository.instance(),
  snapshot: () => PostgresSnapshotRepository.instance(),
  now: () => new Date(),
});

/** What leadership's answers about no-shows read and write. */
const markAnswers: MarkAnswerDeps = {
  report: async (period) =>
    (
      await (
        await PostgresReportSnapshotRepository.instance()
      ).getCurrent('no_show', period)
    )?.payload,
  side: (eventIds) => liveNoShowSide(eventIds),
  decide: (input) => decideNoShow(input),
  forgive: (input) => forgiveNoShow(input),
};

/** Production page deps, each read wired to its repository's instance(). */
export function dashboardPageDeps(): DashboardPageDeps {
  const isLeadership = discordRoleCheck(
    () => discordClient,
    SERVER_ROLES.leadership,
  );
  return {
    now: () => new Date(),
    // The router's cache and clock (Date.now), so a revocation here is the
    // one the gate reads.
    sessionStore: async () => new SessionStore(await dashboardCache()),
    isLeadership,
    audit: auditActivity,
    snapshots: () => PostgresReportSnapshotRepository.instance(),
    // The refresh route: the timed request phase, the late-lease release and
    // the untimed background build (manualRebuildDeps). A CacheTimeoutError
    // from here is the route's 503.
    rebuild: async (period, requestedBy) => {
      if (!discordClient) {
        return { status: 'unavailable', message: 'The bot is still starting.' };
      }
      return requestRebuild(
        await manualRebuildDeps(discordClient),
        period,
        requestedBy,
      );
    },
    suspensions: () => PostgresSuspensionRepository.instance(),
    suspensionActions: {
      editDate: (input) =>
        editSuspensionDate(
          {
            now: () => new Date(),
            repository: () => PostgresSuspensionRepository.instance(),
            moderationLog: workspaceModerationLog,
          },
          input,
        ),
      review: (input) => reviewSuspension(addSuspensionDeps, input),
      add: (input) => recordSuspensionFromForm(addSuspensionDeps, input),
      comment: (input) =>
        addSuspensionComment(
          { repository: () => PostgresSuspensionRepository.instance() },
          input,
        ),
    },
    bans: () => PostgresBanRepository.instance(),
    // Every stage but Off includes leadership, the only people it is for.
    banWatchOn: () =>
      productionFeatures().enabled('ban-watch', {
        meetupMemberId: '',
        leadership: true,
      }),
    newMembers: {
      store: () => PostgresNewMemberRepository.instance(),
      watchList: async () =>
        (await PostgresBanRepository.instance()).watchList(),
      members: async (ids) =>
        (await PostgresIdentityRepository.instance()).listMeetupMembers(ids),
      photo: async (id) =>
        (await PostgresIdentityRepository.instance()).getMeetupPhoto(id),
    },
    identity: () => PostgresIdentityRepository.instance(),
    memberLinks: () => PostgresMemberRepository.instance(),
    workspace: () => PostgresNoShowWorkspaceRepository.instance(),
    workspaceActions: {
      perform: (input) =>
        performWorkspaceAction(
          {
            now: () => new Date(),
            repository: () => PostgresNoShowWorkspaceRepository.instance(),
            moderationLog: workspaceModerationLog,
            isLeadership,
          },
          input,
        ),
      sync: (period) =>
        syncWorkspace(
          {
            now: () => new Date(),
            repository: () => PostgresNoShowWorkspaceRepository.instance(),
            snapshots: () => PostgresReportSnapshotRepository.instance(),
          },
          period,
        ),
      moderationLog: workspaceModerationLog,
    },
    noShowMarks: {
      on: () => noShowMarksOn(),
      live: (eventIds) => liveNoShowSide(eventIds),
      decide: (input) => decideMark(markAnswers, input),
      forgive: (input) => forgiveMark(markAnswers, input),
      memberIdOf: async (discordUserId) =>
        (
          await (
            await PostgresMemberRepository.instance()
          ).findByDiscordId(discordUserId)
        )?.meetupId ?? undefined,
      waiting: (now, limit) => waitingNoShowMarks(now, limit),
    },
    banActions: banActions(isLeadership),
    upcoming: upcomingLoader,
    retention: () => retentionLoader.load(),
    retentionReady: () => retentionLoader.peek(),
    leaderboard: () => leaderboardLoader.load(),
    // The Wrapped's name cache (a day in Redis, keyed by Discord id), behind
    // the dashboard's 2 s Redis deadline; loadStaffNames bounds the page.
    staffNames: async (ids) =>
      (
        await resolveDisplayNames(
          await dashboardCache(),
          ids,
          (missing) =>
            displayNames(() => discordClient, missing, STAFF_NAMES_BUDGET_MS),
          (asked) => cachedDisplayNames(() => discordClient, asked),
        )
      ).names,
    eventRequests: () => PostgresEventRequestRepository.instance(),
    publishRequest: productionPublisher(() => discordClient),
    findExistingEvent: productionPublishDeps(() => discordClient).findExisting,
    hostedCounts: queueHostedCounts,
    newHosts: newHostReader({
      features: productionFeatures(),
      snapshot: () => PostgresSnapshotRepository.instance(),
      names: async () =>
        (await PostgresLeaderboardRepository.instance()).hostNames(),
    }),
    feedback: () => PostgresFeedbackRepository.instance(),
    cohostOverview: () => PostgresCohostOverviewRepository.instance(),
    recentEvents: async (since) =>
      (await PostgresSnapshotRepository.instance()).eventsSince(since),
    // Every stage but Off includes leadership, whoever they are on Meetup.
    checkinOn: () =>
      productionFeatures().enabled('check-in', {
        meetupMemberId: '',
        leadership: true,
      }),
    hostingPathOn: () =>
      productionFeatures().enabled('hosting-path', {
        meetupMemberId: '',
        leadership: true,
      }),
    photoChecks: {
      on: () =>
        productionFeatures().enabled('photo-checks', {
          meetupMemberId: '',
          leadership: true,
        }),
      store: () => PostgresPhotoBackfillRepository.instance(),
      // Strict: an answer that cannot be used whole fails, so nobody is
      // taken to have left because Meetup's answer was broken.
      membersInGroup: membersInGroupFrom((ids) =>
        withOrganizerMeetup(discordClient, (meetup) =>
          meetup.getGroupMembershipsByIds(ids, { strict: true }),
        ),
      ),
      photo: async (memberId) =>
        (await PostgresIdentityRepository.instance()).meetupPhotoThumb(
          memberId,
        ),
      moderationLog: workspaceModerationLog,
    },
    newAnswers: async (since) =>
      (await PostgresFeedbackRepository.instance()).answeredSince(since),
    memberNames: async () =>
      (await PostgresLeaderboardRepository.instance()).hostNames(),
    viewerMeetupId: async (discordUserId) =>
      (
        await (
          await PostgresMemberRepository.instance()
        ).findByDiscordId(discordUserId)
      )?.meetupId ?? undefined,
    promotedHosts: () => PostgresPromotedHostRepository.instance(),
    featureFlags: () => PostgresFeatureFlagRepository.instance(),
    features: productionFeatures(),
    ...promotionReads(() => discordClient),
    revokeHostSessions,
    hostAlert: alertVia(() => discordClient),
    eventAudit: () => PostgresEventAuditRepository.instance(),
    // Snapshot now: the job's deps with the timed rebuild cache for the
    // request phase (a late lease is released by its hook), as the refresh
    // route does. A CacheTimeoutError from here is the route's 503.
    snapshotNow: async (requestedBy) => {
      if (!discordClient) {
        return { status: 'unavailable' };
      }
      return requestEventAudit(
        {
          ...(await defaultEventAuditDeps(discordClient)),
          cache: dashboardRebuildCache,
        },
        requestedBy,
      );
    },
    mirrorRequest: (request) =>
      mirrorDecision(
        {
          getClient: () => discordClient,
          alert: alertVia(() => discordClient),
          origin: dashboardOrigin(),
        },
        request,
      ),
    wrappedBackfill: {
      status: async () => {
        const store = await PostgresWrappedBackfillRepository.instance();
        const cache = await ApplicationCache();
        const now = new Date();
        const entries = await PostgresWrappedEntryRepository.instance();
        const [lastRun, openRun, queueLength, count] = await Promise.all([
          store.lastFinishedRun(),
          store.openRun(),
          store.queueLength(),
          entries.count(),
        ]);
        let lastError: BackfillLastError | undefined;
        try {
          const raw = await cache.get(LAST_ERROR_KEY);
          lastError = raw ? (JSON.parse(raw) as BackfillLastError) : undefined;
        } catch {
          lastError = undefined;
        }
        return {
          lastRun,
          openRun,
          queueLength,
          nextTickAt: await recordedNextTick(cache, now),
          entries: count,
          ...(lastError ? { lastError } : {}),
        };
      },
      // The flag the next tick honours (backfill.ts); a run already open
      // needs no flag, and a second press is told the first one stands.
      runNow: async (requestedBy) => {
        const store = await PostgresWrappedBackfillRepository.instance();
        if (await store.openRun()) {
          return 'already-running';
        }
        const cache = await ApplicationCache();
        return (await cache.exclusive_set(
          RUN_NOW_KEY,
          requestedBy,
          RUN_NOW_TTL_SEC,
        ))
          ? 'requested'
          : 'already-requested';
      },
      snapshot: async () => {
        const store = await PostgresSnapshotRepository.instance();
        const now = new Date();
        const [lastRun, openRun, totals, failing, hidden] = await Promise.all([
          store.lastFinishedRun(),
          store.openRun(),
          store.totals(),
          store.failingEventCount(),
          store.hiddenEventCount(),
        ]);
        const pending = openRun
          ? await store.pendingRsvpCount({
              runStartedAt: openRun.startedAt,
              now,
              settleDays: RSVP_SETTLE_DAYS,
            })
          : 0;
        let lastTick: LastSnapshotTick | undefined;
        try {
          const raw = await (
            await ApplicationCache()
          ).get(SNAPSHOT_LAST_TICK_KEY);
          lastTick = raw ? (JSON.parse(raw) as LastSnapshotTick) : undefined;
        } catch {
          lastTick = undefined;
        }
        return {
          lastRun,
          openRun,
          ...totals,
          pending,
          failing,
          hidden,
          pace: snapshotTuning(),
          lastTick,
          now,
        };
      },
      // The flag the next snapshot tick honours (snapshot/ingest.ts).
      refreshSnapshot: async (requestedBy) => {
        const store = await PostgresSnapshotRepository.instance();
        if (await store.openRun()) {
          return 'already-running';
        }
        const cache = await ApplicationCache();
        return (await cache.exclusive_set(
          SNAPSHOT_RUN_NOW_KEY,
          requestedBy,
          SNAPSHOT_RUN_NOW_TTL_SEC,
        ))
          ? 'requested'
          : 'already-requested';
      },
      // Marked forced and queued (backfill.ts requestWrappedRebuild): the next tick
      // builds it on the member's usual path (the snapshot, else their token
      // or the organizer credential), without spending the hourly slot.
      rebuildMember: async (target, year) => {
        const members = await PostgresMemberRepository.instance();
        const record =
          'discordUserId' in target
            ? await members.findByDiscordId(target.discordUserId)
            : await members.findByMeetupId(target.meetupMemberId);
        if (!record?.discordUserId || !record.meetupId) {
          return 'not-linked';
        }
        const outcome = await requestWrappedRebuild(
          await PostgresWrappedBackfillRepository.instance(),
          await ApplicationCache(),
          { discordUserId: record.discordUserId, meetupId: record.meetupId },
          year,
        );
        return outcome.kind === 'queued' ? 'queued' : 'already-queued';
      },
    },
  };
}

export function dashboardRouterFromEnv(
  env: Record<string, string | undefined> = process.env,
): express.Router {
  const reason = dashboardDisabledReason(env);
  const secret = env.DASHBOARD_SESSION_SECRET;
  if (reason || !secret) {
    logger.warn(`Staff dashboard disabled: ${reason}`);
    return notConfiguredRouter();
  }
  const organizerDeps = organizerLoginDeps(() => discordClient);
  const linkDeps = linkMeetupDeps(() => discordClient);
  const pageDeps = dashboardPageDeps();
  const menuCounts = createMenuCounts(pageDeps);
  return createDashboardRouter({
    cache: dashboardCache,
    ...dashboardRoleChecks(discordRoleIds(() => discordClient)),
    isBanned: staffBanCheck(hostResolveDeps(() => discordClient)),
    oauth: {
      buildLoginUrl: buildDashboardLoginUrl,
      exchangeCode: exchangeDashboardCode,
      fetchIdentity: fetchDiscordIdentity,
    },
    sessionSecret: secret,
    origin: dashboardOrigin(),
    allowedOrigins: APP_ORIGINS,
    requireHttps: dashboardOrigin().startsWith('https://'),
    audit: auditActivity,
    // Mounted by the router behind the session gate and the unsafe-method
    // (CSRF / Origin / rate-limit) guard.
    protectedRoutes: (router) =>
      registerAllProtectedRoutes(router, {
        organizer: organizerDeps,
        linkMeetup: {
          createState: createStaffLinkState,
          resolveState: resolveOAuthState,
          claimState: claimOAuthState,
          buildAuthUrl: buildMeetupAuthUrl,
          link: (input) =>
            linkMeetupAccount(linkDeps, { ...input, site: 'staff' }),
        },
        pages: pageDeps,
      }),
    organizerLoginStatus: organizerDeps.credentialStatus,
    hostingPathOn: pageDeps.hostingPathOn,
    photoChecksOn: pageDeps.photoChecks?.on,
    banWatchOn: pageDeps.banWatchOn,
    homeReports: (viewer) => renderHomeReports(pageDeps, viewer, menuCounts),
    menuCounts,
    settingsCards: (view) => renderSettingsCards(pageDeps, view),
  });
}
