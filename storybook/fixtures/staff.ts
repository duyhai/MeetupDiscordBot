/**
 * Everything behind the staff previews, all of it made up here: the people
 * ("Sample ..."), the events in Sampleville, every number, note, reason and
 * message. Nothing is copied from the real dashboard, its logs or its
 * stores, and no number says anything about the real group.
 *
 * Meetup ids are four digits. Discord ids have to have 17 digits or the
 * app's own checks turn them down, so they are counted up from a round
 * number (discordId) and none reaches a page: staffRoutes.ts writes the
 * short stand-in in the place of each one it finds. Only the ids made here
 * are swapped. Any other long number is left where it is, and the checks on
 * the built copy fail on it.
 */
import type { BanEvents } from '../../src/lib/bans/events.js';
import type {
  BanIdentity,
  BanRow,
  BanWatchEntry,
} from '../../src/lib/bans/types.js';
import type {
  EventChange,
  EventSnapshot,
} from '../../src/lib/eventAudit/types.js';
import type { HostEvent } from '../../src/lib/hosts/hostEvents.js';
import type { CandidateList } from '../../src/lib/hosts/promotionCandidates.js';
import type { HostRecord } from '../../src/lib/hostingPath/newHost.js';
import type {
  OverviewRow,
  StepGroup,
} from '../../src/lib/hostingPath/cohostOverview.js';
import type { LeaderboardEvent } from '../../src/lib/leaderboard/standings.js';
import { PUBLISH_FAILURES } from '../../src/lib/hosts/publishRequest.js';
import type {
  PersonFacts,
  SavedBatch,
  SavedPerson,
} from '../../src/lib/photoBackfill/types.js';
import type { LiveSide } from '../../src/lib/noShows/marks.js';
import type { Period } from '../../src/lib/reports/period.js';
import type {
  HallOfFamePayload,
  MemberRef,
  NoShowCasePayload,
  NoShowPayload,
} from '../../src/lib/reports/types.js';
import type { CohostDetails } from '../../src/lib/repositories/postgresCohostOverviewRepository.js';
import type {
  EventAuditRun,
  EventHistory,
} from '../../src/lib/repositories/postgresEventAuditRepository.js';
import type { EventRequest } from '../../src/lib/repositories/postgresEventRequestRepository.js';
import type { FeedbackAsk } from '../../src/lib/repositories/postgresFeedbackRepository.js';
import type {
  BetaTester,
  StoredFlag,
} from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import type { IdentityChangeListItem } from '../../src/lib/repositories/postgresIdentityRepository.js';
import type {
  PromotedHost,
  PromotionEvent,
} from '../../src/lib/repositories/postgresPromotedHostRepository.js';
import type { HostedWith } from '../../src/lib/repositories/postgresSnapshotRepository.js';
import type {
  SuspensionComment,
  SuspensionDateEdit,
  SuspensionPageRow,
  SuspensionRecordState,
} from '../../src/lib/repositories/postgresSuspensionRepository.js';
import type {
  CohortMonth,
  RetentionView,
} from '../../src/lib/retention/retention.js';
import type {
  WorkspaceEvent,
  WorkspaceRow,
} from '../../src/lib/workspace/types.js';
import type { UpcomingEntry } from '../../src/lib/workspace/upcoming.js';

/** The day it is in every staff preview: a Tuesday, 10 AM Pacific. */
export const STAFF_NOW = new Date('2026-12-01T18:00:00Z');
const at = (text: string) => new Date(text);

/** Each made-up Discord id made below and the short text a page shows for it. */
export const DISCORD_STAND_INS = new Map<string, string>();
function discordId(n: number): string {
  const id = String(10n ** 17n + BigInt(n));
  DISCORD_STAND_INS.set(id, String(1000 + n));
  return id;
}

export const LEADER = discordId(1);
export const MODERATOR = discordId(2);
const OTHER_LEADER = discordId(3);
/** Someone whose staff role was taken away. */
export const FORMER = discordId(4);
/** Names by Discord id, as the bot would find them. */
export const STAFF_NAMES: Record<string, string> = {
  [LEADER]: 'Sample Lead',
  [MODERATOR]: 'Sample Mod',
  [OTHER_LEADER]: 'Sample Olive',
};
/** The leader's own Meetup id: they are left out of what is said about them. */
export const LEADER_MEETUP_ID = '4001';

const PEOPLE: Record<string, string> = {
  '2001': 'Sample Ann',
  '2002': 'Sample Ben',
  '2003': 'Sample Cleo',
  '2004': 'Sample Dev',
  '2005': 'Sample Eli',
  '2006': 'Sample Fay',
  '2007': 'Sample Gus',
  '2008': 'Sample Hedy',
  '2009': 'Sample Ivo',
  '3001': 'Sample Hana',
  '3002': 'Sample Ken',
  '3003': 'Sample Lou',
  '3004': 'Sample Mia',
  '3005': 'Sample Nico',
  '3006': 'Sample Opal',
  [LEADER_MEETUP_ID]: 'Sample Lead',
};
export const MEMBER_NAMES = new Map(Object.entries(PEOPLE));
const member = (id: string): MemberRef => ({
  id,
  name: PEOPLE[id],
  memberUrl: `https://www.meetup.com/members/${id}/`,
});
const person = (id: string) => ({ id, name: PEOPLE[id] });
const eventUrl = (id: string) =>
  `https://www.meetup.com/sample-group/events/${id}/`;

/** Hosts who have linked a Discord account. */
export const MEMBER_LINKS: Record<string, string> = {
  '3001': discordId(11),
  '3002': discordId(12),
};

// ---- Months of reports ----

const SEPT: Period = { year: 2026, month: 9 };
const OCT: Period = { year: 2026, month: 10 };
const NOV: Period = { year: 2026, month: 11 };
const key = (p: Period) => `${p.year}-${String(p.month).padStart(2, '0')}`;

const noShow = (id: string, title: string, dateTime: string) => ({
  id,
  title,
  eventUrl: eventUrl(id),
  dateTime,
});
const BOWLING = noShow(
  '501',
  'Bowling at Sample Lanes',
  '2026-11-07T03:00:00.000Z',
);
const HOTPOT = noShow(
  '502',
  'Hot pot in Sampleville',
  '2026-11-15T02:00:00.000Z',
);
const TRIVIA = noShow(
  '503',
  'Trivia at the Sample Cafe',
  '2026-10-10T02:00:00.000Z',
);
const HIKE = noShow('504', 'Sample Hill hike', '2026-06-20T17:00:00.000Z');

const noShowCase = (
  id: string,
  counted: NoShowCasePayload['counted'],
  over: Partial<NoShowCasePayload> = {},
): NoShowCasePayload => ({
  member: member(id),
  classification: counted.length > 1 ? 'suspension' : 'warning',
  counted,
  since: { day: '2025-12-01', reason: 'twelve-months' },
  priorSuspensions: 0,
  recommendedDays: 30,
  hostedPastEvent: false,
  ...over,
});
const CASES = {
  ann: noShowCase('2001', [{ ...BOWLING, source: 'both' }]),
  ben: noShowCase('2002', [TRIVIA, HOTPOT]),
  cleo: noShowCase('2003', [BOWLING, HOTPOT], {
    since: { day: '2026-04-02', reason: 'last-suspension' },
    priorSuspensions: 1,
    recommendedDays: 60,
    hostedPastEvent: true,
  }),
  dev: noShowCase('2004', [{ ...HOTPOT, source: 'site' }]),
  eli: noShowCase('2005', [HIKE, BOWLING]),
  fay: noShowCase('2006', [{ ...HOTPOT, source: 'late-drop' }]),
};
const noShowReport = (
  period: Period,
  cases: NoShowCasePayload[],
  over: Partial<NoShowPayload> = {},
): NoShowPayload => {
  const suspensions = cases.filter(
    (c) => c.classification === 'suspension',
  ).length;
  const cleared = over.cleared?.length ?? 0;
  const departed = over.departed?.length ?? 0;
  return {
    version: 1,
    reportType: 'no_show',
    period: key(period),
    asOf: `${key(period)}-28T16:00:00.000Z`,
    summary: {
      noShows: cases.length + cleared + departed,
      members: cases.length + cleared + departed,
      warnings: cases.length - suspensions,
      suspensionCandidates: suspensions,
      cleared,
      departed,
    },
    attendance: {
      pastEventsWithRsvps: 10,
      eventsWithNoShow: 2,
      noShows: cases.length + cleared + departed,
    },
    cases,
    cleared: [],
    departed: [],
    ...over,
  };
};
/**
 * November as a report that counts marks from Meetup and from check-in: each
 * no-show says where it was marked, and the lists beside the cases are
 * filled. The staff pages show the cases only (tst/storybook/staff.test.ts).
 */
export const BOTH_PLACES = {
  differences: [
    {
      event: HOTPOT,
      member: member('3004'),
      meetupSays: 'no-show',
      siteSays: 'matched',
      decision: 'were-there',
    },
  ],
  forgiven: [
    {
      event: BOWLING,
      member: member('3005'),
      by: 'host',
      meetupSays: 'no-show',
      siteSays: 'forgiven',
    },
  ],
  siteRead: {
    eventIds: ['501', '502'],
    marks: 'made-up',
    allDecisions: 1,
    allForgiveness: 1,
  },
} satisfies Partial<NoShowPayload>;
const NOVEMBER_NO_SHOWS = noShowReport(NOV, Object.values(CASES), {
  ...BOTH_PLACES,
  cleared: [
    {
      member: member('2007'),
      lastSuspendedDay: '2026-11-20',
      events: [BOWLING],
    },
  ],
  departed: [member('2008')],
});

const hosted = (
  id: string,
  title: string,
  dateTime: string,
  hosts: string[],
) => ({
  id,
  title,
  eventUrl: eventUrl(id),
  dateTime,
  maxTickets: 12,
  attendance: 9,
  eventHosts: hosts.map((host) => ({ member: member(host) })),
});
const HALL_EVENTS = [
  hosted('501', BOWLING.title, BOWLING.dateTime, ['3001', '3002']),
  hosted('502', HOTPOT.title, HOTPOT.dateTime, ['3001']),
  hosted('505', 'Board games in Sampleville', '2026-11-18T03:00:00.000Z', [
    '3001',
  ]),
  hosted('506', 'Sample Lake picnic', '2026-11-21T20:00:00.000Z', ['3002']),
  hosted('507', 'Dumpling night', '2026-11-22T02:00:00.000Z', ['3003']),
];
const hallOfFame = (period: Period): HallOfFamePayload => ({
  version: 1,
  reportType: 'hall_of_fame',
  period: key(period),
  asOf: `${key(period)}-28T16:00:00.000Z`,
  summary: { events: HALL_EVENTS.length, hosts: 3, newHosts: 1 },
  totalEvents: HALL_EVENTS.length,
  hosts: ['3001', '3002', '3003'].map((id) => ({
    host: member(id),
    isNew: id === '3003',
    events: HALL_EVENTS.filter((e) =>
      e.eventHosts.some((h) => h.member.id === id),
    ),
  })),
});

const SWIM = noShow(
  '511',
  'Swimming at Sample Beach',
  '2026-09-12T18:00:00.000Z',
);
const CHESS = noShow(
  '512',
  'Chess at the Sample Cafe',
  '2026-09-18T02:00:00.000Z',
);
const PICNIC = noShow(
  '513',
  'Picnic in Sampleville',
  '2026-09-26T19:00:00.000Z',
);
const WAIT_IDS = [SWIM, CHESS, PICNIC].map((e) => e.id);
/** Our site has them here, Meetup has a no-show. */
const OPEN_MARKS: [typeof SWIM, string][] = [
  [CHESS, '2009'],
  [SWIM, '2007'],
  [CHESS, '2007'],
];
/**
 * September: two people whose suspension waits for an answer, one with one
 * question and one with two.
 */
const SEPTEMBER_NO_SHOWS = noShowReport(
  SEPT,
  [
    noShowCase('2009', [
      { ...SWIM, source: 'both' },
      { ...CHESS, source: 'meetup' },
    ]),
    noShowCase('2007', [
      { ...SWIM, source: 'meetup' },
      { ...CHESS, source: 'meetup' },
      { ...PICNIC, source: 'both' },
    ]),
  ],
  {
    differences: OPEN_MARKS.map(([event, id]) => ({
      event,
      member: member(id),
      meetupSays: 'no-show',
      siteSays: 'here',
    })),
    forgiven: [],
    siteRead: {
      eventIds: WAIT_IDS,
      marks: 'made-up',
      allDecisions: 0,
      allForgiveness: 0,
    },
  },
);
/** Our side of September's events; the other months are shown without. */
export const liveMarks = (eventIds: string[]): LiveSide | undefined =>
  eventIds.some((id) => WAIT_IDS.includes(id))
    ? {
        since: at('2026-01-01T00:00:00Z'),
        marks: [
          ...OPEN_MARKS.map(([event, memberId]) => ({
            eventId: event.id,
            memberId,
            answer: 'here' as const,
          })),
          { eventId: SWIM.id, memberId: '2009', answer: 'no-show' as const },
          { eventId: PICNIC.id, memberId: '2007', answer: 'no-show' as const },
        ],
        decisions: [],
        forgiveness: [],
      }
    : undefined;

/** The stored reports: three months of each, newest last. */
export const REPORTS = [
  {
    type: 'no_show' as const,
    period: SEPT,
    payload: SEPTEMBER_NO_SHOWS,
  },
  {
    type: 'no_show' as const,
    period: OCT,
    payload: noShowReport(OCT, [CASES.ann, CASES.ben]),
  },
  { type: 'no_show' as const, period: NOV, payload: NOVEMBER_NO_SHOWS },
  { type: 'hall_of_fame' as const, period: SEPT, payload: hallOfFame(SEPT) },
  { type: 'hall_of_fame' as const, period: OCT, payload: hallOfFame(OCT) },
  { type: 'hall_of_fame' as const, period: NOV, payload: hallOfFame(NOV) },
];

/** The months before those, for the Trends charts only: made-up counts. */
export const EARLIER_MONTHS = Array.from({ length: 20 }, (_, i) => ({
  period: { year: 2025 + Math.floor(i / 12), month: (i % 12) + 1 },
  no_show: {
    noShows: 3 + ((i * 5) % 7),
    members: 3 + ((i * 5) % 7),
    warnings: 2 + ((i * 3) % 4),
    suspensionCandidates: i % 3,
    cleared: 0,
    departed: 0,
  },
  hall_of_fame: {
    events: 4 + ((i * 3) % 6),
    hosts: 3 + (i % 4),
    newHosts: i % 3,
  },
}));

/** Sample Ben's no-shows, month by month. */
export const MEMBER_MONTHS = [
  { period: NOV, noShowCase: CASES.ben },
  { period: OCT, noShowCase: noShowCase('2002', [TRIVIA]) },
].map((m) => ({
  ...m,
  builtAt: at('2026-12-01T15:00:00Z'),
  asOf: '2026-12-01T08:00:00.000Z',
  cleared: null,
  departed: false,
}));

// ---- The no-show workspace ----

const row = (
  id: number,
  memberId: string,
  over: Partial<WorkspaceRow>,
): WorkspaceRow => ({
  id,
  period: NOV,
  memberId,
  memberName: PEOPLE[memberId],
  classification: 'warning',
  status: 'new',
  notes: '',
  suspensionRecordId: null,
  inLatestSnapshot: true,
  version: 1,
  updatedAt: at('2026-12-01T16:00:00Z'),
  updatedBy: 'sync',
  ...over,
});
export const WORKSPACE_ROWS: WorkspaceRow[] = [
  row(1, '2002', { classification: 'suspension' }),
  row(2, '2001', {}),
  row(3, '2003', {
    classification: 'suspension',
    notes: 'A made-up note: ask the host whether the start time moved.',
    updatedBy: MODERATOR,
    version: 2,
  }),
  row(4, '2004', {
    status: 'warning_copied',
    updatedBy: MODERATOR,
    version: 2,
  }),
  row(5, '2006', {
    status: 'on_hold',
    notes: 'A made-up note: they wrote that they were at the other door.',
    updatedBy: MODERATOR,
    version: 2,
  }),
  row(6, '2005', {
    classification: 'suspension',
    status: 'suspended',
    suspensionRecordId: 71,
    updatedBy: LEADER,
    version: 2,
  }),
  row(7, '2001', { period: OCT, status: 'warning_sent', updatedBy: MODERATOR }),
  row(8, '2009', { period: SEPT, classification: 'suspension' }),
  row(9, '2007', { period: SEPT, classification: 'suspension' }),
];
export const WORKSPACE_MONTHS = [SEPT, OCT, NOV].map((period, i) => ({
  period,
  // The stored report's own number (staffRoutes.ts numbers REPORTS from 1).
  snapshotId: i + 1,
  snapshotBuiltAt: at('2026-12-01T15:00:00Z'),
  syncedAt: at('2026-12-01T16:00:00Z'),
}));
const step = (
  id: string,
  rowId: number,
  over: Partial<WorkspaceEvent>,
): WorkspaceEvent => ({
  id,
  rowId,
  actor: 'sync',
  action: 'sync_created',
  oldStatus: 'new',
  newStatus: 'new',
  note: null,
  suspensionRecordId: null,
  createdAt: at('2026-12-01T16:00:00Z'),
  ...over,
});
export const WORKSPACE_EVENTS: WorkspaceEvent[] = [
  step('2', 4, {
    actor: MODERATOR,
    action: 'copy_warning',
    newStatus: 'warning_copied',
    createdAt: at('2026-12-01T17:10:00Z'),
  }),
  step('3', 6, {
    actor: LEADER,
    action: 'record_suspension',
    newStatus: 'suspended',
    suspensionRecordId: 71,
    createdAt: at('2026-12-01T17:20:00Z'),
  }),
];
/** What suspended or banned members are signed up for. */
export const UPCOMING = new Map<string, UpcomingEntry>([
  [
    '2002',
    {
      state: 'ok',
      fetchedAt: '2026-12-01T17:00:00.000Z',
      events: [
        {
          id: '601',
          title: 'Karaoke at the Sample Room',
          eventUrl: eventUrl('601'),
          dateTime: '2026-12-05T19:00:00-08:00',
          payment: null,
        },
      ],
    },
  ],
  ['2003', { state: 'ok', fetchedAt: '2026-12-01T17:00:00.000Z', events: [] }],
  ['2005', { state: 'left', fetchedAt: '2026-12-01T17:00:00.000Z' }],
  ['2007', { state: 'ok', fetchedAt: '2026-12-01T17:00:00.000Z', events: [] }],
  ['2009', { state: 'ok', fetchedAt: '2026-12-01T17:00:00.000Z', events: [] }],
]);

// ---- Suspensions ----

const suspension = (
  id: number,
  memberId: string,
  from: string,
  lastDay: string,
  durationDays: number,
  over: Partial<SuspensionPageRow> = {},
): SuspensionPageRow => ({
  id,
  memberId,
  memberName: PEOPLE[memberId],
  suspendedAt: at(`${from}T00:00:00Z`),
  durationDays,
  notes: 'Two made-up no-shows.',
  createdAt: at(`${from}T18:00:00Z`),
  lastDay,
  voidedAt: null,
  voidedBy: null,
  voidReason: null,
  linkedName: null,
  linkedDiscordId: null,
  dateEstimated: false,
  ...over,
});
export const SUSPENSIONS = {
  active: [
    suspension(71, '2005', '2026-12-01', '2026-12-30', 30, {
      linkedName: 'sample.eli',
      linkedDiscordId: discordId(21),
    }),
    suspension(70, '2007', '2026-11-20', '2027-01-18', 60, {
      notes: 'A made-up reason: a second round of no-shows.',
    }),
    // Ends this week: Home and the menu count it.
    suspension(68, '2009', '2026-10-06', '2026-12-04', 60, {
      notes: 'A made-up reason: the third no-show in a row.',
    }),
  ],
  past: [
    suspension(67, '2003', '2026-04-02', '2026-05-01', 30),
    suspension(65, '2009', '2026-02-10', '2026-03-11', 30, {
      dateEstimated: true,
      notes: null,
    }),
  ],
  voided: [
    suspension(69, '2008', '2026-11-02', '2026-12-01', 30, {
      voidedAt: at('2026-11-03T18:00:00Z'),
      voidedBy: LEADER,
      voidReason: 'A made-up reason: the host marked the wrong person.',
    }),
  ],
};
export const SUSPENSION_RECORDS: SuspensionRecordState[] = Object.values(
  SUSPENSIONS,
)
  .flat()
  .map(
    ({
      lastDay: _day,
      linkedName: _name,
      linkedDiscordId: _id,
      dateEstimated: _e,
      ...r
    }) => r,
  );
export const SUSPENSION_EDITS: SuspensionDateEdit[] = [
  {
    recordId: 70,
    oldDay: '2026-11-19',
    newDay: '2026-11-20',
    oldDurationDays: 60,
    newDurationDays: 60,
    editedBy: LEADER,
    editedAt: at('2026-11-21T19:00:00Z'),
  },
];
export const SUSPENSION_COMMENTS: SuspensionComment[] = [
  {
    id: 1,
    recordId: 70,
    body: 'A made-up comment: they replied and said sorry.',
    authorId: MODERATOR,
    createdAt: at('2026-11-22T20:00:00Z'),
  },
];
export const SUSPENSIONS_BY_MONTH = [
  { month: '2025-03', count: 1 },
  { month: '2025-07', count: 2 },
  { month: '2025-10', count: 1 },
  { month: '2026-02', count: 1 },
  { month: '2026-04', count: 1 },
  { month: '2026-10', count: 1 },
  { month: '2026-11', count: 1 },
];

// ---- Bans ----

const ban = (
  id: number,
  memberName: string,
  over: Partial<BanRow> = {},
): BanRow => ({
  id,
  memberId: String(6000 + id),
  memberName,
  bannedOn: '2026-10-04',
  notes: 'A made-up reason: rude to a host at a sample event.',
  recordedBy: LEADER,
  createdAt: at('2026-10-04T19:00:00Z'),
  hasPhoto: true,
  photoSource: 'profile',
  photoUpdatedAt: at('2026-10-05T14:00:00Z'),
  photoUpdatedBy: null,
  liftedAt: null,
  liftedBy: null,
  liftReason: null,
  ...over,
});
export const BANS = {
  active: [
    ban(3, 'Sample Zed'),
    ban(2, 'Sample Yara', {
      bannedOn: '2026-07-12',
      notes: 'A made-up reason: kept selling things at sample events.',
      photoSource: 'upload',
      photoUpdatedBy: OTHER_LEADER,
    }),
    ban(1, 'Sample Xan', {
      bannedOn: null,
      notes: '',
      hasPhoto: false,
      photoSource: null,
      photoUpdatedAt: null,
    }),
  ],
  lifted: [
    ban(4, 'Sample Wim', {
      bannedOn: '2026-01-15',
      liftedAt: at('2026-08-01T18:00:00Z'),
      liftedBy: OTHER_LEADER,
      liftReason: 'A made-up reason: it was a mix-up between two people.',
    }),
  ],
};

/**
 * The other accounts and names on Sample Zed's ban, and one on Sample Xan's:
 * the account that sent a request which could not be published.
 */
export const BAN_IDENTITIES: BanIdentity[] = (
  [
    [3, 'meetup', '6103'],
    [3, 'discord', discordId(41)],
    [3, 'name', 'Sample Zeddy'],
    [1, 'meetup', '3005'],
  ] as const
).map(([banId, kind, value], i) => ({
  id: i + 1,
  banId,
  kind,
  value,
  addedBy: LEADER,
  createdAt: at('2026-10-06T19:00:00Z'),
}));

// ---- New members ----

export const NEW_MEMBER_RUNS = Array.from({ length: 30 }, (_, i) => ({
  day: new Date(Date.UTC(2026, 10, 2 + i)).toISOString().slice(0, 10),
  stored: 1,
  skipped: 0,
}));
export const SIGHTINGS = [
  { id: 1, memberId: '7001', name: 'Sample Zed', firstSeenOn: '2026-11-30' },
  { id: 2, memberId: '7002', name: 'Sample Pia', firstSeenOn: '2026-11-30' },
  { id: 3, memberId: '7003', name: 'Sample Quin', firstSeenOn: '2026-11-28' },
  { id: 4, memberId: '7004', name: 'Sample Yara', firstSeenOn: '2026-11-25' },
  { id: 5, memberId: '7005', name: 'Sample Rae', firstSeenOn: '2026-11-19' },
];
export const NEW_MEMBER_PROFILES: Record<
  string,
  { name: string; hasPhoto: boolean }
> = {
  '7001': { name: 'Sample Zed', hasPhoto: true },
  '7002': { name: 'Sample Pia', hasPhoto: true },
  '7003': { name: 'Sample Quin', hasPhoto: false },
  // Joined under a name on the ban list and has another one today.
  '7004': { name: 'Sample Sol', hasPhoto: true },
  '7005': { name: 'Sample Rae', hasPhoto: true },
};
export const WATCH_LIST: BanWatchEntry[] = BANS.active.map((b) => ({
  banId: b.id,
  meetupIds: [b.memberId],
  discordIds: [],
  names: [b.memberName],
}));

// ---- Photo checks ----

/** Who a leader may know: made-up counts, and one person with no photo. */
export const PHOTO_CHECK_PEOPLE: PersonFacts[] = [
  '2001',
  '2002',
  '2003',
  '2004',
  '2005',
  '2006',
  '2007',
  '2008',
].map((memberId, i) => ({
  memberId,
  name: PEOPLE[memberId],
  events: 9 - i,
  lastEvent: at(`2026-11-${28 - i}T03:00:00Z`),
  onFile: true,
  hasPhoto: memberId !== '2008',
  photoOnMeetup: memberId !== '2008',
  photoChecked: false,
  banned: false,
  suspended: false,
  notSureAt: null,
}));
/** The leader left this one out the last time: starts unticked. */
export const PHOTO_CHECK_LEFT_OUT = '2004';
/** Who came but left the group since. */
export const PHOTO_CHECK_GONE = '2007';
const SAVED_PEOPLE: SavedPerson[] = [
  { memberId: '3001', state: 'marked' as const },
  { memberId: '3002', state: 'undone' as const },
  { memberId: '3003', state: 'host-check' as const },
  { memberId: '3004', state: 'not-sure' as const },
].map(({ memberId, state }) => ({
  memberId,
  name: PEOPLE[memberId],
  nameHidden: false,
  state,
  undone:
    state === 'undone'
      ? { at: at('2026-11-29T19:00:00Z'), byDiscord: OTHER_LEADER }
      : null,
}));
const photoSave = (over: Partial<SavedBatch>): SavedBatch => ({
  id: 1,
  savedByDiscord: LEADER,
  savedAt: at('2026-11-28T18:30:00Z'),
  people: SAVED_PEOPLE.length,
  stillMarked: 1,
  undone: null,
  ...over,
});
/** The saves, newest first; the first made has its people. */
export const PHOTO_CHECK_SAVES = [
  {
    batch: photoSave({
      id: 2,
      savedByDiscord: OTHER_LEADER,
      savedAt: at('2026-11-30T18:00:00Z'),
      people: 3,
      stillMarked: 0,
      undone: { at: at('2026-11-30T18:10:00Z'), byDiscord: OTHER_LEADER },
    }),
    people: [],
  },
  { batch: photoSave({}), people: SAVED_PEOPLE },
];

// ---- Name and picture changes ----

const ANN_DISCORD = discordId(31);
const change = (
  id: string,
  detectedAt: string,
  over: Partial<IdentityChangeListItem>,
): IdentityChangeListItem => ({
  id,
  platform: 'discord',
  scopeId: 'guild',
  subjectId: ANN_DISCORD,
  field: 'nickname',
  oldValue: null,
  newValue: null,
  detectedAt: at(detectedAt),
  source: 'sweep',
  hasOldThumb: false,
  hasNewThumb: false,
  ...over,
});
export const IDENTITY_CHANGES: IdentityChangeListItem[] = [
  change('9', '2026-11-30T20:00:00Z', {
    oldValue: 'Ann S.',
    newValue: 'Sample Ann',
  }),
  change('8', '2026-11-29T20:00:00Z', {
    platform: 'meetup',
    scopeId: 'group',
    subjectId: '2004',
    field: 'photo',
    hasOldThumb: true,
    hasNewThumb: true,
  }),
  change('7', '2026-11-27T20:00:00Z', {
    platform: 'meetup',
    scopeId: 'group',
    subjectId: '2009',
    field: 'name',
    oldValue: 'Ivo Sample',
    newValue: 'Sample Ivo',
  }),
  change('6', '2026-11-20T20:00:00Z', {
    field: 'user_avatar',
    hasNewThumb: true,
  }),
];
export const IDENTITY_NAMES: Record<string, string> = {
  [ANN_DISCORD]: 'Sample Ann',
  '2004': PEOPLE['2004'],
  '2009': PEOPLE['2009'],
};

// ---- Event requests ----

const request = (
  id: string,
  hostId: string,
  over: Partial<EventRequest>,
): EventRequest => ({
  id,
  source: 'web',
  discordPost: null,
  meetupMemberId: hostId,
  discordUserId: MEMBER_LINKS[hostId] ?? null,
  hostName: PEOPLE[hostId],
  tier: 'regular',
  kind: 'fresh',
  sourceEventId: null,
  title: 'Board games in Sampleville',
  description:
    'A made-up description. Bring a game you like, or play one of ours.',
  startLocal: '2026-12-12T18:30',
  duration: 'PT3H',
  rsvpLimit: 16,
  guestLimit: 1,
  featuredPhotoId: null,
  venueId: null,
  howToFindUs: 'The long table at the back of the Sample Cafe.',
  status: 'pending',
  denyReason: null,
  failure: null,
  decidedBy: null,
  decidedAt: null,
  meetupEventId: null,
  eventUrl: null,
  version: 1,
  createdAt: at('2026-11-30T20:00:00Z'),
  updatedAt: at('2026-11-30T20:00:00Z'),
  ...over,
});
export const STAFF_REQUESTS: EventRequest[] = [
  request('41', '3004', {}),
  request('42', '3001', {
    title: 'Hot pot, the second round',
    startLocal: '2026-12-19T18:00',
    createdAt: at('2026-12-01T06:00:00Z'),
  }),
  request('40', '3002', {
    title: 'Sample Lake sunrise walk',
    startLocal: '2026-12-13T07:00',
    status: 'failed',
    failure: 'Meetup did not answer in time.',
    decidedBy: LEADER,
    decidedAt: at('2026-11-30T21:00:00Z'),
    version: 3,
  }),
  request('37', '3005', {
    title: 'Sample Park picnic',
    startLocal: '2026-12-20T12:00',
    status: 'failed',
    // The app's own words for a host who may not host any more.
    failure: PUBLISH_FAILURES.notAHost,
    decidedBy: OTHER_LEADER,
    decidedAt: at('2026-11-26T21:00:00Z'),
    createdAt: at('2026-11-25T20:00:00Z'),
    version: 3,
  }),
  request('39', '3003', {
    title: 'Dumpling night',
    startLocal: '2026-12-06T18:00',
    status: 'published',
    decidedBy: LEADER,
    decidedAt: at('2026-11-28T21:00:00Z'),
    meetupEventId: '602',
    eventUrl: eventUrl('602'),
    version: 3,
  }),
  request('38', '3006', {
    title: 'Late night karaoke',
    startLocal: '2026-12-04T23:30',
    status: 'denied',
    denyReason: 'A made-up reason: the room closes at midnight.',
    decidedBy: OTHER_LEADER,
    decidedAt: at('2026-11-27T21:00:00Z'),
    version: 2,
  }),
];
export const HOSTED_COUNTS: Record<string, number> = {
  '3001': 7,
  '3002': 22,
  '3003': 1,
  '3004': 1,
  '3005': 1,
  '3006': 0,
};

// ---- New hosts ----

const together = (
  id: string,
  title: string,
  dateTime: string,
  hostIds: string[],
): HostedWith => ({
  eventId: id,
  title,
  dateTime,
  hostIds,
});
export const RECENT_EVENTS: HostedWith[] = [
  together('507', 'Dumpling night', '2026-11-22T02:00:00.000Z', [
    '3003',
    '3001',
  ]),
  together('506', 'Sample Lake picnic', '2026-11-21T20:00:00.000Z', [
    '3002',
    '3004',
  ]),
  together('508', 'Sample Hill hike', '2026-10-17T17:00:00.000Z', [
    '3001',
    '3005',
  ]),
];
const hostRecord = (id: string, newHost: boolean): [string, HostRecord] => [
  id,
  { newHost, hosted: RECENT_EVENTS.filter((e) => e.hostIds.includes(id)) },
];
export const HOST_RECORDS = new Map<string, HostRecord>([
  hostRecord('3001', false),
  hostRecord('3002', false),
  hostRecord('3003', true),
  hostRecord('3004', true),
  hostRecord('3005', true),
]);
const ask = (
  id: string,
  event: HostedWith,
  aboutId: string,
  askedId: string,
  over: Partial<FeedbackAsk>,
): FeedbackAsk => ({
  id,
  eventId: event.eventId,
  eventTitle: event.title,
  eventAt: at(event.dateTime),
  aboutId,
  askedId,
  closesAt: at('2026-12-08T20:00:00Z'),
  toldAt: at('2026-11-24T18:00:00Z'),
  remindedAt: null,
  answer: null,
  privateNote: null,
  sharedNote: null,
  sharedAt: null,
  answeredAt: null,
  version: 1,
  askedAgain: 0,
  ...over,
});
export const FEEDBACK: FeedbackAsk[] = [
  ask('1', RECENT_EVENTS[0], '3003', '3001', {
    answer: 'yes',
    privateNote: 'A made-up note: calm at the door and kept everyone fed.',
    sharedNote: 'A made-up note: thank you for the extra chairs!',
    sharedAt: at('2026-11-29T19:00:00Z'),
    answeredAt: at('2026-11-29T19:00:00Z'),
    version: 2,
  }),
  ask('2', RECENT_EVENTS[1], '3004', '3002', {}),
  ask('3', RECENT_EVENTS[2], '3005', '3001', {
    closesAt: at('2026-11-10T20:00:00Z'),
    toldAt: at('2026-10-19T18:00:00Z'),
    answer: 'support',
    privateNote: 'A made-up note: would pair them with someone once more.',
    answeredAt: at('2026-10-21T18:00:00Z'),
    version: 2,
  }),
];

// ---- Co-hosting ----

const coming = (
  id: string,
  title: string,
  dateTime: string,
): OverviewRow['event'] => ({
  id,
  title,
  dateTime,
  eventUrl: eventUrl(id),
  type: 'food',
  hosts: [person('3001')],
  counted: true,
  gone: false,
});
const overview = (
  id: string,
  status: OverviewRow['status'],
  event: OverviewRow['event'],
  over: Partial<OverviewRow> = {},
): OverviewRow => ({
  id,
  status,
  leaving: null,
  createdAt: at('2026-11-28T20:00:00Z'),
  updatedAt: at('2026-11-28T20:00:00Z'),
  event,
  missing: false,
  ...over,
});
export const COHOST_ROWS: OverviewRow[] = [
  overview(
    '11',
    'needs_hand',
    coming('601', 'Karaoke at the Sample Room', '2026-12-06T03:00:00.000Z'),
  ),
  overview(
    '12',
    'pending',
    coming('602', 'Dumpling night', '2026-12-07T02:00:00.000Z'),
  ),
  overview(
    '13',
    'accepted',
    coming('603', 'Sample Lake picnic', '2026-12-12T20:00:00.000Z'),
  ),
  overview(
    '14',
    'declined',
    coming('604', 'Hot pot in Sampleville', '2026-12-14T02:00:00.000Z'),
  ),
];
const COHOST_PEOPLE: Record<string, string> = {
  '11': '3005',
  '12': '3004',
  '13': '3003',
  '14': '2009',
};
export const COHOST_DETAILS = new Map<string, CohostDetails>(
  COHOST_ROWS.map((r) => [
    r.id,
    {
      request: {
        meetupMemberId: COHOST_PEOPLE[r.id],
        memberName: PEOPLE[COHOST_PEOPLE[r.id]],
        note: 'A made-up note: I can bring a speaker and set up early.',
        decisionNote:
          r.status === 'declined'
            ? 'A made-up answer: we have enough hosts this time.'
            : null,
        status: r.status,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      },
      comments: [],
      olderComments: 0,
      answer: undefined,
      hosts: [person('3001')],
    },
  ]),
);
export const STEP_GROUPS: StepGroup[] = [
  {
    attended: 1,
    quizPassed: false,
    isHost: false,
    feedback: 'none',
    people: 12,
  },
  {
    attended: 3,
    quizPassed: false,
    isHost: false,
    feedback: 'none',
    people: 9,
  },
  { attended: 3, quizPassed: true, isHost: false, feedback: 'none', people: 6 },
  {
    attended: 3,
    quizPassed: true,
    isHost: true,
    feedback: 'waiting',
    people: 3,
  },
  { attended: 3, quizPassed: true, isHost: true, feedback: 'done', people: 2 },
];

// ---- Promotion ----

export const PROMOTED: PromotedHost[] = [
  {
    meetupMemberId: '3001',
    active: true,
    reason: 'A made-up reason: a year of steady, friendly events.',
    changedBy: LEADER,
    changedAt: at('2026-09-15T18:00:00Z'),
    version: 1,
  },
  {
    meetupMemberId: '3006',
    active: false,
    reason: 'A made-up reason: taking a break from hosting.',
    changedBy: OTHER_LEADER,
    changedAt: at('2026-10-20T18:00:00Z'),
    version: 2,
  },
];
export const PROMOTION_HISTORY: PromotionEvent[] = PROMOTED.map((p) => ({
  meetupMemberId: p.meetupMemberId,
  action: p.active ? 'promote' : 'demote',
  reason: p.reason,
  actorDiscordId: p.changedBy,
  version: p.version,
  at: p.changedAt,
}));
const seen = (id: string, lastHosted: string) =>
  [id, { meetupMemberId: id, name: PEOPLE[id], lastHosted }] as const;
export const CANDIDATES: CandidateList = {
  candidates: [
    {
      meetupMemberId: '3002',
      name: PEOPLE['3002'],
      lastHosted: '2026-11-21T12:00:00-08:00',
      recentCount: 22,
      pastCount: 22,
      memberSince: '2024-05-04T12:00:00-07:00',
    },
  ],
  seen: new Map([
    seen('3001', '2026-11-21T18:00:00-08:00'),
    seen('3002', '2026-11-21T12:00:00-08:00'),
    seen('3006', '2026-08-08T12:00:00-07:00'),
  ]),
  uncounted: 0,
};
export const PAST_EVENTS: HostEvent[] = Array.from({ length: 22 }, (_, i) => ({
  id: String(520 + i),
  title: [
    'Board games in Sampleville',
    'Hot pot in Sampleville',
    'Sample Hill hike',
  ][i % 3],
  dateTime: new Date(Date.UTC(2026, 10, 21 - i * 23, 20)).toISOString(),
  eventUrl: eventUrl(String(520 + i)),
  type: (['games', 'food', 'outdoors'] as HostEvent['type'][])[i % 3],
  counted: true,
  hosts: [person('3002')],
}));

// ---- Event changes ----

const START = at('2026-12-06T03:00:00Z');
const eventChange = (id: number, over: Partial<EventChange>): EventChange => ({
  id,
  runId: 2,
  eventId: '601',
  detectedAt: at('2026-12-01T17:00:05Z'),
  kind: 'title_changed',
  oldValue: null,
  newValue: null,
  title: 'Karaoke at the Sample Room',
  startAt: START,
  eventUrl: eventUrl('601'),
  hosts: [person('3001')],
  rsvpYes: 11,
  waitlist: 2,
  actor: null,
  alertedAt: null,
  ...over,
});
export const EVENT_CHANGES: EventChange[] = [
  eventChange(4, {
    kind: 'host_changed',
    oldValue: { hosts: [person('3001')] },
    newValue: { hosts: [person('3001'), person('3005')] },
    hosts: [person('3001'), person('3005')],
  }),
  eventChange(3, {
    eventId: '609',
    kind: 'cancelled',
    title: 'Sample Beach bonfire',
    eventUrl: eventUrl('609'),
    oldValue: { status: 'ACTIVE' },
    newValue: { status: 'CANCELLED' },
    hosts: [person('3002')],
    detectedAt: at('2026-11-30T17:00:05Z'),
  }),
  eventChange(2, {
    kind: 'start_moved',
    oldValue: { startAt: '2026-12-05T03:00:00.000Z' },
    newValue: { startAt: START.toISOString() },
    detectedAt: at('2026-11-29T17:00:05Z'),
  }),
];
const snapshot = (
  id: number,
  takenAt: string,
  over: Partial<EventSnapshot> = {},
): EventSnapshot => ({
  id,
  runId: id,
  eventId: '601',
  takenAt: at(takenAt),
  title: 'Karaoke at the Sample Room',
  status: 'ACTIVE',
  startAt: START,
  createdAt: at('2026-11-15T20:00:00Z'),
  duration: 'PT3H',
  eventUrl: eventUrl('601'),
  venueId: null,
  photoId: null,
  hosts: [person('3001')],
  rsvpYes: 11,
  waitlist: 2,
  rsvpsClosed: false,
  lastEditedAt: null,
  ...over,
});
const LATEST = snapshot(3, '2026-12-01T17:00:00Z', {
  hosts: [person('3001'), person('3005')],
});
export const EVENT_HISTORY: EventHistory = {
  state: {
    eventId: '601',
    latest: LATEST,
    firstSeenAt: at('2026-11-15T21:00:00Z'),
    lastSeenAt: at('2026-12-01T17:00:00Z'),
    deletedAt: null,
    unconfirmedRuns: 0,
  },
  changes: EVENT_CHANGES.filter((c) => c.eventId === '601'),
  snapshots: [
    LATEST,
    snapshot(2, '2026-11-29T17:00:00Z', { rsvpYes: 9, waitlist: 0 }),
    snapshot(1, '2026-11-15T21:00:00Z', {
      rsvpYes: 1,
      waitlist: 0,
      startAt: at('2026-12-05T03:00:00Z'),
    }),
  ],
};
export const AUDIT_RUN: EventAuditRun = {
  id: 3,
  startedAt: at('2026-12-01T17:00:00Z'),
  finishedAt: at('2026-12-01T17:00:05Z'),
  requestedBy: 'job',
  listed: 9,
  confirmed: 0,
  changes: 1,
  outcome: 'saved',
};

// ---- Retention and top hosts ----

const monthsFrom2024: string[] = Array.from({ length: 36 }, (_, i) =>
  new Date(Date.UTC(2024, i, 1)).toISOString().slice(0, 7),
);
const cohort = (month: string, i: number): CohortMonth => ({
  month,
  members: 20 + ((i * 3) % 11),
  second90: 10 + ((i * 3) % 7),
  third90: 7 + ((i * 2) % 5),
  yearOn: 5 + (i % 4),
  reached2: 14,
  reached3: 11,
  reached4: 9,
  reached5: 7,
  reached6: 6,
  reached7: 5,
  reached20: 2,
  laterThird90: 5,
  laterTwo90: 1,
});
/** Round, small and invented: these say nothing about the real group. */
export const RETENTION: RetentionView = {
  ready: true,
  updatedAt: at('2026-12-01T15:00:00Z'),
  asOf: '2026-12-01',
  cohorts: monthsFrom2024.map(cohort),
  months: monthsFrom2024.map((month, i) => ({
    month,
    active: 60 + ((i * 7) % 30),
    firstTimers: 20 + ((i * 3) % 11),
  })),
  years: [2024, 2025, 2026].flatMap((from) =>
    [2024, 2025, 2026]
      .filter((year) => year >= from)
      .map((year) => ({
        cohort: from,
        year,
        members: year === from ? 280 : 90,
        five: 40,
        twenty: 10,
      })),
  ),
  dormancy: monthsFrom2024.map((month, i) => ({
    month,
    dormant: 12 + (i % 5),
    returned: 4 + (i % 3),
  })),
  hosts: [2024, 2025, 2026].map((from) => ({
    cohort: from,
    hosts: 12,
    hosted1: 5,
    hosted2to4: 4,
    hosted5to19: 2,
    hosted20: 1,
    medianDays: 150,
  })),
  hostsOutside: 1,
};
export const TOP_HOST_NAMES = PEOPLE;
export const TOP_HOST_EVENTS: LeaderboardEvent[] = Array.from(
  { length: 40 },
  (_, i) => ({
    id: String(700 + i),
    title: 'Board games in Sampleville',
    status: 'PAST',
    // Six hosts, the first with the most; Sample Nico and Opal only this year.
    hostIds: [
      ['3001', '3002', '3001', '3003', '3001', '3002', '3004'][i % 7],
      ...(i > 34 ? ['3005'] : []),
      ...(i > 37 ? ['3006'] : []),
    ],
    day: new Date(Date.UTC(2025, 0, 10 + i * 17)).toISOString().slice(0, 10),
  }),
);

// ---- Features ----

const flag = (
  over: Partial<StoredFlag> & Pick<StoredFlag, 'key'>,
): StoredFlag => ({
  stage: 'off',
  percent: 0,
  version: 0,
  changedBy: null,
  changedAt: null,
  ...over,
});
/** Made up as well: which stage each feature is at on the real site is not said here. */
export const FLAGS: StoredFlag[] = [
  flag({
    key: 'hosting-path',
    stage: 'beta',
    version: 2,
    changedBy: LEADER,
    changedAt: at('2026-11-20T18:00:00Z'),
  }),
  flag({
    key: 'check-in',
    stage: 'on',
    version: 3,
    changedBy: OTHER_LEADER,
    changedAt: at('2026-11-10T18:00:00Z'),
  }),
  flag({
    key: 'event-fees',
    stage: 'percent',
    percent: 25,
    version: 4,
    changedBy: LEADER,
    changedAt: at('2026-11-25T18:00:00Z'),
  }),
];
export const BETA_TESTERS: BetaTester[] = ['3001', '3002'].map((id) => ({
  meetupMemberId: id,
  addedBy: LEADER,
  addedAt: at('2026-11-18T18:00:00Z'),
}));

/** What the step before a ban shows, by the made-up Meetup id typed. */
export function banEvents(memberId: string): BanEvents {
  const wren = {
    known: true as const,
    feesKnown: true,
    name: 'Sample Wren',
  };
  const boardGames = {
    id: '701',
    title: 'Sample Board Game Night',
    eventUrl: 'https://www.meetup.com/sample-group/events/701/',
    startsAt: '2027-01-10T03:00:00Z',
    endsAt: '2027-01-10T06:00:00.000Z',
    onNow: false,
    otherHosts: ['Sample Rowan'],
  };
  const hotPot = {
    id: '702',
    title: 'Sample Hot Pot Dinner',
    eventUrl: 'https://www.meetup.com/sample-group/events/702/',
    startsAt: '2027-01-16T02:30:00Z',
    endsAt: '2027-01-16T05:30:00.000Z',
    onNow: false,
    otherHosts: [],
  };
  if (memberId === '6103') {
    return { known: false };
  }
  if (memberId === '6102') {
    return { ...wren, events: [boardGames, hotPot] };
  }
  return {
    ...wren,
    events: [
      {
        ...hotPot,
        fee: {
          amountCents: 1500,
          own: true,
          paid: [
            { id: '6111', name: 'Sample Bao' },
            { id: '6112', name: 'Sample Linh' },
            { id: '6113', name: 'Sample Mei' },
          ],
          paidCents: 4500,
          saysPaid: 1,
        },
      },
    ],
  };
}
