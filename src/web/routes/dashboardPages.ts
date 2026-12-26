import express from 'express';

import type {
  importBans,
  liftBan,
  recordBan,
  uploadBanPhoto,
  BanResultCode,
} from '../../lib/bans/service.js';
import type {
  BanAccounts,
  BanEvents,
  BanEventsTime,
} from '../../lib/bans/events.js';
import type {
  addBanIdentity,
  removeBanIdentity,
} from '../../lib/bans/identities.js';
import { LogEntry } from '../../lib/helpers/discordLogger.js';
import type {
  recordSuspensionFromForm,
  reviewSuspension,
} from '../../lib/suspensions/add.js';
import type { addSuspensionComment } from '../../lib/suspensions/comment.js';
import type { editSuspensionDate } from '../../lib/suspensions/dateEdit.js';
import { RebuildResult } from '../../lib/reports/buildJob.js';
import { Period } from '../../lib/reports/period.js';
import type { CandidateList } from '../../lib/hosts/promotionCandidates.js';
import type {
  RetentionData,
  RetentionView,
} from '../../lib/retention/retention.js';
import type { LeaderboardData } from '../../lib/leaderboard/leaderboard.js';
import { PostgresBanRepository } from '../../lib/repositories/postgresBanRepository.js';
import { PostgresIdentityRepository } from '../../lib/repositories/postgresIdentityRepository.js';
import { PostgresMemberRepository } from '../../lib/repositories/postgresMemberRepository.js';
import { PostgresNoShowWorkspaceRepository } from '../../lib/repositories/postgresNoShowWorkspaceRepository.js';
import { PostgresReportSnapshotRepository } from '../../lib/repositories/postgresReportSnapshotRepository.js';
import { PostgresSuspensionRepository } from '../../lib/repositories/postgresSuspensionRepository.js';
import {
  WorkspaceActionInput,
  WorkspaceActionResult,
  WorkspaceSyncCode,
} from '../../lib/workspace/service.js';
import { UpcomingEntry } from '../../lib/workspace/upcoming.js';
import { AccessCheck } from '../roleGate.js';
import type { StaffNameLookup } from '../staffNames.js';
import { SessionStore } from '../session.js';
import { LinkMeetupRouteDeps, registerLinkMeetupRoutes } from './linkMeetup.js';
import {
  OrganizerLoginDeps,
  registerOrganizerLoginRoutes,
} from './organizerLogin.js';
import { registerBanRoutes } from './bans.js';
import { EventChangesDeps, registerEventChangeRoutes } from './eventChanges.js';
import { FeatureDeps, registerFeatureRoutes } from './features.js';
import { registerHallOfFameRoutes } from './hallOfFame.js';
import {
  HostPromotionDeps,
  registerHostPromotionRoutes,
} from './hostPromotion.js';
import { HostRequestDeps, registerHostRequestRoutes } from './hostRequests.js';
import { NewHostsDeps, registerNewHostRoutes } from './newHosts.js';
import { NewMembersPageDeps, registerNewMemberRoutes } from './newMembers.js';
import { CohostingDeps, registerCohostingRoutes } from './cohosting.js';
import { registerIdentityRoutes } from './identity.js';
import { PhotoCheckDeps, registerPhotoCheckRoutes } from './photoChecks.js';
import { registerNoShowHistoryRoutes } from './noShowHistory.js';
import { NoShowMarks, registerNoShowMarkRoutes } from './noShowMarks.js';
import { registerRefreshRoute } from './refresh.js';
import { registerRetentionRoutes } from './retention.js';
import { registerSessionRoutes } from './sessions.js';
import { registerSuspensionRoutes } from './suspensions.js';
import { registerTopHostsRoutes } from './topHosts.js';
import { registerTrendsRoutes } from './trends.js';
import { registerWorkspaceRoutes } from './workspace.js';
import { registerWorkspaceActionRoutes } from './workspaceActions.js';
import {
  WrappedBackfillControl,
  registerWrappedBackfillRoute,
} from './wrappedBackfill.js';

/** The snapshot reads the month pages use: never save. */
export type SnapshotPageReader = Pick<
  PostgresReportSnapshotRepository,
  | 'getCurrent'
  | 'getCurrentMeta'
  | 'listSummaries'
  | 'listSummarySeries'
  | 'listMemberNoShowMonths'
>;

/**
 * The suspension reads the records, trends and workspace pages use: never
 * insert or void. listByMemberIds is live records only; listByIds includes
 * voided ones (a linked record's live state).
 */
export type SuspensionPageReader = Pick<
  PostgresSuspensionRepository,
  | 'listPage'
  | 'countByState'
  | 'countEndingBy'
  | 'countByMonth'
  | 'countUndated'
  | 'listByMemberIds'
  | 'listByIds'
  | 'listDateEdits'
  | 'listComments'
>;

/**
 * Leadership's suspension writes: the date fix (editSuspensionDate), Add
 * suspension's two steps (reviewSuspension, which writes nothing, and
 * recordSuspensionFromForm) and Add a comment (addSuspensionComment). Each may reject; the route answers 'error'.
 */
export interface SuspensionActions {
  editDate(
    input: Parameters<typeof editSuspensionDate>[1],
  ): ReturnType<typeof editSuspensionDate>;
  review(
    input: Parameters<typeof reviewSuspension>[1],
  ): ReturnType<typeof reviewSuspension>;
  add(
    input: Parameters<typeof recordSuspensionFromForm>[1],
  ): ReturnType<typeof recordSuspensionFromForm>;
  comment(
    input: Parameters<typeof addSuspensionComment>[1],
  ): ReturnType<typeof addSuspensionComment>;
}

/**
 * The ban reads the Banned tab, its photo route and the workspace use:
 * never record, import, lift or store a photo.
 */
export type BanPageReader = Pick<
  PostgresBanRepository,
  | 'listPage'
  | 'placeOf'
  | 'countByState'
  | 'getPhoto'
  | 'activeMemberIds'
  | 'bannedAmong'
  | 'identitiesOf'
>;

/** The Discord link lookup the Hall of Fame mention text uses: never upsert or remove. */
export type MemberLinkPageReader = Pick<
  PostgresMemberRepository,
  'discordIdsByMeetupIds'
>;

/**
 * The identity reads the changes page and thumbnail route use: never record
 * or delete. countChangesSince is for the home page's report cards.
 */
export type IdentityPageReader = Pick<
  PostgresIdentityRepository,
  | 'listChangesPage'
  | 'getChangeThumb'
  | 'countChangesSince'
  | 'listIdentityNames'
>;

/** The workspace reads the workspace, home and no-show history pages use: never sync or act. */
export type WorkspacePageReader = Pick<
  PostgresNoShowWorkspaceRepository,
  | 'monthState'
  | 'listMonths'
  | 'listRows'
  | 'countRows'
  | 'getRow'
  | 'listRecentEvents'
  | 'statusCounts'
  | 'linkedRecordIds'
  | 'statusesByMember'
  | 'statusesForMember'
  | 'rowPosition'
>;

/** The workspace's state changes (the service). Each may reject; the routes answer 'error'. */
export interface WorkspaceActions {
  /** performWorkspaceAction. The route runs the live Leadership check and passes leadershipConfirmed. */
  perform(input: WorkspaceActionInput): Promise<WorkspaceActionResult>;
  /** syncWorkspace. */
  sync(period: Period): Promise<WorkspaceSyncCode>;
  /** The moderation log (embed only, no pings); call sites fire and forget. */
  moderationLog(entry: LogEntry): Promise<unknown>;
}

/**
 * The ban changes (the service). The routes run the live Leadership check
 * and pass leadershipConfirmed; each may reject, and the routes answer
 * 'error'.
 */
export interface BanActions {
  /** May answer with their events to look at first. */
  record(input: Parameters<typeof recordBan>[1]): ReturnType<typeof recordBan>;
  /** The events still to come of a ban's accounts. Never rejects, bounded. */
  eventsOf(accounts: BanAccounts, time?: BanEventsTime): Promise<BanEvents>;
  import(
    input: Parameters<typeof importBans>[1],
  ): ReturnType<typeof importBans>;
  lift(input: Parameters<typeof liftBan>[1]): Promise<{ code: BanResultCode }>;
  uploadPhoto(
    input: Parameters<typeof uploadBanPhoto>[1],
  ): Promise<{ code: BanResultCode }>;
  /** One more account or name; may answer with warnings to confirm first. */
  addIdentity(
    input: Parameters<typeof addBanIdentity>[1],
  ): ReturnType<typeof addBanIdentity>;
  removeIdentity(
    input: Parameters<typeof removeBanIdentity>[1],
  ): ReturnType<typeof removeBanIdentity>;
}

/** requestRebuild's answer, or 'unavailable' when the bot is not ready to build. */
export type PageRebuildResult =
  RebuildResult | { status: 'unavailable'; message: string };

/** What the read-only pages need. Each getter may reject (no DATABASE_URL, pool down): pages answer 503. */
export interface DashboardPageDeps
  extends
    HostRequestDeps,
    NewHostsDeps,
    CohostingDeps,
    HostPromotionDeps,
    EventChangesDeps,
    PhotoCheckDeps,
    NewMembersPageDeps,
    FeatureDeps {
  now: () => Date;
  /** The same cache and clock as the router's own session store. */
  sessionStore: () => Promise<SessionStore>;
  /** Live Discord check for SERVER_ROLES.leadership. Rejects when Discord cannot answer. */
  isLeadership: AccessCheck;
  /** Activity log; call sites fire and forget. */
  audit: (entry: LogEntry) => Promise<unknown>;
  /** The report snapshot store. */
  snapshots: () => Promise<SnapshotPageReader>;
  /** A staff member's refresh of one month (requestRebuild). May reject. */
  rebuild: (period: Period, requestedBy: string) => Promise<PageRebuildResult>;
  /** The suspension records store. */
  suspensions: () => Promise<SuspensionPageReader>;
  /** Edit date (the route runs the live Leadership check first). */
  suspensionActions: SuspensionActions;
  /** The member ban store (dashboard pool). */
  bans: () => Promise<BanPageReader>;
  /** Record, import, lift and photo upload (the ban service). */
  banActions: BanActions;
  /** The identity change store (pool of 2, shared with the sweeps). */
  identity: () => Promise<IdentityPageReader>;
  /** Meetup id -> Discord id links, for the Hall of Fame mention text. */
  memberLinks: () => Promise<MemberLinkPageReader>;
  /** The no-show workspace store (dashboard pool). */
  workspace: () => Promise<WorkspacePageReader>;
  /** The workspace's actions and sync. */
  workspaceActions: WorkspaceActions;
  /** The marks our site and Meetup differ on, behind their switch. Left out, no page has them. */
  noShowMarks?: NoShowMarks;
  /** Live upcoming RSVPs for the workspace's suspension cards (createUpcomingLoader). Never rejects. */
  upcoming: (memberIds: string[]) => Promise<Map<string, UpcomingEntry>>;
  /**
   * The Retention page's numbers (createRetentionLoader: computed once per
   * snapshot run). `ready: false` before the first full snapshot.
   */
  retention: () => Promise<RetentionData>;
  /** The same numbers when this process has them already; never reads. */
  retentionReady?: () => RetentionView | undefined;
  /** The promotion list when this process has it already; never reads. */
  promotionReady?: () => CandidateList | undefined;
  /**
   * The host leaderboard's data for the Top hosts page
   * (createReadOnlyLeaderboardLoader). `ready: false` before the first full
   * snapshot.
   */
  leaderboard: () => Promise<LeaderboardData>;
  /** The Wrapped backfill card and its Run now action. */
  wrappedBackfill: WrappedBackfillControl;
  /**
   * Staff display names for the moderation pages (loadStaffNames bounds
   * the wait). Left out, every staff link says "staff member".
   */
  staffNames?: StaffNameLookup;
}

/**
 * Every read-only page. Routes go on `router` itself with router.get/post,
 * never on a sub-router: protectedRouteList (and so the access matrix test)
 * only sees routes on this router.
 */
export function registerDashboardPages(
  router: express.Router,
  deps: DashboardPageDeps,
): void {
  registerSessionRoutes(router, deps);
  registerHallOfFameRoutes(router, deps);
  registerNoShowHistoryRoutes(router, deps);
  registerRefreshRoute(router, deps);
  registerWorkspaceRoutes(router, deps);
  registerWorkspaceActionRoutes(router, deps);
  registerNoShowMarkRoutes(router, deps);
  registerSuspensionRoutes(router, deps);
  registerBanRoutes(router, deps);
  registerNewMemberRoutes(router, deps);
  registerIdentityRoutes(router, deps);
  registerPhotoCheckRoutes(router, deps);
  registerTrendsRoutes(router, deps);
  registerRetentionRoutes(router, deps);
  registerTopHostsRoutes(router, deps);
  registerHostRequestRoutes(router, deps);
  registerNewHostRoutes(router, deps);
  registerCohostingRoutes(router, deps);
  registerHostPromotionRoutes(router, deps);
  registerWrappedBackfillRoute(router, deps);
  registerEventChangeRoutes(router, deps);
  registerFeatureRoutes(router, deps);
}

/** Production's whole protectedRoutes hook, so the access matrix tests exactly what ships. */
export function registerAllProtectedRoutes(
  router: express.Router,
  deps: {
    organizer: OrganizerLoginDeps;
    /** "Link your Meetup account". Left out (tests), no such routes. */
    linkMeetup?: LinkMeetupRouteDeps;
    pages: DashboardPageDeps;
  },
): void {
  registerOrganizerLoginRoutes(router, deps.organizer);
  if (deps.linkMeetup) {
    registerLinkMeetupRoutes(router, deps.linkMeetup);
  }
  registerDashboardPages(router, deps.pages);
}
