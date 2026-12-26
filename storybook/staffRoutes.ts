/**
 * The staff dashboard's pages, rendered by the staff dashboard itself: its
 * own router with every route behind the sign-in gate
 * (createDashboardRouter, registerAllProtectedRoutes), made-up stores
 * (fixtures/staff.ts) and a made-up session. No markup is copied. Nothing
 * here can reach Meetup, Discord, Redis or Postgres: each read is answered
 * from the fixtures and each change throws.
 */
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import express from 'express';

import type { BanIdentity, BanState } from '../src/lib/bans/types.js';
import type { KeyValueCache } from '../src/lib/cache/base.js';
import type { FeatureKey } from '../src/lib/features/flags.js';
import { KNOWN_PEOPLE_RULES } from '../src/lib/photoBackfill/types.js';
import { identityNameKey } from '../src/lib/helpers/identity/names.js';
import type { StaffRole } from '../src/lib/hosts/eligibility.js';
import { createReadOnlyLeaderboardLoader } from '../src/lib/leaderboard/leaderboard.js';
import { DASHBOARD_BASE } from '../src/lib/reports/dashboardPaths.js';
import { comparePeriods, periodKey } from '../src/lib/reports/period.js';
import type { Period } from '../src/lib/reports/period.js';
import type { ReportType } from '../src/lib/reports/types.js';
import type { SnapshotMeta } from '../src/lib/repositories/postgresReportSnapshotRepository.js';
import type { EventRequestStatus } from '../src/lib/repositories/postgresEventRequestRepository.js';
import type { SuspensionState } from '../src/lib/repositories/postgresSuspensionRepository.js';
import {
  DONE_STATUSES,
  OPEN_STATUSES,
  WorkspaceStatus,
} from '../src/lib/workspace/types.js';
import { createDashboardRouter } from '../src/web/dashboardRouter.js';
import { createMenuCounts } from '../src/web/menuCounts.js';
import {
  DashboardPageDeps,
  registerAllProtectedRoutes,
} from '../src/web/routes/dashboardPages.js';
import {
  renderHomeReports,
  renderSettingsCards,
} from '../src/web/routes/home.js';
import type { OrganizerLoginDeps } from '../src/web/routes/organizerLogin.js';
import {
  ROLE_RECHECK_MS,
  SESSION_COOKIE,
  SessionStore,
  sessionKey,
  signSessionId,
} from '../src/web/session.js';

import { drawnPhoto } from './fixtures/checkin.js';
import * as made from './fixtures/staff.js';

/**
 * usual: something on every page. empty: every store answers and holds
 * nothing. down: every store fails to answer.
 */
export type StaffData = 'usual' | 'empty' | 'down';
export type StaffWho = 'leadership' | 'moderator';

/** One address of the staff dashboard, as a story may ask for it. */
export interface StaffPage {
  /** The route's own path template, as the router lists it. */
  route: string;
  /** What is asked for, under /dashboard. */
  path: string;
  /** The form behind a page that only answers a form. */
  form?: Record<string, string>;
  /** The form comes back with something to look at first (422). */
  refusal?: true;
  /** Who opens it, when it is not someone signed in with a staff role. */
  visitor?: 'signed-out' | 'role-lost';
  /** Leadership only: a moderator gets the page that says so. */
  leadershipOnly?: true;
  /** What it is about is not there when the stores are empty: a not-found. */
  goneWhenEmpty?: true;
  /** The feature the page waits for. */
  feature?: 'ban-watch' | 'hosting-path' | 'photo-checks';
}

/** Every page there is a story of, by the short name the stories use. */
export const STAFF_PAGES = {
  login: { route: '/login', path: '/login', visitor: 'signed-out' },
  notstaff: { route: '/', path: '', visitor: 'role-lost' },
  home: { route: '/', path: '' },
  workspace: { route: '/no-shows', path: '/no-shows' },
  workspacemonth: { route: '/no-shows/:period', path: '/no-shows/2026-11' },
  workspacewaits: { route: '/no-shows/:period', path: '/no-shows/2026-09' },
  suspend: {
    route: '/no-shows/:period/rows/:rowId/suspend',
    path: '/no-shows/2026-11/rows/1/suspend',
    leadershipOnly: true,
    goneWhenEmpty: true,
  },
  history: { route: '/no-show-history', path: '/no-show-history' },
  historymonth: {
    route: '/no-show-history/:period',
    path: '/no-show-history/2026-11',
  },
  historymember: {
    route: '/no-show-history/members/:memberId',
    path: '/no-show-history/members/2002',
  },
  suspensions: { route: '/suspensions', path: '/suspensions' },
  suspensionspast: { route: '/suspensions', path: '/suspensions?state=past' },
  suspensionsvoided: {
    route: '/suspensions',
    path: '/suspensions?state=voided',
  },
  suspensioncheck: {
    route: '/suspensions/add',
    path: '/suspensions/add',
    form: {
      memberId: '2002',
      durationDays: '30',
      suspendedOn: '2026-12-01',
      notes: 'Two made-up no-shows.',
    },
  },
  suspensionclash: {
    route: '/suspensions/add',
    path: '/suspensions/add',
    form: {
      memberId: '2005',
      durationDays: '30',
      suspendedOn: '2026-12-01',
      notes: 'Two made-up no-shows.',
    },
  },
  bans: { route: '/bans', path: '/bans' },
  banlink: { route: '/bans', path: '/bans?ban=3' },
  banslifted: { route: '/bans', path: '/bans?show=lifted' },
  banadd: { route: '/bans', path: '/bans?result=already-banned&open=add' },
  banstep: {
    route: '/bans',
    path: '/bans',
    form: { memberId: '6101', memberName: 'Sample Wren', notes: 'A note.' },
    refusal: true,
  },
  banstepfree: {
    route: '/bans',
    path: '/bans',
    form: { memberId: '6102', memberName: 'Sample Wren', notes: 'A note.' },
    refusal: true,
  },
  banstepunknown: {
    route: '/bans',
    path: '/bans',
    form: { memberId: '6103', memberName: 'Sample Wren', notes: 'A note.' },
    refusal: true,
  },
  banafter: { route: '/bans', path: '/bans?result=recorded&after=3' },
  bancheckevents: {
    route: '/bans/:id/identities',
    path: '/bans/3/identities',
    form: { kind: 'meetup', value: '6101' },
    refusal: true,
  },
  bancheck: {
    route: '/bans/:id/identities',
    path: '/bans/3/identities',
    form: { kind: 'meetup', value: '6004' },
    refusal: true,
  },
  banreference: { route: '/bans', path: '/bans?show=reference' },
  newmembers: {
    route: '/members/new',
    path: '/members/new',
    leadershipOnly: true,
    feature: 'ban-watch',
  },
  identity: { route: '/identity', path: '/identity' },
  photochecks: {
    route: '/photo-checks',
    path: '/photo-checks',
    leadershipOnly: true,
    feature: 'photo-checks',
  },
  photocheckpeople: {
    route: '/photo-checks/people',
    path: '/photo-checks/people',
    leadershipOnly: true,
    feature: 'photo-checks',
  },
  photochecksave: {
    route: '/photo-checks/saves/:id',
    path: '/photo-checks/saves/1',
    leadershipOnly: true,
    goneWhenEmpty: true,
    feature: 'photo-checks',
  },
  requests: { route: '/hosts/requests', path: '/hosts/requests' },
  requestsfailed: {
    route: '/hosts/requests',
    path: '/hosts/requests?status=failed',
  },
  newhosts: {
    route: '/hosts/new',
    path: '/hosts/new',
    leadershipOnly: true,
    feature: 'hosting-path',
  },
  cohosting: {
    route: '/hosts/cohosting',
    path: '/hosts/cohosting',
    leadershipOnly: true,
    feature: 'hosting-path',
  },
  cohostingaccepted: {
    route: '/hosts/cohosting',
    path: '/hosts/cohosting?show=accepted',
    leadershipOnly: true,
    feature: 'hosting-path',
  },
  cohostingclosed: {
    route: '/hosts/cohosting',
    path: '/hosts/cohosting?show=closed',
    leadershipOnly: true,
    feature: 'hosting-path',
  },
  promotion: { route: '/hosts/promotion', path: '/hosts/promotion' },
  promotionhost: {
    route: '/hosts/promotion/:memberId',
    path: '/hosts/promotion/3002',
    goneWhenEmpty: true,
  },
  halloffame: { route: '/hall-of-fame', path: '/hall-of-fame' },
  halloffamemonth: {
    route: '/hall-of-fame/:period',
    path: '/hall-of-fame/2026-11',
  },
  events: { route: '/events', path: '/events' },
  eventhistory: {
    route: '/events/:eventId',
    path: '/events/601',
    goneWhenEmpty: true,
  },
  trends: { route: '/trends', path: '/trends' },
  retention: { route: '/retention', path: '/retention' },
  tophosts: { route: '/top-hosts', path: '/top-hosts' },
  tophostsnew: { route: '/top-hosts', path: '/top-hosts?year=2026&new=1' },
  settings: { route: '/settings', path: '/settings' },
  sessions: { route: '/sessions', path: '/sessions' },
  features: { route: '/features', path: '/features' },
  organizerlogin: { route: '/organizer-login', path: '/organizer-login' },
} as const satisfies Record<string, StaffPage>;
export type StaffPageName = keyof typeof STAFF_PAGES;

/**
 * Addresses that answer a browser and have no story, each with why. A new
 * staff page needs a story or a line here: tst/storybook/staff.test.ts
 * fails otherwise.
 */
export const NO_STORY: Record<string, string> = {
  '/auth/start': 'Not a page: sends the browser on to Discord to sign in.',
  '/auth/callback':
    'Not a page: where Discord sends the browser back; its pages are the sign-in and For staff only stories.',
  '/request-link/:id':
    'Not a page: sends on from a Discord post to the request it is about.',
  '/organizer-login/complete':
    'Where Meetup sends the browser back after a real sign-in; it needs a real answer from Meetup.',
  '/bans/:id/photo': 'A picture, not a page: drawn ones stand in for it.',
  '/members/new/:id/photo':
    'A picture, not a page: drawn ones stand in for it.',
  '/photo-checks/photo/:token':
    'A picture, not a page: drawn ones stand in for it.',
  '/identity/changes/:id/thumb/:side':
    'A picture, not a page: drawn ones stand in for it.',
};

/**
 * What a page behind a switch says on top of itself, in the previews only.
 * It never says whether the switch is on today: the previews are public.
 */
const NOT_ON: Record<NonNullable<StaffPage['feature']>, string> = {
  'ban-watch':
    'The site shows this page only while “Ban watch” is switched on under Features.',
  'hosting-path':
    'This page belongs to “Become a host”. The site shows it only while that is switched on under Features.',
  'photo-checks':
    'The site shows this page only while “Photo checks” is switched on under Features.',
};

/** The line for a story of a page behind a switch; undefined for the others. */
export function notOnLine(name: string): string | undefined {
  const page: StaffPage | undefined = Object.hasOwn(STAFF_PAGES, name)
    ? STAFF_PAGES[name as StaffPageName]
    : undefined;
  return page?.feature === undefined ? undefined : NOT_ON[page.feature];
}

const now = () => made.STAFF_NOW;
/** A change: no preview makes one, and one that tried would fail. */
const never = async (): Promise<never> => {
  throw new Error('the preview changes nothing');
};
const same = (a: Period, b: Period) => comparePeriods(a, b) === 0;

/** The made-up session's own little store, in memory. */
class SessionCache implements KeyValueCache {
  private readonly values = new Map<string, string>();

  async get(key: string) {
    return this.values.get(key);
  }

  async set(key: string, value: string) {
    this.values.set(key, value);
  }

  async exclusive_set(key: string, value: string) {
    return !this.values.has(key) && this.set_always(key, value);
  }

  async set_existing(key: string, value: string) {
    return this.values.has(key) && this.set_always(key, value);
  }

  async remove(key: string) {
    this.values.delete(key);
  }

  private set_always(key: string, value: string): boolean {
    this.values.set(key, value);
    return true;
  }
}

function reports(full: boolean) {
  const rows = (full ? made.REPORTS : []).map((r, i) => ({
    payload: r.payload,
    meta: {
      id: i + 1,
      reportType: r.type,
      period: r.period,
      builtAt: new Date('2026-12-01T15:00:00Z'),
      builtBy: 'job',
      sourceComplete: true,
      summary: r.payload.summary,
      attendance: 'attendance' in r.payload ? r.payload.attendance : null,
    } as SnapshotMeta,
  }));
  const newest = (type: ReportType) =>
    rows
      .filter((r) => r.meta.reportType === type)
      .sort((a, b) => comparePeriods(b.meta.period, a.meta.period));
  const find = (type: ReportType, period: Period) =>
    newest(type).find((r) => same(r.meta.period, period));
  const store: Awaited<ReturnType<DashboardPageDeps['snapshots']>> = {
    getCurrent: async (type, period) => {
      const row = find(type, period);
      return row && { ...row.meta, payload: row.payload };
    },
    getCurrentMeta: async (type, period) => find(type, period)?.meta,
    listSummaries: async (type, options = {}) =>
      newest(type)
        .filter(
          (r) =>
            options.before === undefined ||
            comparePeriods(r.meta.period, options.before) < 0,
        )
        .slice(0, options.limit ?? 50)
        .map((r) => r.meta),
    listSummarySeries: async (type) => [
      ...(full ? made.EARLIER_MONTHS : []).map((m) => ({
        ...rows[0].meta,
        reportType: type,
        period: m.period,
        summary: m[type],
        attendance: null,
      })),
      ...newest(type)
        .reverse()
        .map((r) => r.meta),
    ],
    listMemberNoShowMonths: async (id) =>
      full && id === '2002' ? made.MEMBER_MONTHS : [],
  };
  return store;
}

function workspace(full: boolean) {
  const all = full ? made.WORKSPACE_ROWS : [];
  const group = (status: WorkspaceStatus) => {
    if (OPEN_STATUSES.includes(status)) {
      return 0;
    }
    return DONE_STATUSES.includes(status) ? 2 : 1;
  };
  const inMonth = (period: Period) =>
    all
      .filter((r) => same(r.period, period))
      .sort((a, b) => group(a.status) - group(b.status));
  const store: Awaited<ReturnType<DashboardPageDeps['workspace']>> = {
    monthState: async (period) =>
      made.WORKSPACE_MONTHS.find((m) => same(m.period, period)),
    listMonths: async () => (full ? [...made.WORKSPACE_MONTHS].reverse() : []),
    listRows: async (period, page) =>
      inMonth(period).slice(page.offset, page.offset + page.limit),
    rowPosition: async (period, id) => {
      const index = inMonth(period).findIndex((r) => r.id === id);
      return index < 0 ? undefined : index + 1;
    },
    countRows: async (period) => ({
      total: inMonth(period).length,
      inLatest: inMonth(period).length,
    }),
    getRow: async (period, id) => inMonth(period).find((r) => r.id === id),
    listRecentEvents: async (ids) =>
      new Map(
        ids.map((id) => [
          id,
          made.WORKSPACE_EVENTS.filter((e) => e.rowId === id),
        ]),
      ),
    statusCounts: async (periods) =>
      new Map(
        periods.map((period) => {
          const counts: Partial<Record<WorkspaceStatus, number>> = {};
          inMonth(period).forEach((r) => {
            counts[r.status] = (counts[r.status] ?? 0) + 1;
          });
          return [periodKey(period), counts];
        }),
      ),
    linkedRecordIds: async (ids) =>
      new Set(
        all.map((r) => r.suspensionRecordId).filter((id) => ids.includes(id)),
      ),
    statusesByMember: async (period, ids) =>
      new Map(
        inMonth(period)
          .filter((r) => ids.includes(r.memberId))
          .map((r) => [r.memberId, r.status]),
      ),
    statusesForMember: async (id) =>
      new Map(
        all
          .filter((r) => r.memberId === id)
          .map((r) => [periodKey(r.period), r.status]),
      ),
  };
  return store;
}

const byRecord = <T extends { recordId: number }>(rows: T[], ids: number[]) =>
  new Map(
    ids
      .map((id): [number, T[]] => [id, rows.filter((r) => r.recordId === id)])
      .filter(([, found]) => found.length > 0),
  );

/** Who an account sent requests as (meetupIdsOf): feedback about them is hidden. */
const sentAs = (rows: { discordUserId: string; meetupMemberId: string }[]) => ({
  meetupIdsOf: async (discordUserId: string) => [
    ...new Set(
      rows
        .filter((r) => r.discordUserId === discordUserId)
        .map((r) => r.meetupMemberId),
    ),
  ],
});

function suspensions(full: boolean) {
  const tab = (state: SuspensionState) => (full ? made.SUSPENSIONS[state] : []);
  const records = full ? made.SUSPENSION_RECORDS : [];
  const store: Awaited<ReturnType<DashboardPageDeps['suspensions']>> = {
    listPage: async ({ state, offset, limit }) =>
      tab(state).slice(offset, offset + limit),
    countByState: async () => ({
      active: tab('active').length,
      past: tab('past').length,
      voided: tab('voided').length,
    }),
    countByMonth: async () => (full ? made.SUSPENSIONS_BY_MONTH : []),
    countUndated: async () => 0,
    countEndingBy: async (today, until) => {
      const days = tab('active')
        .map((r) => r.lastDay)
        .filter((day) => day >= today && day <= until)
        .sort();
      return { count: days.length, first: days.at(0) };
    },
    listByMemberIds: async (ids) =>
      records.filter((r) => r.voidedAt === null && ids.includes(r.memberId)),
    listByIds: async (ids) => records.filter((r) => ids.includes(r.id)),
    listDateEdits: async (ids) => byRecord(made.SUSPENSION_EDITS, ids),
    listComments: async (ids) => byRecord(made.SUSPENSION_COMMENTS, ids),
  };
  return store;
}

function bans(full: boolean) {
  const tab = (state: BanState) => (full ? made.BANS[state] : []);
  const store: Awaited<ReturnType<DashboardPageDeps['bans']>> = {
    placeOf: async (id) =>
      (['active', 'lifted'] as const)
        .map((state) => ({
          state,
          index: tab(state).findIndex((row) => row.id === id),
        }))
        .find(({ index }) => index >= 0),
    listPage: async ({ state, offset, limit }) =>
      tab(state).slice(offset, offset + limit),
    countByState: async () => ({
      active: tab('active').length,
      lifted: tab('lifted').length,
    }),
    getPhoto: async () => undefined,
    // Under the account the ban is about, or another one on it.
    bannedAmong: async ({ meetupIds, discordIds }) => {
      const active = tab('active');
      const known = (kind: BanIdentity['kind']) =>
        made.BAN_IDENTITIES.filter(
          (i) => i.kind === kind && active.some((b) => b.id === i.banId),
        ).map((i) => i.value);
      const meetup = [...active.map((b) => b.memberId), ...known('meetup')];
      const discord = known('discord');
      return {
        meetupIds: meetupIds.filter((id) => meetup.includes(id)),
        discordIds: discordIds.filter((id) => discord.includes(id)),
      };
    },
    identitiesOf: async (ids) =>
      new Map(
        ids
          .map((id): [number, BanIdentity[]] => [
            id,
            made.BAN_IDENTITIES.filter((i) => i.banId === id),
          ])
          .filter(([, found]) => found.length > 0),
      ),
    activeMemberIds: async (ids) =>
      new Set(
        tab('active')
          .map((b) => b.memberId)
          .filter((id) => ids.includes(id)),
      ),
  };
  return store;
}

function requests(full: boolean) {
  const rows = full ? made.STAFF_REQUESTS : [];
  const store: Awaited<ReturnType<DashboardPageDeps['eventRequests']>> = {
    get: async (id) => rows.find((r) => r.id === id),
    listByStatus: async (statuses) =>
      rows.filter((r) => statuses.includes(r.status)),
    countByStatus: async () => {
      const counts = new Map<EventRequestStatus, number>();
      rows.forEach((r) =>
        counts.set(r.status, (counts.get(r.status) ?? 0) + 1),
      );
      return counts;
    },
    listDecided: async () =>
      rows.filter((r) => r.status === 'published' || r.status === 'denied'),
    deny: never,
    resolve: never,
    ...sentAs(rows),
  };
  return store;
}

function leaderboard(full: boolean) {
  const run = {
    id: 1,
    trigger: 'job',
    kind: 'incremental' as const,
    startedAt: new Date('2026-12-01T14:00:00Z'),
    finishedAt: new Date('2026-12-01T15:00:00Z'),
    listedAt: new Date('2026-12-01T14:30:00Z'),
    eventsListed: 1,
    eventsFetched: 1,
    rsvpsStored: 1,
    failed: 0,
    requests: 1,
    lastError: undefined,
  };
  const loader = createReadOnlyLeaderboardLoader({
    store: async () => ({
      hostedEvents: async () => made.TOP_HOST_EVENTS,
      hostNames: async () => made.MEMBER_NAMES,
      medals: async () => [],
      awardedMonths: async () => new Set<string>(),
      award: never,
    }),
    snapshot: async () => ({
      hasFinishedFull: async () => full,
      lastFinishedRun: async () => (full ? run : undefined),
      lastCompleteListing: async () => (full ? run.listedAt : undefined),
    }),
    now,
  });
  return () => loader.load();
}

function photoChecks(full: boolean) {
  const people = full ? made.PHOTO_CHECK_PEOPLE : [];
  const saves = full ? made.PHOTO_CHECK_SAVES : [];
  const store: Awaited<
    ReturnType<NonNullable<DashboardPageDeps['photoChecks']>['store']>
  > = {
    rules: KNOWN_PEOPLE_RULES,
    activePeople: async () => people,
    eventsRead: async () => 1,
    peopleById: async (ids) => people.filter((p) => ids.includes(p.memberId)),
    // Any word does: no photo is served here, a drawn one takes its place.
    photoPrints: async (ids) => new Map(ids.map((id) => [id, `drawn ${id}`])),
    leftOutBy: async () => new Set([made.PHOTO_CHECK_LEFT_OUT]),
    forgetLeftOut: async () => undefined,
    savedBatches: async ({ offset, limit }) =>
      saves.map((s) => s.batch).slice(offset, offset + limit),
    savedBatch: async (id) => saves.find((s) => s.batch.id === id),
    save: never,
    undoSave: never,
    undoPerson: never,
  };
  return store;
}

/** Every read the staff pages make, answered from the fixtures. */
export function pageDeps(
  who: StaffWho,
  data: StaffData,
  cache: KeyValueCache,
): DashboardPageDeps {
  const full = data === 'usual';
  /** A store's answer, or its failure. */
  const from =
    <T>(value: () => T) =>
    async (): Promise<T> => {
      if (data === 'down') {
        throw new Error('the made-up store is not answering');
      }
      return value();
    };
  const feedback = full ? made.FEEDBACK : [];
  const recentEvents = full ? made.RECENT_EVENTS : [];
  const promoted = full ? made.PROMOTED : [];
  return {
    now,
    sessionStore: async () => new SessionStore(cache, () => now().getTime()),
    isLeadership: async () => who === 'leadership',
    audit: async () => undefined,
    snapshots: from(() => reports(full)),
    rebuild: never,
    suspensions: from(() => suspensions(full)),
    suspensionActions: {
      editDate: never,
      add: never,
      comment: never,
      review: async (input) => {
        const memberId = String(input.memberId);
        const [clash] = made.SUSPENSIONS.active.filter(
          (s) => s.memberId === memberId,
        );
        return {
          code: 'review' as const,
          review: {
            memberId,
            durationDays: 30,
            suspendedOn: '2026-12-01',
            suspendedAt: new Date('2026-12-01T00:00:00Z'),
            notes: 'Two made-up no-shows.',
            lastDay: '2026-12-30',
            memberName: made.MEMBER_NAMES.get(memberId),
            priorCount: clash ? 1 : 0,
            expectedDays: clash ? 60 : 30,
            banned: false,
            ...(clash && {
              conflict: {
                id: clash.id,
                from: '2026-12-01',
                through: clash.lastDay,
                covers: true,
              },
            }),
          },
        };
      },
    },
    bans: from(() => bans(full)),
    banActions: {
      // Records nothing: the real page asks to look at their events first.
      record: async ({ memberId }) => ({
        code: 'check-events',
        events: made.banEvents(String(memberId)),
        confirm: 'x',
      }),
      eventsOf: async () => made.banEvents('6101'),
      import: never,
      lift: never,
      uploadPhoto: never,
      // Adds nothing: the real page asks to look first, as for an account
      // that is on another ban too.
      addIdentity: async ({ value }) => ({
        code: 'identity-check',
        warnings: [
          ...(value === '6101'
            ? [{ kind: 'events' as const, events: made.banEvents('6101') }]
            : []),
          {
            kind: 'other-ban',
            ban: {
              banId: made.BANS.lifted[0].id,
              memberId: made.BANS.lifted[0].memberId,
              memberName: made.BANS.lifted[0].memberName,
              active: false,
            },
          },
        ],
        confirm: 'x',
      }),
      removeIdentity: never,
    },
    identity: from(() => ({
      listChangesPage: async () => (full ? made.IDENTITY_CHANGES : []),
      getChangeThumb: async () => undefined,
      countChangesSince: async (since) =>
        (full ? made.IDENTITY_CHANGES : []).filter((c) => c.detectedAt >= since)
          .length,
      listIdentityNames: async (subjects) =>
        new Map(
          subjects
            .filter((s) => Object.hasOwn(made.IDENTITY_NAMES, s.subjectId))
            .map((s) => [
              identityNameKey(s.platform, s.scopeId, s.subjectId),
              made.IDENTITY_NAMES[s.subjectId],
            ]),
        ),
    })),
    memberLinks: from(() => ({
      discordIdsByMeetupIds: async (ids: string[]) =>
        new Map(
          Object.entries(made.MEMBER_LINKS).filter(([id]) => ids.includes(id)),
        ),
    })),
    workspace: from(() => workspace(full)),
    noShowMarks: {
      on: async () => true,
      live: async (ids) => made.liveMarks(ids),
      decide: never,
      forgive: never,
      waiting: async () => undefined,
    },
    workspaceActions: {
      perform: never,
      sync: async () => 'synced',
      moderationLog: async () => undefined,
    },
    upcoming: async (ids) =>
      new Map(
        ids.map((id) => [
          id,
          made.UPCOMING.get(id) ?? { state: 'unavailable' as const },
        ]),
      ),
    retention: from(() => (full ? made.RETENTION : { ready: false as const })),
    // What Home and the menu show only when the site has it already.
    retentionReady: () => (full ? made.RETENTION : undefined),
    leaderboard:
      data === 'down' ? from(() => undefined as never) : leaderboard(full),
    staffNames: async () => made.STAFF_NAMES,

    eventRequests: from(() => requests(full)),
    publishRequest: never,
    findExistingEvent: never,
    hostedCounts: async (ids) =>
      new Map(
        ids
          .filter((id) => Object.hasOwn(made.HOSTED_COUNTS, id))
          .map((id) => [id, made.HOSTED_COUNTS[id]]),
      ),
    newHosts: from(() => ({
      records: full ? made.HOST_RECORDS : new Map(),
      names: made.MEMBER_NAMES,
      asOf: new Date('2026-12-01T14:30:00Z'),
    })),
    feedback: from(() => ({
      about: async (ids: string[]) =>
        feedback.filter((a) => ids.includes(a.aboutId)),
      add: never,
      askAgain: never,
    })),
    viewerMeetupId: async () => made.LEADER_MEETUP_ID,
    hostingPathOn: async () => true,
    recentEvents: from(() => recentEvents),
    newAnswers: from(() =>
      feedback
        .filter((a) => a.answeredAt >= new Date('2026-11-24T18:00:00Z'))
        .map(({ aboutId, askedId, answeredAt }) => ({
          aboutId,
          askedId,
          answeredAt,
        })),
    ),
    memberNames: async () => made.MEMBER_NAMES,
    cohostOverview: from(() => ({
      requests: async () => ({
        now: now(),
        eventsReadAt: new Date('2026-12-01T17:00:00Z'),
        rows: full ? made.COHOST_ROWS : [],
        more: false,
      }),
      details: async () => made.COHOST_DETAILS,
      lookingForCohost: async () => 2,
      steps: async () => ({
        groups: full ? made.STEP_GROUPS : [],
        asOf: new Date('2026-12-01T14:30:00Z'),
      }),
    })),

    promotedHosts: from(() => ({
      list: async () => promoted,
      get: async (id: string) => promoted.find((p) => p.meetupMemberId === id),
      history: async (id: string) =>
        made.PROMOTION_HISTORY.filter((p) => p.meetupMemberId === id),
      change: never,
    })),
    promotionCandidates: from(() =>
      full
        ? made.CANDIDATES
        : { candidates: [], seen: new Map(), uncounted: 0 },
    ),
    promotionReady: () => (full ? made.CANDIDATES : undefined),
    hostPastEvents: from(() => (full ? made.PAST_EVENTS : [])),
    revokeHostSessions: never,
    hostAlert: async () => undefined,

    eventAudit: from(() => ({
      listChanges: async () => (full ? made.EVENT_CHANGES : []),
      eventHistory: async () => (full ? made.EVENT_HISTORY : undefined),
      latestRun: async () => (full ? made.AUDIT_RUN : undefined),
      unconfirmable: async () => [],
    })),
    snapshotNow: never,

    photoChecks: {
      on: async () => true,
      store: from(() => photoChecks(full)),
      membersInGroup: async (ids) =>
        new Set(ids.filter((id) => id !== made.PHOTO_CHECK_GONE)),
      photo: async () => undefined,
      moderationLog: never,
    },

    banWatchOn: async () => true,
    newMembers: {
      store: from(() => ({
        sightingsSince: async () => (full ? made.SIGHTINGS : []),
        runsSince: async () => made.NEW_MEMBER_RUNS,
        listedMemberId: async () => undefined,
        activeBans: async (ids: readonly number[]) =>
          made.BANS.active.filter((b) => ids.includes(b.id)),
      })),
      watchList: from(() => made.WATCH_LIST),
      members: from(() => new Map(Object.entries(made.NEW_MEMBER_PROFILES))),
      photo: async () => undefined,
    },

    featureFlags: from(() => ({
      get: async (key: FeatureKey) =>
        (full ? made.FLAGS : []).find((f) => f.key === key) ?? {
          key,
          stage: 'off' as const,
          percent: 0,
          version: 0,
          changedBy: null,
          changedAt: null,
        },
      set: never,
      testers: async () => (full ? made.BETA_TESTERS : []),
      addTester: never,
      removeTester: never,
    })),
    features: { forget: () => undefined },

    wrappedBackfill: {
      status: from(() => ({
        lastRun: full
          ? {
              id: 1,
              trigger: 'job',
              startedAt: new Date('2026-12-01T12:00:00Z'),
              finishedAt: new Date('2026-12-01T12:30:00Z'),
              membersTotal: 20,
              membersDone: 20,
              built: 6,
              skipped: 14,
              failed: 0,
              requests: 40,
              cursor: undefined,
            }
          : undefined,
        openRun: undefined,
        queueLength: 0,
        nextTickAt: new Date('2026-12-01T18:05:00Z'),
        entries: full ? 20 : 0,
      })),
      snapshot: from(() => ({
        lastRun: undefined,
        openRun: undefined,
        events: full ? 40 : 0,
        rsvps: full ? 400 : 0,
        pending: 0,
        failing: 0,
        hidden: 0,
        pace: { callsPerTick: 10, concurrency: 1 },
        lastTick: undefined,
        now: now(),
      })),
      runNow: never,
      refreshSnapshot: never,
      rebuildMember: never,
    },
  };
}

/** The shared Meetup login's page: a status line, and nothing to sign in with. */
function organizerDeps(data: StaffData): OrganizerLoginDeps {
  return {
    credentialStatus: async () => ({
      memberId: made.LEADER_MEETUP_ID,
      // The problem worth seeing: Meetup turned the stored login down.
      failingSince: data === 'down' ? new Date('2026-11-30T20:00:00Z') : null,
      stored: data !== 'empty',
    }),
    expectedMemberId: async () => undefined,
    createState: never,
    resolveState: async () => undefined,
    claimState: async () => false,
    buildAuthUrl: () => {
      throw new Error('the preview signs nobody in');
    },
    exchangeCode: never,
    fetchMeetupMemberId: never,
    saveRenewedCredential: never,
    audit: async () => undefined,
  };
}

const ORIGIN = 'https://example.invalid';

/** The whole staff dashboard over made-up stores. */
export function staffRouter(
  who: StaffWho,
  data: StaffData,
  cache: KeyValueCache = new SessionCache(),
  secret = randomBytes(48).toString('hex'),
): express.Router {
  const pages = pageDeps(who, data, cache);
  const organizer = organizerDeps(data);
  const menuCounts = createMenuCounts(pages);
  return createDashboardRouter({
    cache: async () => cache,
    // Asked only about the session that is due a check: its role is gone.
    checkAccess: async () => false,
    isBanned: async () => false,
    oauth: {
      buildLoginUrl: () => {
        throw new Error('the preview signs nobody in');
      },
      exchangeCode: never,
      fetchIdentity: never,
    },
    sessionSecret: secret,
    origin: ORIGIN,
    audit: async () => undefined,
    now: () => now().getTime(),
    protectedRoutes: (router) =>
      registerAllProtectedRoutes(router, { organizer, pages }),
    organizerLoginStatus: organizer.credentialStatus,
    hostingPathOn: pages.hostingPathOn,
    photoChecksOn: pages.photoChecks?.on,
    banWatchOn: pages.banWatchOn,
    homeReports: (viewer) => renderHomeReports(pages, viewer, menuCounts),
    menuCounts,
    settingsCards: (view) => renderSettingsCards(pages, view),
  });
}

/** The answer each story is about; any other fails the build. */
function expected(page: StaffPage, who: StaffWho, data: StaffData): number[] {
  if (page.visitor === 'role-lost') {
    return [403];
  }
  if (page.leadershipOnly && who === 'moderator') {
    return [403];
  }
  if (page.refusal) {
    return [422];
  }
  if (page.goneWhenEmpty && data === 'empty') {
    return [404];
  }
  // A page whose store is down says so with a 503; Home, Settings and the
  // pages that read nothing still answer.
  return data === 'down' ? [200, 503] : [200];
}

/**
 * Each Discord id the fixtures made, as the short text shown for it. Only
 * those ids: any other long number stays, and the checks fail on it.
 */
export function withStandIns(text: string): string {
  return text.replace(
    /[0-9]{17,}/g,
    (number) => made.DISCORD_STAND_INS.get(number) ?? number,
  );
}

/** The addresses of the three pictures the dashboard serves itself. */
const PICTURES =
  /src="\/dashboard\/(?:bans\/([0-9]+)\/photo|members\/new\/([0-9]+)\/photo|identity\/changes\/([0-9]+)\/thumb\/(old|new))[^"]*"/g;

/** A photo's address on the Photo checks page: a random token, no member id. */
const TOKEN_PICTURE =
  /src="\/dashboard\/photo-checks\/photo\/([A-Za-z0-9_-]{22})"/g;
/** A row's fields there: the member id and the same token. */
const TOKEN_FIELD = /value="([0-9]+)\.([A-Za-z0-9_-]{22})"/g;

/** The person's drawn picture for each token, and a fixed word for the token. */
function withoutTokens(text: string): string {
  const memberOf = new Map(
    [...text.matchAll(TOKEN_FIELD)].map((m) => [m[2], m[1]]),
  );
  return text
    .replace(TOKEN_PICTURE, (whole, token: string) => {
      const memberId = memberOf.get(token);
      return memberId === undefined ? whole : `src="${drawnPhoto(memberId)}"`;
    })
    .replace(TOKEN_FIELD, 'value="$1.storybook"');
}

/** The random key a comment form carries, so it is only ever sent once. */
const ONE_TIME_KEY = /(name="key"\s+value=")[^"]*"/g;

/**
 * One staff page as the dashboard answers it, made ready for a preview: the
 * random nonce and one-time key become a fixed word (each build is then the
 * same), pictures become drawn ones, and each made-up Discord id becomes its
 * stand-in.
 */
export async function staffPage(
  name: string,
  who: StaffWho,
  data: StaffData,
): Promise<string> {
  if (!Object.hasOwn(STAFF_PAGES, name)) {
    throw new Error(`no such staff page: ${name}`);
  }
  const page: StaffPage = STAFF_PAGES[name as StaffPageName];
  const cache = new SessionCache();
  const secret = randomBytes(48).toString('hex');
  const sid = 'preview';
  const time = now().getTime();
  const lost = page.visitor === 'role-lost';
  const roles: StaffRole[] = [who];
  await cache.set(
    sessionKey(sid),
    JSON.stringify({
      userId: who === 'leadership' ? made.LEADER : made.MODERATOR,
      username: who === 'leadership' ? 'Sample Lead' : 'Sample Mod',
      csrfToken: 'x',
      createdAt: time - 2 * ROLE_RECHECK_MS,
      roleCheckedAt: lost ? time - 2 * ROLE_RECHECK_MS : time,
      staffRoles: roles,
    }),
  );
  const app = express();
  app.use(DASHBOARD_BASE, staffRouter(who, data, cache, secret));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => {
      server.once('listening', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const reply = await fetch(
      `http://127.0.0.1:${port}${DASHBOARD_BASE}${page.path}`,
      {
        redirect: 'manual',
        headers: {
          Accept: 'text/html',
          ...(page.visitor !== 'signed-out' && {
            Cookie: `${SESSION_COOKIE}=${signSessionId(sid, secret)}`,
          }),
          ...(page.form && { Origin: ORIGIN }),
        },
        ...(page.form && {
          method: 'POST',
          body: new URLSearchParams({ _csrf: 'x', ...page.form }),
        }),
      },
    );
    if (!expected(page, who, data).includes(reply.status)) {
      throw new Error(
        `the preview's staff page ${name} (${who}, ${data}) answered ${reply.status}`,
      );
    }
    const nonce = /'nonce-([^']+)'/.exec(
      reply.headers.get('content-security-policy') ?? '',
    )?.[1];
    if (nonce === undefined) {
      throw new Error(`the preview's staff page ${name} named no nonce`);
    }
    const text = (await reply.text())
      .split(nonce)
      .join('storybook')
      .replace(ONE_TIME_KEY, '$1storybook"')
      .replace(
        PICTURES,
        (_whole, banId, newId, changeId, side) =>
          // The same person looks the same on the Banned and New members pages
          // only when they are the same number: here nobody is.
          `src="${drawnPhoto(
            String(
              banId !== undefined
                ? 6000 + Number(banId)
                : newId !== undefined
                  ? 7000 + Number(newId)
                  : 8000 + Number(changeId) * 2 + (side === 'new' ? 1 : 0),
            ),
          )}"`,
      );
    return withStandIns(withoutTokens(text));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
