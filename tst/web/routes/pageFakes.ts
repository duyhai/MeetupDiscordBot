import crypto from 'crypto';
import { vi } from 'vitest';
import {
  LeaderboardData,
  createReadOnlyLeaderboardLoader,
} from '../../../src/lib/leaderboard/leaderboard.js';
import type { LeaderboardEvent } from '../../../src/lib/leaderboard/standings.js';
import type { FeatureKey, FlagState } from '../../../src/lib/features/flags.js';
import type {
  BetaTester,
  FlagChange,
  StoredFlag,
} from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';

import type { AccountIds } from '../../../src/lib/hosts/accountIds.js';
import { ChecklistKey } from '../../../src/lib/hosts/reviewChecklist.js';

import type { BanEvents } from '../../../src/lib/bans/events.js';
import { BanIdentity, BanRow, BanState } from '../../../src/lib/bans/types.js';
import { OAuthStateRecord } from '../../../src/lib/client/oauth/state.js';
import {
  Period,
  comparePeriods,
  periodKey,
} from '../../../src/lib/reports/period.js';
import {
  HallOfFameEvent,
  HallOfFamePayload,
  MemberRef,
  NoShowCasePayload,
  NoShowPayload,
  ReportType,
} from '../../../src/lib/reports/types.js';
import {
  MemberNoShowMonth,
  Snapshot,
  SnapshotMeta,
} from '../../../src/lib/repositories/postgresReportSnapshotRepository.js';
import {
  IdentityNames,
  IdentitySubject,
  identityNameKey,
} from '../../../src/lib/helpers/identity/names.js';
import {
  IdentityChangeFilter,
  IdentityChangeListItem,
} from '../../../src/lib/repositories/postgresIdentityRepository.js';
import {
  SuspensionComment,
  SuspensionDateEdit,
  SuspensionPageRow,
  SuspensionRecordState,
  SuspensionState,
} from '../../../src/lib/repositories/postgresSuspensionRepository.js';
import { SuspensionRecord } from '../../../src/lib/repositories/types.js';
import { UpcomingEntry } from '../../../src/lib/workspace/upcoming.js';
import {
  BanActions,
  BanPageReader,
  DashboardPageDeps,
  IdentityPageReader,
  MemberLinkPageReader,
  PageRebuildResult,
  SnapshotPageReader,
  SuspensionPageReader,
  WorkspaceActions,
  WorkspacePageReader,
} from '../../../src/web/routes/dashboardPages.js';
import {
  WorkspaceActionResult,
  WorkspaceSyncCode,
} from '../../../src/lib/workspace/service.js';
import {
  OPEN_STATUSES,
  PARKED_STATUSES,
  WorkspaceEvent,
  WorkspaceMonthState,
  WorkspaceRow,
  WorkspaceStatus,
} from '../../../src/lib/workspace/types.js';
import type { LinkMeetupRouteDeps } from '../../../src/web/routes/linkMeetup.js';
import { OrganizerLoginDeps } from '../../../src/web/routes/organizerLogin.js';
import { SessionStore } from '../../../src/web/session.js';
import { FakeCache } from '../fakeCache.js';
import type { PublishOutcome } from '../../../src/lib/hosts/publishRequest.js';
import type {
  EventRequest,
  EventRequestStatus,
} from '../../../src/lib/repositories/postgresEventRequestRepository.js';
import type {
  PromotedHost,
  PromotionChange,
  PromotionEvent,
} from '../../../src/lib/repositories/postgresPromotedHostRepository.js';
import type { StaffRequestStore } from '../../../src/web/routes/hostRequests.js';
import type {
  CohortMonth,
  RetentionView,
} from '../../../src/lib/retention/retention.js';
import { memoryFeedbackStore } from '../../lib/hostingPath/feedbackFakes.js';
import type { EventAuditRequestResult } from '../../../src/lib/eventAudit/job.js';
import type {
  EventChange,
  EventSnapshot,
} from '../../../src/lib/eventAudit/types.js';
import type {
  ChangeFilter,
  EventAuditRun,
  EventHistory,
  EventState,
} from '../../../src/lib/repositories/postgresEventAuditRepository.js';

export const PAGE_NOW = new Date('2026-10-05T16:15:00Z');
export const SEPT: Period = { year: 2026, month: 9 };

/** A stored row: its meta and its payload. */
export interface SeedRow {
  meta: SnapshotMeta;
  payload: unknown;
}

let seedIds = 0;

export function seedRow(
  reportType: ReportType,
  period: Period,
  payload: unknown,
  meta: Partial<SnapshotMeta> = {},
): SeedRow {
  seedIds += 1;
  return {
    meta: {
      id: seedIds,
      reportType,
      period,
      builtAt: new Date('2026-10-01T15:00:00Z'),
      builtBy: 'job',
      sourceComplete: true,
      summary: (payload as { summary?: unknown } | null)?.summary ?? null,
      attendance: null,
      ...meta,
    },
    payload,
  };
}

const samePeriod = (a: Period, b: Period) =>
  a.year === b.year && a.month === b.month;

/** An in-memory SnapshotPageReader over seeded rows; every method is a vi.fn. */
export function fakeSnapshots(
  rows: SeedRow[],
  memberMonths: MemberNoShowMonth[] = [],
) {
  const find = (type: ReportType, period: Period) =>
    rows.find(
      (r) => r.meta.reportType === type && samePeriod(r.meta.period, period),
    );
  const newestFirst = (type: ReportType) =>
    rows
      .filter((r) => r.meta.reportType === type)
      .sort((a, b) => comparePeriods(b.meta.period, a.meta.period));
  return {
    getCurrent: vi.fn(
      async (
        type: ReportType,
        period: Period,
      ): Promise<Snapshot | undefined> => {
        const row = find(type, period);
        return row ? { ...row.meta, payload: row.payload } : undefined;
      },
    ),
    getCurrentMeta: vi.fn(
      async (
        type: ReportType,
        period: Period,
      ): Promise<SnapshotMeta | undefined> => find(type, period)?.meta,
    ),
    listSummaries: vi.fn(
      async (
        type: ReportType,
        options: { limit?: number; before?: Period } = {},
      ): Promise<SnapshotMeta[]> =>
        newestFirst(type)
          .filter(
            (r) =>
              options.before === undefined ||
              comparePeriods(r.meta.period, options.before) < 0,
          )
          .slice(0, options.limit ?? 50)
          .map((r) => r.meta),
    ),
    listSummarySeries: vi.fn(
      async (
        type: ReportType,
        options: { months?: number } = {},
      ): Promise<SnapshotMeta[]> =>
        newestFirst(type)
          .slice(0, options.months ?? 24)
          .reverse()
          .map((r) => r.meta),
    ),
    listMemberNoShowMonths: vi.fn(
      async (
        _memberId: string,
        _options: { offset?: number; limit?: number } = {},
      ): Promise<MemberNoShowMonth[]> => memberMonths,
    ),
  } satisfies SnapshotPageReader;
}

const meetupMember = (i: number, name = `Host ${i}`): MemberRef => ({
  id: String(1000 + i),
  name,
  memberUrl: `https://www.meetup.com/members/${1000 + i}/`,
});

const hofEvent = (
  id: string,
  title: string,
  eventUrl: string,
  hosts: MemberRef[],
): HallOfFameEvent => ({
  id,
  title,
  eventUrl,
  dateTime: '2026-09-04T02:00:00.000Z',
  maxTickets: 10,
  attendance: 7,
  eventHosts: hosts.map((member) => ({ member })),
});

export const REAL_EVENT_URL = 'https://www.meetup.com/1-5genasians/events/9/';

/**
 * September 2026 with 60 hosts. Host 0 has a hostile name and memberUrl, is
 * new, and hosts a hostile event and a real one (co-hosted by Host 1).
 */
export function hofPayload(
  overrides: Partial<HallOfFamePayload> = {},
): HallOfFamePayload {
  const host0: MemberRef = {
    ...meetupMember(0, '<script>alert(1)</script>\u202e'),
    memberUrl: 'https://evil.example/',
  };
  const host1 = meetupMember(1);
  const hosts: HallOfFamePayload['hosts'] = [
    {
      host: host0,
      isNew: true,
      events: [
        hofEvent('1', '"><img src=x onerror=alert(1)>', 'javascript:alert(1)', [
          host0,
        ]),
        hofEvent('9', 'Board games', REAL_EVENT_URL, [host0, host1]),
      ],
    },
  ];
  for (let i = 1; i < 60; i += 1) {
    const host = i === 1 ? host1 : meetupMember(i);
    hosts.push({
      host,
      isNew: false,
      events: [
        hofEvent(
          String(100 + i),
          `Event ${i}`,
          `https://www.meetup.com/1-5genasians/events/${100 + i}/`,
          [host],
        ),
      ],
    });
  }
  return {
    version: 1,
    reportType: 'hall_of_fame',
    period: periodKey(SEPT),
    asOf: '2026-10-01T07:00:00.000Z',
    summary: { events: 61, hosts: 60, newHosts: 1 },
    totalEvents: 61,
    hosts,
    ...overrides,
  };
}

const noShowEvent = (i: number, title = `Event ${i}`) => ({
  id: String(500 + i),
  title,
  eventUrl: `https://www.meetup.com/1-5genasians/events/${500 + i}/`,
  dateTime: '2026-09-04T02:00:00.000Z',
});

/** One no-show case for member 2000+i; a warning unless `classification` says otherwise. */
export function noShowCase(
  i: number,
  overrides: Partial<NoShowCasePayload> = {},
): NoShowCasePayload {
  return {
    member: meetupMember(1000 + i, `Member ${i}`),
    classification: 'warning',
    counted: [noShowEvent(i)],
    since: { day: '2025-10-01', reason: 'twelve-months' },
    priorSuspensions: 0,
    recommendedDays: 30,
    hostedPastEvent: false,
    ...overrides,
  };
}

/**
 * September 2026 no-show report. Case 0 has a hostile name and memberUrl and
 * a hostile event title and URL; case 1 is a suspension candidate.
 */
export function noShowPayload(
  overrides: Partial<NoShowPayload> = {},
): NoShowPayload {
  const hostile: NoShowCasePayload = noShowCase(0, {
    member: {
      ...meetupMember(1000, '<script>alert(1)</script>\u202e'),
      memberUrl: 'https://evil.example/',
    },
    counted: [
      {
        ...noShowEvent(0, '"><img src=x onerror=alert(1)>'),
        eventUrl: 'javascript:alert(1)',
      },
      noShowEvent(99, 'Board games'),
    ],
  });
  return {
    version: 1,
    reportType: 'no_show',
    period: periodKey(SEPT),
    asOf: '2026-10-01T07:00:00.000Z',
    summary: {
      noShows: 3,
      members: 2,
      warnings: 1,
      suspensionCandidates: 1,
      cleared: 1,
      departed: 1,
    },
    attendance: { pastEventsWithRsvps: 6, eventsWithNoShow: 2, noShows: 3 },
    cases: [
      hostile,
      noShowCase(1, {
        classification: 'suspension',
        since: { day: '2026-03-02', reason: 'last-suspension' },
        priorSuspensions: 1,
        recommendedDays: 60,
        hostedPastEvent: true,
      }),
    ],
    cleared: [
      {
        member: meetupMember(3000, 'Cleared One'),
        lastSuspendedDay: '2026-08-01',
      },
    ],
    departed: [meetupMember(4000, 'Gone One')],
    ...overrides,
  };
}

let suspensionIds = 0;

/** One suspension page row: a live September 1 30-day record unless overridden. */
export function suspensionRow(
  overrides: Partial<SuspensionPageRow> = {},
): SuspensionPageRow {
  suspensionIds += 1;
  return {
    id: suspensionIds,
    memberId: String(7000 + suspensionIds),
    memberName: `Suspended ${suspensionIds}`,
    suspendedAt: new Date('2026-09-01T00:00:00Z'),
    durationDays: 30,
    notes: null,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    lastDay: '2026-09-30',
    voidedAt: null,
    voidedBy: null,
    voidReason: null,
    linkedName: null,
    linkedDiscordId: null,
    dateEstimated: false,
    ...overrides,
  };
}

/** One suspension record with its void state: a live September 1 30-day record unless overridden. */
export function suspensionRecord(
  overrides: Partial<SuspensionRecordState> = {},
): SuspensionRecordState {
  suspensionIds += 1;
  return {
    id: suspensionIds,
    memberId: String(7000 + suspensionIds),
    memberName: `Suspended ${suspensionIds}`,
    suspendedAt: new Date('2026-09-01T00:00:00Z'),
    durationDays: 30,
    notes: null,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    voidedAt: null,
    voidedBy: null,
    voidReason: null,
    ...overrides,
  };
}

/**
 * An in-memory SuspensionPageReader: rows per tab, sliced by offset/limit
 * like the repository. `records` back listByMemberIds (live only, like the
 * repository) and listByIds (voided included).
 */
export function fakeSuspensions(
  rows: Partial<Record<SuspensionState, SuspensionPageRow[]>> = {},
  byMonth: { month: string; count: number }[] = [],
  records: SuspensionRecordState[] = [],
  dateEdits: SuspensionDateEdit[] = [],
  undated = 0,
  comments: SuspensionComment[] = [],
) {
  const tab = (state: SuspensionState) => rows[state] ?? [];
  return {
    listDateEdits: vi.fn(
      async (ids: number[]): Promise<Map<number, SuspensionDateEdit[]>> => {
        const out = new Map<number, SuspensionDateEdit[]>();
        for (const e of dateEdits.filter((d) => ids.includes(d.recordId))) {
          out.set(e.recordId, [...(out.get(e.recordId) ?? []), e]);
        }
        return out;
      },
    ),
    listComments: vi.fn(
      async (ids: number[]): Promise<Map<number, SuspensionComment[]>> => {
        const out = new Map<number, SuspensionComment[]>();
        for (const c of comments.filter((x) => ids.includes(x.recordId))) {
          out.set(c.recordId, [...(out.get(c.recordId) ?? []), c]);
        }
        return out;
      },
    ),
    listByMemberIds: vi.fn(
      async (memberIds: string[], before?: Date): Promise<SuspensionRecord[]> =>
        records
          .filter(
            (r) =>
              r.voidedAt === null &&
              memberIds.includes(r.memberId) &&
              (before === undefined || r.suspendedAt < before),
          )
          .map(
            ({ voidedAt: _a, voidedBy: _b, voidReason: _c, ...live }) => live,
          ),
    ),
    listByIds: vi.fn(async (ids: number[]): Promise<SuspensionRecordState[]> =>
      records.filter((r) => ids.includes(r.id)),
    ),
    listPage: vi.fn(
      async (options: {
        state: SuspensionState;
        today: string;
        offset: number;
        limit: number;
      }): Promise<SuspensionPageRow[]> =>
        tab(options.state).slice(
          options.offset,
          options.offset + Math.min(50, options.limit),
        ),
    ),
    countEndingBy: vi.fn(
      async (
        _today: string,
        _until: string,
      ): Promise<{ count: number; first: string | undefined }> => ({
        count: 0,
        first: undefined,
      }),
    ),
    countByState: vi.fn(
      async (_today: string): Promise<Record<SuspensionState, number>> => ({
        active: tab('active').length,
        past: tab('past').length,
        voided: tab('voided').length,
      }),
    ),
    countByMonth: vi.fn(
      async (from: Date): Promise<{ month: string; count: number }[]> =>
        byMonth.filter((m) => m.month >= from.toISOString().slice(0, 7)),
    ),
    countUndated: vi.fn(async (): Promise<number> => undated),
  } satisfies SuspensionPageReader;
}

/** A real 1x1 PNG. */
export const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
/** A JPEG/JFIF header. */
export const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
]);
/** A RIFF/WEBP header. */
export const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'latin1'),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 ', 'latin1'),
  Buffer.alloc(8, 1),
]);

export const DISCORD_SUBJECT = '123456789012345678';

let banIds = 0;

/** One active ban: dated, recorded by DISCORD_SUBJECT, no photo, unless overridden. */
export function banRow(overrides: Partial<BanRow> = {}): BanRow {
  banIds += 1;
  return {
    id: banIds,
    memberId: String(9000 + banIds),
    memberName: `Banned ${banIds}`,
    bannedOn: '2026-09-15',
    notes: '',
    recordedBy: DISCORD_SUBJECT,
    createdAt: new Date('2026-09-15T17:00:00Z'),
    hasPhoto: false,
    photoSource: null,
    photoUpdatedAt: null,
    photoUpdatedBy: null,
    liftedAt: null,
    liftedBy: null,
    liftReason: null,
    ...overrides,
  };
}

/**
 * An in-memory BanPageReader: rows per state, sliced by offset/limit like
 * the repository; `photos` maps a ban id to its bytes; `identities` are the
 * other accounts and names, each on its banId.
 */
export function fakeBans(
  rows: Partial<Record<BanState, BanRow[]>> = {},
  photos: Record<number, Buffer> = {},
  identities: BanIdentity[] = [],
) {
  const tab = (state: BanState) => rows[state] ?? [];
  return {
    listPage: vi.fn(
      async (options: {
        state: BanState;
        offset: number;
        limit: number;
      }): Promise<BanRow[]> =>
        tab(options.state).slice(
          options.offset,
          options.offset + Math.min(50, options.limit),
        ),
    ),
    placeOf: vi.fn(async (id: number) => {
      for (const state of ['active', 'lifted'] as const) {
        const index = tab(state).findIndex((row) => row.id === id);
        if (index >= 0) {
          return { state, index };
        }
      }
      return undefined;
    }),
    countByState: vi.fn(async (): Promise<Record<BanState, number>> => ({
      active: tab('active').length,
      lifted: tab('lifted').length,
    })),
    getPhoto: vi.fn(
      async (id: number): Promise<Buffer | undefined> => photos[id],
    ),
    activeMemberIds: vi.fn(
      async (memberIds: string[]): Promise<Set<string>> =>
        new Set(
          tab('active')
            .map((r) => r.memberId)
            .filter((id) => memberIds.includes(id)),
        ),
    ),
    bannedAmong: vi.fn(
      async ({ meetupIds }: AccountIds): Promise<AccountIds> => ({
        meetupIds: tab('active')
          .map((r) => r.memberId)
          .filter((id) => meetupIds.includes(id)),
        discordIds: [],
      }),
    ),
    identitiesOf: vi.fn(
      async (banIds: number[]): Promise<Map<number, BanIdentity[]>> => {
        const byBan = new Map<number, BanIdentity[]>();
        identities
          .filter((i) => banIds.includes(i.banId))
          .forEach((i) =>
            byBan.set(i.banId, [...(byBan.get(i.banId) ?? []), i]),
          );
        return byBan;
      },
    ),
  } satisfies BanPageReader;
}

let banIdentityIds = 0;

/** One added account or name: a Meetup id added by DISCORD_SUBJECT unless overridden. */
export function banIdentity(overrides: Partial<BanIdentity> = {}): BanIdentity {
  banIdentityIds += 1;
  return {
    id: banIdentityIds,
    banId: 1,
    kind: 'meetup',
    value: '1044',
    addedBy: DISCORD_SUBJECT,
    createdAt: new Date('2026-09-20T17:00:00Z'),
    ...overrides,
  };
}

let changeIds = 0;

/** One identity change list row: a Discord nickname change unless overridden. */
export function identityChange(
  overrides: Partial<IdentityChangeListItem> = {},
): IdentityChangeListItem {
  changeIds += 1;
  return {
    id: String(changeIds),
    platform: 'discord',
    scopeId: 'guild',
    subjectId: DISCORD_SUBJECT,
    field: 'nickname',
    oldValue: 'Old Nick',
    newValue: 'New Nick',
    detectedAt: new Date('2026-10-02T17:00:00Z'),
    source: 'sweep',
    hasOldThumb: false,
    hasNewThumb: false,
    ...overrides,
  };
}

/**
 * An in-memory IdentityPageReader. `rows` are returned as listChangesPage's
 * answer (sliced to the limit); `thumbs` maps `${id}:${side}` to bytes.
 */
export function fakeIdentity(
  rows: IdentityChangeListItem[] = [],
  thumbs: Record<string, Buffer> = {},
  names: Record<string, string> = {},
) {
  return {
    listChangesPage: vi.fn(
      async (filter: IdentityChangeFilter): Promise<IdentityChangeListItem[]> =>
        rows.slice(0, Math.min(50, filter.limit ?? 50)),
    ),
    getChangeThumb: vi.fn(
      async (id: string, side: 'old' | 'new'): Promise<Buffer | undefined> =>
        thumbs[`${id}:${side}`],
    ),
    countChangesSince: vi.fn(async (_since: Date): Promise<number> => 0),
    listIdentityNames: vi.fn(
      async (subjects: IdentitySubject[]): Promise<IdentityNames> => {
        const out: IdentityNames = new Map();
        subjects.forEach((s) => {
          const name = names[s.subjectId];
          if (name !== undefined) {
            out.set(identityNameKey(s.platform, s.scopeId, s.subjectId), name);
          }
        });
        return out;
      },
    ),
  } satisfies IdentityPageReader;
}

/**
 * A MemberLinkPageReader over a fixed meetup id -> discord id table. The
 * stored discord id is returned as is, valid or not, like the repository.
 */
export function fakeMemberLinks(links: Record<string, string> = {}) {
  return {
    discordIdsByMeetupIds: vi.fn(
      async (ids: string[]): Promise<Map<string, string>> =>
        new Map(
          ids
            .filter((id) => Object.hasOwn(links, id))
            .map((id): [string, string] => [id, links[id]]),
        ),
    ),
  } satisfies MemberLinkPageReader;
}

/** One workspace row: September's suspension case for member 123456, new, version 1, unless overridden. */
export function workspaceRow(
  overrides: Partial<WorkspaceRow> = {},
): WorkspaceRow {
  return {
    id: 1,
    period: SEPT,
    memberId: '123456',
    memberName: 'Test Member',
    classification: 'suspension',
    status: 'new',
    notes: '',
    suspensionRecordId: null,
    inLatestSnapshot: true,
    version: 1,
    updatedAt: new Date('2026-10-01T16:00:00Z'),
    updatedBy: 'sync',
    ...overrides,
  };
}

export interface WorkspaceSeed {
  rows: WorkspaceRow[];
  months: WorkspaceMonthState[];
  events: WorkspaceEvent[];
}

/** The default workspace seed: one September row and September's month state. */
export const WORKSPACE_SEED = (): WorkspaceSeed => ({
  rows: [workspaceRow()],
  months: [
    {
      period: SEPT,
      snapshotId: 1,
      snapshotBuiltAt: new Date('2026-10-01T15:00:00Z'),
      syncedAt: new Date('2026-10-01T16:00:00Z'),
    },
  ],
  events: [],
});

/** As the repository: in the latest report, or decided before a rebuild dropped it. */
const counted = (row: WorkspaceRow): boolean =>
  row.inLatestSnapshot ||
  ['suspended', 'voided', 'skipped'].includes(row.status);

/** listRows' first sort key: 0 to do, 1 on hold, 2 done, 3 not counted. */
const statusGroup = (row: WorkspaceRow): number => {
  if (!counted(row)) {
    return 3;
  }
  if (OPEN_STATUSES.includes(row.status)) {
    return 0;
  }
  return PARKED_STATUSES.includes(row.status) ? 1 : 2;
};

const periodMatch = (a: Period, b: Period) =>
  a.year === b.year && a.month === b.month;

/** An in-memory WorkspacePageReader backed by arrays; every method is a vi.fn. */
export function fakeWorkspace(seed: WorkspaceSeed = WORKSPACE_SEED()) {
  const inMonth = (period: Period) =>
    seed.rows.filter((r) => periodMatch(r.period, period));
  return {
    monthState: vi.fn(
      async (period: Period): Promise<WorkspaceMonthState | undefined> =>
        seed.months.find((m) => periodMatch(m.period, period)),
    ),
    listMonths: vi.fn(async (): Promise<WorkspaceMonthState[]> =>
      [...seed.months].sort((a, b) => comparePeriods(b.period, a.period)),
    ),
    listRows: vi.fn(
      async (
        period: Period,
        page: { offset: number; limit: number },
      ): Promise<WorkspaceRow[]> =>
        // As the repository: to do, then on hold, then done (a stable sort,
        // so seed order stands within each group).
        [...inMonth(period)]
          .sort((a, b) => statusGroup(a) - statusGroup(b))
          .slice(page.offset, page.offset + Math.min(50, page.limit)),
    ),
    rowPosition: vi.fn(
      async (period: Period, rowId: number): Promise<number | undefined> => {
        const ordered = [...inMonth(period)].sort(
          (a, b) => statusGroup(a) - statusGroup(b),
        );
        const index = ordered.findIndex((r) => r.id === rowId);
        return index === -1 ? undefined : index + 1;
      },
    ),
    countRows: vi.fn(
      async (period: Period): Promise<{ total: number; inLatest: number }> => ({
        total: inMonth(period).length,
        inLatest: inMonth(period).filter((r) => r.inLatestSnapshot).length,
      }),
    ),
    getRow: vi.fn(
      async (
        period: Period,
        rowId: number,
      ): Promise<WorkspaceRow | undefined> =>
        inMonth(period).find((r) => r.id === rowId),
    ),
    listRecentEvents: vi.fn(
      async (rowIds: number[]): Promise<Map<number, WorkspaceEvent[]>> => {
        const byRow = new Map<number, WorkspaceEvent[]>();
        for (const event of seed.events) {
          if (rowIds.includes(event.rowId)) {
            byRow.set(event.rowId, [...(byRow.get(event.rowId) ?? []), event]);
          }
        }
        return byRow;
      },
    ),
    statusCounts: vi.fn(
      async (
        periods: Period[],
      ): Promise<Map<string, Partial<Record<WorkspaceStatus, number>>>> => {
        const counts = new Map<
          string,
          Partial<Record<WorkspaceStatus, number>>
        >();
        for (const period of periods) {
          for (const row of inMonth(period).filter(counted)) {
            const key = periodKey(period);
            const month = counts.get(key) ?? {};
            month[row.status] = (month[row.status] ?? 0) + 1;
            counts.set(key, month);
          }
        }
        return counts;
      },
    ),
    linkedRecordIds: vi.fn(
      async (ids: number[]): Promise<Set<number>> =>
        new Set(
          seed.rows
            .map((r) => r.suspensionRecordId)
            .filter((id): id is number => id !== null && ids.includes(id)),
        ),
    ),
    statusesByMember: vi.fn(
      async (
        period: Period,
        memberIds: string[],
      ): Promise<Map<string, WorkspaceStatus>> =>
        new Map(
          inMonth(period)
            .filter((r) => memberIds.includes(r.memberId))
            .map((r) => [r.memberId, r.status]),
        ),
    ),
    statusesForMember: vi.fn(
      async (memberId: string): Promise<Map<string, WorkspaceStatus>> =>
        new Map(
          seed.rows
            .filter((r) => r.memberId === memberId)
            .sort((a, b) => comparePeriods(b.period, a.period))
            .map((r) => [periodKey(r.period), r.status]),
        ),
    ),
  } satisfies WorkspacePageReader;
}

/** Workspace actions that always succeed: perform answers done, sync answers synced. */
export function fakeWorkspaceActions() {
  return {
    perform: vi.fn(async (): Promise<WorkspaceActionResult> => ({
      code: 'done',
    })),
    sync: vi.fn(async (): Promise<WorkspaceSyncCode> => 'synced'),
    moderationLog: vi.fn(async (): Promise<unknown> => true),
  } satisfies WorkspaceActions;
}

/** BanActions whose methods resolve their success codes. */
export function fakeBanActions() {
  return {
    record: vi.fn(
      async (_input: unknown): ReturnType<BanActions['record']> => ({
        code: 'recorded',
      }),
    ),
    eventsOf: vi.fn(
      async (_accounts: unknown, _time?: unknown): Promise<BanEvents> => ({
        known: true,
        feesKnown: true,
        events: [],
      }),
    ),
    import: vi.fn(async (_input: unknown) => ({
      code: 'imported' as const,
      count: 1,
    })),
    lift: vi.fn(async (_input: unknown) => ({ code: 'lifted' as const })),
    uploadPhoto: vi.fn(async (_input: unknown) => ({
      code: 'photo-saved' as const,
    })),
    addIdentity: vi.fn(
      async (_input: unknown): ReturnType<BanActions['addIdentity']> => ({
        code: 'identity-added',
      }),
    ),
    removeIdentity: vi.fn(
      async (_input: unknown): ReturnType<BanActions['removeIdentity']> => ({
        code: 'identity-removed',
      }),
    ),
  } satisfies BanActions;
}

/** An event request row for the staff queue. */
export function eventRequestRow(
  over: Partial<EventRequest> = {},
): EventRequest {
  return {
    id: '1',
    source: 'web',
    discordPost: null,
    meetupMemberId: '4242',
    discordUserId: null,
    hostName: 'Hana',
    tier: 'regular',
    kind: 'fresh',
    sourceEventId: null,
    title: 'Board game night',
    description: 'desc',
    startLocal: '2026-11-20T19:00',
    duration: 'PT2H',
    rsvpLimit: 12,
    guestLimit: 1,
    featuredPhotoId: null,
    venueId: null,
    howToFindUs: null,
    status: 'pending',
    denyReason: null,
    failure: null,
    decidedBy: null,
    decidedAt: null,
    meetupEventId: null,
    eventUrl: null,
    version: 1,
    createdAt: PAGE_NOW,
    updatedAt: PAGE_NOW,
    ...over,
  };
}

/**
 * The promoted-hosts store in memory, with Postgres's compare-and-set: a
 * change at a version the row is not at is stale.
 */
export function fakePromotedHosts(rows: PromotedHost[] = []) {
  const events: PromotionEvent[] = [];
  return {
    rows,
    events,
    list: vi.fn(async () => [...rows]),
    get: vi.fn(async (id: string) => rows.find((r) => r.meetupMemberId === id)),
    history: vi.fn(async (id: string) =>
      events.filter((e) => e.meetupMemberId === id).reverse(),
    ),
    change: vi.fn(
      async (
        action: 'promote' | 'demote',
        id: string,
        seenVersion: number,
        actor: string,
        reason: string,
      ): Promise<PromotionChange> => {
        const current = rows.find((r) => r.meetupMemberId === id);
        if (current === undefined && action === 'demote') {
          return { code: 'never-promoted' };
        }
        if ((current?.version ?? 0) !== seenVersion) {
          return { code: 'stale' };
        }
        if (
          current !== undefined &&
          current.active === (action === 'promote')
        ) {
          return { code: 'unchanged' };
        }
        const row: PromotedHost = {
          meetupMemberId: id,
          active: action === 'promote',
          reason,
          changedBy: actor,
          changedAt: PAGE_NOW,
          version: seenVersion + 1,
        };
        if (current) {
          rows.splice(rows.indexOf(current), 1, row);
        } else {
          rows.push(row);
        }
        events.push({
          meetupMemberId: id,
          action,
          reason,
          actorDiscordId: actor,
          version: row.version,
          at: PAGE_NOW,
        });
        return { code: 'changed', row };
      },
    ),
  };
}

/** The feature flags and beta list in memory, with Postgres's compare-and-set. */
export function fakeFeatureFlags(
  first?: Partial<StoredFlag>,
  testers: BetaTester[] = [],
) {
  let flag: StoredFlag = {
    key: 'hosting-path',
    stage: 'off',
    percent: 0,
    version: 0,
    changedBy: null,
    changedAt: null,
    ...first,
  };
  return {
    list: testers,
    get: vi.fn(async (key: FeatureKey) => ({ ...flag, key })),
    set: vi.fn(
      async (
        key: FeatureKey,
        next: FlagState,
        seenVersion: number,
        actor: string,
      ): Promise<FlagChange> => {
        if (flag.version !== seenVersion) {
          return { code: 'stale' };
        }
        if (flag.stage === next.stage && flag.percent === next.percent) {
          return { code: 'unchanged' };
        }
        flag = {
          key,
          ...next,
          version: seenVersion + 1,
          changedBy: actor,
          changedAt: PAGE_NOW,
        };
        return { code: 'changed', flag };
      },
    ),
    testers: vi.fn(async () => [...testers]),
    addTester: vi.fn(async (id: string, actor: string) => {
      if (testers.some((t) => t.meetupMemberId === id)) {
        return false;
      }
      testers.push({ meetupMemberId: id, addedBy: actor, addedAt: PAGE_NOW });
      return true;
    }),
    removeTester: vi.fn(async (id: string, _actor: string) => {
      const at = testers.findIndex((t) => t.meetupMemberId === id);
      if (at < 0) {
        return false;
      }
      testers.splice(at, 1);
      return true;
    }),
  };
}

/** The queue's store over fixed rows; deny and resolve change a row at its version, as Postgres does. */
/** The New hosts reads, switched on and empty: the page answers 200 with nobody on it. */
export function emptyNewHostsDeps(now: () => Date = () => PAGE_NOW) {
  return {
    recentEvents: async () => [],
    newHosts: async () => ({
      records: new Map<string, never>(),
      names: new Map<string, string>(),
      asOf: now(),
    }),
    feedback: async () => memoryFeedbackStore(new Date(0)).store,
    hostingPathOn: async () => true,
    // A made-up Meetup id of the viewer's own.
    viewerMeetupId: async () => '1010',
    // The Co-hosting page, behind the same feature: read, and nobody on it.
    cohostOverview: async () => ({
      requests: async () => ({
        now: now(),
        eventsReadAt: now(),
        rows: [],
        more: false,
      }),
      details: async () => new Map<string, never>(),
      lookingForCohost: async () => 0,
      steps: async () => ({ groups: [], asOf: now() }),
    }),
  };
}

/** What the New members page reads, for tests: rows, runs, bans and pictures by id. */
export interface NewMemberSample {
  runs?: { day: string; stored: number; skipped: number }[];
  /** Numbered 1, 2, 3 in this order: a picture's address has that number. */
  sightings?: { memberId: string; name: string; firstSeenOn: string }[];
  bans?: {
    id: number;
    memberId: string;
    memberName: string;
    hasPhoto: boolean;
    /** Lifted since the watch list was read. */
    lifted?: boolean;
    otherNames?: string[];
    otherMeetupIds?: string[];
  }[];
  /** Stored baselines. Someone without one shows the name from their sighting. */
  members?: Record<string, { name: string | null; hasPhoto: boolean }>;
  photos?: Record<string, Buffer>;
}

/** The New members reads over made-up rows, as the real queries answer. */
export function fakeNewMembers(sample: NewMemberSample = {}) {
  const sightings = (sample.sightings ?? []).map((s, i) => ({
    id: i + 1,
    ...s,
  }));
  const bans = sample.bans ?? [];
  const store = {
    sightingsSince: vi.fn(async (day: string) =>
      sightings
        .filter((s) => s.firstSeenOn >= day)
        .sort((a, b) => b.firstSeenOn.localeCompare(a.firstSeenOn)),
    ),
    runsSince: vi.fn(async (day: string) =>
      (sample.runs ?? [])
        .filter((r) => r.day >= day)
        .sort((a, b) => a.day.localeCompare(b.day)),
    ),
    listedMemberId: vi.fn(
      async (id: number, day: string) =>
        sightings.find((s) => s.id === id && s.firstSeenOn >= day)?.memberId,
    ),
    activeBans: vi.fn(async (ids: readonly number[]) =>
      bans.filter((b) => !b.lifted && ids.includes(b.id)),
    ),
  };
  return {
    store: vi.fn(async () => store),
    watchList: vi.fn(async () =>
      bans.map((b) => ({
        banId: b.id,
        meetupIds: [b.memberId, ...(b.otherMeetupIds ?? [])],
        discordIds: [],
        names: [b.memberName, ...(b.otherNames ?? [])],
      })),
    ),
    members: vi.fn(
      async (ids: readonly string[]) =>
        new Map(
          Object.entries(sample.members ?? {}).filter(([id]) =>
            ids.includes(id),
          ),
        ),
    ),
    photo: vi.fn(
      async (id: string): Promise<Buffer | undefined> => sample.photos?.[id],
    ),
    reads: store,
  };
}

export function fakeEventRequests(rows: EventRequest[] = [eventRequestRow()]) {
  return {
    get: vi.fn(async (id: string) => rows.find((r) => r.id === id)),
    /** Tests set this to show checklists; absent by default, as a store without them. */
    reviewChecklists: undefined as
      ((ids: string[]) => Promise<Map<string, ChecklistKey[]>>) | undefined,
    meetupIdsOf: vi.fn(async (discordUserId: string) => [
      ...new Set(
        rows
          .filter((r) => r.discordUserId === discordUserId)
          .map((r) => r.meetupMemberId),
      ),
    ]),
    listByStatus: vi.fn(
      async (statuses: string[], _limit?: number, order?: string) => {
        const found = rows.filter((r) => statuses.includes(r.status));
        return order === 'newest' ? found.slice().reverse() : found;
      },
    ),
    countByStatus: vi.fn(async () => {
      const counts = new Map<EventRequestStatus, number>();
      for (const r of rows) {
        counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
      }
      return counts;
    }),
    listDecided: vi.fn(async () =>
      rows.filter((r) => r.status === 'published' || r.status === 'denied'),
    ),
    deny: vi.fn(
      async (
        id: string,
        version: number,
        actor: string,
        reason: string,
        _options?: { lockTimeoutMs?: number },
      ) => {
        const row = rows.find((r) => r.id === id);
        const deniable =
          row?.status === 'pending' ||
          (row?.status === 'failed' && row.meetupEventId === null);
        if (!row || row.version !== version || !deniable) {
          return undefined;
        }
        Object.assign(row, {
          status: 'denied',
          denyReason: reason,
          decidedBy: actor,
          version: row.version + 1,
        });
        return { ...row };
      },
    ),
    resolve: vi.fn(async (id: string, version: number, actor: string) => {
      const row = rows.find((r) => r.id === id);
      if (
        !row ||
        row.version !== version ||
        row.status !== 'failed' ||
        row.meetupEventId === null
      ) {
        return undefined;
      }
      Object.assign(row, {
        status: 'published',
        failure: null,
        decidedBy: actor,
        version: row.version + 1,
      });
      return { ...row };
    }),
  } satisfies StaffRequestStore;
}

/** The default seed: a September 2026 Hall of Fame row. */
export const SEED: SeedRow[] = [seedRow('hall_of_fame', SEPT, hofPayload())];

/** Page deps for route tests and the access matrix. Later tasks add fixture-backed fakes. */
const EVENT_URL_1 = 'https://www.meetup.com/g/events/311000001/';
const EVENT_START = new Date('2026-12-06T03:00:00Z');

export function eventChangeRow(
  overrides: Partial<EventChange> = {},
): EventChange {
  return {
    id: 1,
    runId: 1,
    eventId: '311000001',
    detectedAt: new Date('2026-10-05T15:05:00Z'),
    kind: 'deleted',
    oldValue: {
      status: 'ACTIVE',
      startAt: EVENT_START.toISOString(),
      rsvpYes: 23,
    },
    newValue: null,
    title: 'Board games',
    startAt: EVENT_START,
    eventUrl: EVENT_URL_1,
    hosts: [{ id: '4242', name: 'Hana' }],
    rsvpYes: 23,
    waitlist: 2,
    actor: null,
    alertedAt: null,
    ...overrides,
  };
}

export function eventSnapshotRow(
  overrides: Partial<EventSnapshot> = {},
): EventSnapshot {
  return {
    id: 1,
    runId: 1,
    eventId: '311000001',
    takenAt: new Date('2026-10-05T15:00:00Z'),
    title: 'Board games',
    status: 'ACTIVE',
    startAt: EVENT_START,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    duration: 'PT2H',
    eventUrl: EVENT_URL_1,
    venueId: '27',
    photoId: null,
    hosts: [{ id: '4242', name: 'Hana' }],
    rsvpYes: 23,
    waitlist: 2,
    rsvpsClosed: false,
    lastEditedAt: null,
    ...overrides,
  };
}

/** One event with two snapshots and a host change. */
export function eventHistoryFixture(): EventHistory {
  const latest = eventSnapshotRow({
    id: 2,
    runId: 2,
    takenAt: new Date('2026-10-05T16:00:00Z'),
    hosts: [{ id: '5151', name: 'Ken' }],
  });
  return {
    state: {
      eventId: '311000001',
      latest,
      firstSeenAt: new Date('2026-10-05T15:00:00Z'),
      lastSeenAt: new Date('2026-10-05T16:00:00Z'),
      deletedAt: null,
      unconfirmedRuns: 0,
    },
    changes: [
      eventChangeRow({
        id: 3,
        runId: 2,
        kind: 'host_changed',
        oldValue: { hosts: [{ id: '4242', name: 'Hana' }] },
        newValue: { hosts: [{ id: '5151', name: 'Ken' }] },
        hosts: [
          { id: '4242', name: 'Hana' },
          { id: '5151', name: 'Ken' },
        ],
        detectedAt: new Date('2026-10-05T16:00:05Z'),
      }),
    ],
    snapshots: [latest, eventSnapshotRow()],
  };
}

export function eventAuditRunRow(
  overrides: Partial<EventAuditRun> = {},
): EventAuditRun {
  return {
    id: 2,
    startedAt: new Date('2026-10-05T16:00:00Z'),
    finishedAt: new Date('2026-10-05T16:00:05Z'),
    requestedBy: 'job',
    listed: 42,
    confirmed: 0,
    changes: 1,
    outcome: 'saved',
    ...overrides,
  };
}

/** An in-memory EventAuditPageReader; every method is a vi.fn. */
export function fakeEventAudit(
  changes: EventChange[] = [],
  histories: Record<string, EventHistory> = {},
  latestRun: EventAuditRun | undefined = eventAuditRunRow(),
  unconfirmed: EventState[] = [],
) {
  return {
    unconfirmable: vi.fn(async (minRuns: number, now: Date) =>
      unconfirmed.filter(
        (s) =>
          s.unconfirmedRuns >= minRuns &&
          s.latest.startAt.getTime() > now.getTime(),
      ),
    ),
    listChanges: vi.fn(async (filter: ChangeFilter, limit: number = 50) =>
      [...changes]
        .sort((a, b) => b.id - a.id)
        .filter((c) => filter.kind === undefined || c.kind === filter.kind)
        .filter(
          (c) =>
            filter.hostId === undefined ||
            c.hosts.some((h) => h.id === filter.hostId),
        )
        .filter((c) => filter.from === undefined || c.detectedAt >= filter.from)
        .filter((c) => filter.to === undefined || c.detectedAt < filter.to)
        .filter((c) => filter.beforeId === undefined || c.id < filter.beforeId)
        .slice(0, limit),
    ),
    eventHistory: vi.fn(async (eventId: string) => histories[eventId]),
    latestRun: vi.fn(async () => latestRun),
  };
}

/** One first-event month with round numbers: 100 members unless given. */
export function cohortMonth(
  month: string,
  over: Partial<CohortMonth> = {},
): CohortMonth {
  return {
    month,
    members: 100,
    second90: 60,
    third90: 40,
    yearOn: 30,
    reached2: 70,
    reached3: 56,
    reached4: 49,
    reached5: 42,
    reached6: 38,
    reached7: 35,
    reached20: 10,
    laterThird90: 30,
    laterTwo90: 6,
    ...over,
  };
}

/** The real read-only leaderboard loader over made-up events, updated just now. */
export function leaderboardOf(
  events: LeaderboardEvent[],
  names: Record<string, string> = {},
  now: () => Date = () => PAGE_NOW,
): () => Promise<LeaderboardData> {
  const loader = createReadOnlyLeaderboardLoader({
    store: async () => ({
      hostedEvents: async () => events,
      hostNames: async () => new Map(Object.entries(names)),
      medals: async () => [],
      awardedMonths: async () => new Set<string>(),
      award: async () => {
        throw new Error('a dashboard page never awards medals');
      },
    }),
    snapshot: async () => ({
      hasFinishedFull: async () => true,
      lastFinishedRun: async () => ({
        id: 1,
        trigger: 'job',
        kind: 'incremental',
        startedAt: now(),
        finishedAt: now(),
        listedAt: now(),
        eventsListed: 1,
        eventsFetched: 1,
        rsvpsStored: 1,
        failed: 0,
        requests: 1,
        lastError: undefined,
      }),
      lastCompleteListing: async () => now(),
    }),
    now,
  });
  return () => loader.load();
}

/**
 * A snapshot finished on 2026-10-05 Pacific (PAGE_NOW): 100 first-timers
 * every month from January 2023, the same rates each month. June 2026 is
 * the latest month whose members have all had 90 days. Every month 80
 * members go dormant and 20 come back; 60 members of each finished year
 * have hosted.
 */
export function retentionView(
  over: Partial<RetentionView> = {},
): RetentionView {
  const months: string[] = [];
  for (let year = 2023; year <= 2026; year += 1) {
    for (let m = 1; m <= (year === 2026 ? 10 : 12); m += 1) {
      months.push(`${year}-${String(m).padStart(2, '0')}`);
    }
  }
  return {
    ready: true,
    updatedAt: PAGE_NOW,
    asOf: '2026-10-05',
    cohorts: months.map((month) => cohortMonth(month)),
    months: months.map((month) => ({ month, active: 350, firstTimers: 100 })),
    years: [2023, 2024, 2025, 2026].flatMap((cohort) =>
      [2023, 2024, 2025, 2026]
        .filter((year) => year >= cohort)
        .map((year) => ({
          cohort,
          year,
          members: year === cohort ? (cohort === 2026 ? 1000 : 1200) : 480,
          five: 240,
          twenty: 60,
        })),
    ),
    // Through December 2026: the months after September are not over yet
    // (or not begun) and must never be shown.
    dormancy: [...months, '2026-11', '2026-12'].map((month) => ({
      month,
      dormant: 80,
      returned: 20,
    })),
    hosts: [2023, 2024, 2025, 2026].map((cohort) => ({
      cohort,
      hosts: cohort === 2026 ? 4 : 60,
      hosted1: cohort === 2026 ? 3 : 20,
      hosted2to4: cohort === 2026 ? 1 : 20,
      hosted5to19: cohort === 2026 ? 0 : 15,
      hosted20: cohort === 2026 ? 0 : 5,
      // 7.0 months; 2026's four hosts are too few for a median to show.
      medianDays: cohort === 2026 ? 12 : 213,
    })),
    hostsOutside: 0,
    ...over,
  };
}

/** Edit date, Add suspension and Add a comment, each answering its success. */
export function fakeSuspensionActions(): DashboardPageDeps['suspensionActions'] {
  return {
    editDate: vi.fn(async () => ({ code: 'date-changed' as const })),
    review: vi.fn(async () => ({ code: 'invalid' as const })),
    add: vi.fn(async () => ({ code: 'recorded' as const, recordId: 1 })),
    comment: vi.fn(async () => ({ code: 'saved' as const })),
  };
}

export function fakePageDeps(
  overrides: Partial<DashboardPageDeps> = {},
): DashboardPageDeps {
  return {
    now: () => PAGE_NOW,
    sessionStore: () =>
      Promise.resolve(
        new SessionStore(new FakeCache(), () => PAGE_NOW.getTime()),
      ),
    isLeadership: vi.fn().mockResolvedValue(false),
    audit: vi.fn().mockResolvedValue(true),
    snapshots: async () => fakeSnapshots(SEED),
    suspensions: async () =>
      fakeSuspensions({
        active: [suspensionRow()],
        past: [
          suspensionRow({ suspendedAt: new Date('2026-08-01T00:00:00Z') }),
        ],
        voided: [
          suspensionRow({
            voidedAt: new Date('2026-09-02T17:00:00Z'),
            voidedBy: '123456789012345678',
            voidReason: 'recorded twice',
          }),
        ],
      }),
    // The access matrix asks for change 1's old thumb: a 1x1 PNG.
    identity: async () =>
      fakeIdentity([identityChange({ id: '1' })], { '1:old': PNG_1X1 }),
    // The access matrix asks for ban 1's photo: WebP bytes.
    bans: async () =>
      fakeBans(
        { active: [banRow({ id: 1, hasPhoto: true })] },
        { 1: WEBP_BYTES },
      ),
    memberLinks: async () => fakeMemberLinks(),
    workspace: async () => fakeWorkspace(),
    workspaceActions: fakeWorkspaceActions(),
    banActions: fakeBanActions(),
    suspensionActions: fakeSuspensionActions(),
    upcoming: vi.fn(
      async (_memberIds: string[]): Promise<Map<string, UpcomingEntry>> =>
        new Map(),
    ),
    rebuild: vi.fn(async (): Promise<PageRebuildResult> => ({
      status: 'started',
      done: Promise.resolve({ ok: true }),
    })),
    eventRequests: async () => fakeEventRequests(),
    findExistingEvent: vi.fn(async () => undefined),
    publishRequest: vi.fn(async (): Promise<PublishOutcome> => ({
      code: 'published',
      request: eventRequestRow({ status: 'published' }),
    })),
    promotedHosts: async () => fakePromotedHosts(),
    featureFlags: async () => fakeFeatureFlags(),
    features: { forget: vi.fn() },
    promotionCandidates: vi.fn(async () => ({
      candidates: [],
      seen: new Map(),
      uncounted: 0,
    })),
    // The access matrix opens member 123456's page: one past event.
    hostPastEvents: vi.fn(async (id: string) => [
      {
        id: '9001',
        title: 'Board games',
        dateTime: '2026-08-01T19:00:00-07:00',
        eventUrl: 'https://www.meetup.com/g/events/9001/',
        type: 'games' as const,
        counted: true,
        hosts: [{ id, name: 'A Host' }],
      },
    ]),
    revokeHostSessions: vi.fn(async () => undefined),
    hostAlert: vi.fn().mockResolvedValue(true),
    retention: vi.fn(async () => retentionView()),
    leaderboard: vi.fn(
      leaderboardOf(
        [
          {
            id: '1',
            title: 'Board games',
            status: 'PAST',
            hostIds: ['123456'],
            day: '2026-08-01',
          },
        ],
        { '123456': 'A Host' },
      ),
    ),
    // The same fake Leadership check says no, so runNow is never reached there.
    wrappedBackfill: {
      status: vi.fn(async () => ({
        lastRun: undefined,
        openRun: undefined,
        queueLength: 0,
        nextTickAt: undefined,
        entries: 0,
      })),
      runNow: vi.fn(async () => 'requested' as const),
      refreshSnapshot: vi.fn(async () => 'requested' as const),
      rebuildMember: vi.fn(async () => 'queued' as const),
      snapshot: vi.fn(async () => ({
        lastRun: undefined,
        openRun: undefined,
        events: 0,
        rsvps: 0,
        pending: 0,
        failing: 0,
        hidden: 0,
        pace: { callsPerTick: 150, concurrency: 1 },
        lastTick: undefined,
        now: new Date(),
      })),
    },
    // The access matrix opens event 311000001's history.
    eventAudit: async () =>
      fakeEventAudit([eventChangeRow()], {
        '311000001': eventHistoryFixture(),
      }),
    snapshotNow: vi.fn(
      async (): Promise<
        EventAuditRequestResult | { status: 'unavailable' }
      > => ({
        status: 'started',
        done: Promise.resolve({
          ok: true,
          listed: 1,
          confirmed: 0,
          changes: 0,
          deleted: 0,
          durationMs: 1,
        }),
      }),
    ),
    ...overrides,
  };
}

const ORGANIZER_ID = '468174923';
const MEETUP_AUTHORIZE = 'https://secure.meetup.com/oauth2/authorize';

/** An in-memory stand-in for the OAuth state store. */
function fakeStates() {
  const records = new Map<string, OAuthStateRecord>();
  const claimed = new Set<string>();
  return {
    createState: vi.fn(async (discordUserId: string, sessionHash: string) => {
      const state = crypto.randomUUID();
      records.set(state, {
        discordUserId,
        purpose: 'organizer-renew',
        sessionHash,
      });
      return state;
    }),
    resolveState: vi.fn(async (state: string) => records.get(state)),
    claimState: vi.fn(async (state: string) => {
      if (claimed.has(state)) {
        return false;
      }
      claimed.add(state);
      return true;
    }),
  };
}

/** Organizer login deps with the same default resolutions as organizerLogin.test.ts. */
export function fakeOrganizerDeps(
  overrides: Partial<OrganizerLoginDeps> = {},
): OrganizerLoginDeps {
  const states = fakeStates();
  return {
    credentialStatus: vi.fn().mockResolvedValue({
      memberId: ORGANIZER_ID,
      failingSince: null,
      stored: true,
    }),
    expectedMemberId: vi.fn().mockResolvedValue(ORGANIZER_ID),
    createState: states.createState,
    resolveState: states.resolveState,
    claimState: states.claimState,
    buildAuthUrl: vi.fn(
      (state: string) => `${MEETUP_AUTHORIZE}?state=${state}&client_id=k`,
    ),
    exchangeCode: vi.fn().mockResolvedValue({
      accessToken: 'fake-access',
      refreshToken: 'fake-refresh',
      expiresAt: PAGE_NOW.getTime() + 3600_000,
    }),
    fetchMeetupMemberId: vi.fn().mockResolvedValue(ORGANIZER_ID),
    saveRenewedCredential: vi.fn().mockResolvedValue(undefined),
    audit: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

/** Link-Meetup deps that link nothing: enough for the routes to answer. */
export function fakeLinkMeetupDeps(
  overrides: Partial<LinkMeetupRouteDeps> = {},
): LinkMeetupRouteDeps {
  return {
    createState: vi.fn().mockResolvedValue('sample-state'),
    resolveState: vi.fn().mockResolvedValue(undefined),
    claimState: vi.fn().mockResolvedValue(false),
    buildAuthUrl: (state) => `${MEETUP_AUTHORIZE}?state=${state}&client_id=k`,
    link: vi.fn().mockResolvedValue({ kind: 'unavailable' }),
    ...overrides,
  };
}
