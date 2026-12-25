/**
 * Made-up people and one made-up event for the check-in page's stories.
 * Nobody here is a real member, and the "photos" are drawn, never a real
 * picture.
 */
import type { NoShowSide } from '../../src/lib/checkin/forgive.js';
import {
  CheckinView,
  buildCheckinView,
} from '../../src/lib/checkin/service.js';
import type {
  CheckinAnswer,
  CheckinMark,
  CheckinNoteRecord,
} from '../../src/lib/checkin/types.js';
import { buildEventRsvps } from '../../src/lib/fees/rsvpRead.js';
import type { CheckinPageContext } from '../../src/web/host/checkinPage.js';

export const CHECKIN_EVENT = '900';
const HOST = '4242';
/** Sat, Dec 12 2026, 6:00 PM to 8:00 PM Pacific. */
const START = new Date('2026-12-13T02:00:00Z');
const END = new Date('2026-12-13T04:00:00Z');
const HOUR = 3_600_000;

const PEOPLE = [
  'Ana',
  'Bao',
  'Dao',
  'Hana',
  'Jun',
  'Kai',
  'Linh',
  'Mei',
  'Minh',
  'Riya',
  'Theo',
  'Yuki',
];
const id = (name: string) => String(1001 + PEOPLE.indexOf(name));
/** Not photo-checked yet; Riya has no photo on Meetup. */
const UNCHECKED = ['Ana', 'Kai', 'Riya'];
const NO_PHOTO = ['Riya'];

const mark = (name: string, answer: CheckinAnswer): CheckinMark => ({
  eventId: CHECKIN_EVENT,
  memberId: id(name),
  answer,
  markedBy: HOST,
  markedAt: START,
});
/** Nobody marked the host: opening check-in did. */
const HOST_COUNTED: CheckinMark = {
  eventId: CHECKIN_EVENT,
  memberId: HOST,
  answer: 'here',
  markedBy: HOST,
  markedAt: START,
  automatic: true,
};
const MID = [
  mark('Ana', 'matched'),
  mark('Kai', 'not-sure'),
  mark('Bao', 'here'),
  mark('Dao', 'here'),
  mark('Hana', 'here'),
  mark('Linh', 'no-show'),
  mark('Minh', 'here'),
];
const MOST = [...MID, mark('Riya', 'here'), mark('Theo', 'no-show')];
const ALL = [
  ...MOST,
  mark('Jun', 'here'),
  mark('Mei', 'here'),
  mark('Yuki', 'here'),
];

interface Case {
  marks?: CheckinMark[];
  now?: Date;
  finished?: boolean;
  going?: string[];
  notes?: CheckinNoteRecord[];
  ctx?: Partial<CheckinPageContext>;
  /** Marks waiting on the phone, with the site out of reach. */
  offline?: { m: string; a: string; t: number }[];
  /** Another name for someone on the list. */
  rename?: Record<string, string>;
  /** The photo store cannot be read. */
  photosDown?: boolean;
  /** The host is on the going list too. */
  hostGoing?: boolean;
  /** The "not sure" notes did not reach leadership. */
  untold?: boolean;
  /** Marks from Meetup and from here both count: the answers so far. */
  noShows?: Partial<NoShowSide> | 'down';
  /** What Meetup itself says of someone, by name. */
  meetup?: Record<string, 'no-show' | 'attended'>;
  /** The person whose Forgive window is open. */
  asks?: string;
}

const DURING = new Date(START.getTime() + 20 * 60_000);
const AFTER = new Date(END.getTime() + 20 * 60_000);
const CLOSED = new Date(END.getTime() + 8 * 24 * HOUR);
const LEADER = '8001';
const AS_LEADER: Partial<CheckinPageContext> = {
  viewerId: LEADER,
  via: 'leadership',
  corrects: 'yes',
};
/** Theo's no-show, corrected by leadership after check-in had closed. */
const CORRECTED = ALL.map((m) =>
  m.memberId === id('Theo')
    ? {
        ...m,
        answer: 'here' as const,
        markedBy: LEADER,
        markedAt: CLOSED,
      }
    : m,
);

const COHOST = '4343';
type Forgiveness = NoShowSide['forgiveness'][number];
type Decision = NoShowSide['decisions'][number];
const forgave = (
  name: string,
  over: Partial<Forgiveness> = {},
): Forgiveness => ({
  eventId: CHECKIN_EVENT,
  memberId: id(name),
  forgiven: true,
  role: 'host',
  by: HOST,
  at: AFTER,
  version: 1,
  ...over,
});
const counted = (name: string, over: Partial<Decision> = {}): Decision => ({
  eventId: CHECKIN_EVENT,
  memberId: id(name),
  counts: true,
  meetupSaid: 'no-show',
  siteSaid: 'here',
  by: '0',
  at: AFTER,
  version: 1,
  ...over,
});
const NEXT_DAY = new Date(END.getTime() + 20 * HOUR);
const with_ = (over: Record<string, CheckinAnswer | null>) =>
  ALL.flatMap((m) => {
    const name = PEOPLE.find((p) => id(p) === m.memberId) ?? '';
    const answer = name in over ? over[name] : m.answer;
    return answer === null ? [] : [{ ...m, answer }];
  });
/** The day after: one forgiven with a reason, one by a co-host, one only on Meetup. */
const DAY_LATER: Case = {
  now: NEXT_DAY,
  finished: true,
  marks: with_({ Mei: 'no-show', Jun: null, Ana: 'no-show' }),
  meetup: { Jun: 'no-show' },
  noShows: {
    forgiveness: [
      forgave('Linh', { reason: 'The car broke down.' }),
      forgave('Theo', { by: COHOST }),
    ],
  },
};
/** The day after: Linh is Here on our site and a no-show on Meetup. */
const HERE_DIFFERS: Case = {
  now: NEXT_DAY,
  finished: true,
  marks: with_({ Linh: 'here', Theo: 'here' }),
  meetup: { Linh: 'no-show' },
  noShows: {},
};
/** The day after: Linh is a no-show on our site, and attended on Meetup. */
const NO_SHOW_DIFFERS: Case = {
  now: NEXT_DAY,
  finished: true,
  marks: with_({ Linh: 'no-show', Theo: 'here' }),
  meetup: { Linh: 'attended' },
  noShows: {},
};
/** Everything the Leadership Team or Meetup can have said. */
const ANSWERED: Case = {
  now: NEXT_DAY,
  finished: true,
  marks: with_({
    Bao: 'no-show',
    Dao: 'no-show',
    Mei: 'no-show',
    Jun: 'no-show',
  }),
  meetup: {
    Linh: 'no-show',
    Mei: 'attended',
    Yuki: 'no-show',
    Hana: 'no-show',
    Jun: 'attended',
  },
  noShows: {
    decisions: [
      counted('Linh'),
      counted('Hana', { beforeMark: true }),
      counted('Mei', {
        counts: false,
        meetupSaid: 'attended',
        siteSaid: 'no-show',
      }),
    ],
    forgiveness: [
      forgave('Theo', { role: 'leadership', by: '0' }),
      forgave('Dao', { role: 'leadership', by: '0', forgiven: false }),
    ],
  },
};

export const CHECKIN_CASES: Record<string, Case> = {
  door: { now: DURING },
  mid: { now: DURING, marks: MID, ctx: { marked: id('Minh') } },
  change: { now: DURING, marks: MID, ctx: { change: id('Linh') } },
  noted: {
    now: DURING,
    marks: MID,
    notes: [{ id: '1', kind: 'not-on-list', memberId: null, person: 1 }],
    ctx: { noted: 'sent', note: '1' },
  },
  // Words were added three times: the field is gone.
  notedFull: {
    now: DURING,
    marks: MID,
    notes: [
      { id: '1', kind: 'not-on-list', memberId: null, person: 1 },
      { id: '2', kind: 'not-on-list-add', memberId: null, person: 1 },
      { id: '3', kind: 'not-on-list-add', memberId: null, person: 1 },
      { id: '4', kind: 'not-on-list-add', memberId: null, person: 1 },
    ],
    ctx: { noted: 'sent', note: '1' },
  },
  offline: {
    now: DURING,
    marks: MID,
    offline: [
      { m: id('Jun'), a: 'here', t: 1 },
      { m: id('Mei'), a: 'no-show', t: 2 },
    ],
  },
  unmarked: { now: AFTER, marks: MOST },
  ready: { now: AFTER, marks: ALL },
  // The last person was just marked: the confirmation and Finish together.
  lastMarked: { now: AFTER, marks: ALL, ctx: { marked: id('Mei') } },
  finished: { now: AFTER, marks: ALL, finished: true },
  before: { now: new Date(START.getTime() - 26 * HOUR) },
  empty: { now: new Date(START.getTime() - 26 * HOUR), going: [] },
  closed: {
    now: new Date(END.getTime() + 8 * 24 * HOUR),
    marks: ALL,
    finished: true,
  },
  leadership: { now: DURING, marks: MID, ctx: { via: 'leadership' } },
  // A 43-letter name with no space, just marked: Undo must stay in reach.
  longName: {
    now: DURING,
    marks: MID,
    rename: { Minh: 'Sampleabcdefghijklmnopqrstuvwxyzabcdefghijk' },
    ctx: { marked: id('Minh') },
  },
  // The same name among those still to mark, in the Finish card.
  longNameLeft: {
    now: AFTER,
    marks: MOST,
    rename: { Jun: 'Sampleabcdefghijklmnopqrstuvwxyzabcdefghijk' },
  },
  // A mark that waited on the phone until after Finish.
  finishedWaiting: {
    now: AFTER,
    marks: ALL,
    finished: true,
    offline: [{ m: id('Jun'), a: 'no-show', t: 1 }],
  },
  // The photo store cannot be read: said once, nobody "has no photo".
  photosDown: { now: DURING, photosDown: true },
  // The "not sure" note did not go, and neither did a not-on-the-list one.
  noteNotSent: {
    now: DURING,
    marks: MID,
    untold: true,
    ctx: { noted: 'failed' },
  },
  // The host is on the list and was counted as here when they opened this.
  ownRow: { now: DURING, marks: [...MID, HOST_COUNTED], hostGoing: true },
  // The same, as their co-host sees it: with a Change link.
  hostRowForCohost: {
    now: DURING,
    marks: [...MID, HOST_COUNTED],
    hostGoing: true,
    ctx: { viewerId: '4343' },
  },
  // The host first opened it after the event: someone else marks them.
  ownRowUnmarked: { now: AFTER, marks: ALL, hostGoing: true },
  // A week later, with someone who was marked and then left the list.
  closedLeft: {
    now: new Date(END.getTime() + 8 * 24 * HOUR),
    marks: ALL,
    finished: true,
    going: PEOPLE.filter((p) => p !== 'Bao'),
  },
  // The same for leadership, who can still correct a mark: one was, late.
  closedLeadership: {
    now: CLOSED,
    marks: CORRECTED,
    finished: true,
    going: PEOPLE.filter((p) => p !== 'Bao'),
    ctx: { ...AS_LEADER, marked: id('Theo') },
  },
  closedChange: {
    now: CLOSED,
    marks: ALL,
    finished: true,
    ctx: { ...AS_LEADER, change: id('Linh') },
  },
  // Forgiving a no-show. Just marked:
  forgive: {
    now: DURING,
    marks: MID,
    noShows: {},
    ctx: { marked: id('Linh') },
  },
  forgiveWindow: { now: DURING, marks: MID, noShows: {}, asks: id('Linh') },
  forgiven: {
    now: DURING,
    marks: MID,
    noShows: {
      forgiveness: [forgave('Linh', { reason: 'The car broke down.' })],
    },
    ctx: { forgave: id('Linh') },
  },
  forgiveTakenBack: {
    now: DURING,
    marks: MID,
    noShows: { forgiveness: [forgave('Linh', { forgiven: false })] },
    ctx: { tookBack: id('Linh') },
  },
  forgiveNotSaved: {
    now: DURING,
    marks: MID,
    noShows: {},
    ctx: {
      forgiveFailed: {
        memberId: id('Linh'),
        forgive: true,
        message:
          'That did not save. This no-show still counts. Please try again.',
        reason: 'The car broke down.',
      },
    },
  },
  forgiveDayLater: DAY_LATER,
  // The same as their co-host sees it.
  forgiveDayLaterCohost: { ...DAY_LATER, ctx: { viewerId: COHOST } },
  forgiveAnswered: ANSWERED,
  // No-show pressed again on the ones leadership had answered.
  forgiveSameAnswer: {
    ...ANSWERED,
    ctx: { edit: true, marked: id('Mei') },
  },
  // Here on our site and a no-show on Meetup, then the other way round.
  forgiveHere: HERE_DIFFERS,
  forgiveHereWindow: { ...HERE_DIFFERS, asks: id('Linh') },
  forgiveHereDone: {
    ...HERE_DIFFERS,
    noShows: { forgiveness: [forgave('Linh')] },
    ctx: { forgave: id('Linh') },
  },
  forgiveHereCohost: {
    ...HERE_DIFFERS,
    noShows: { forgiveness: [forgave('Linh')] },
    ctx: { viewerId: COHOST },
  },
  forgiveHereLeadership: {
    ...HERE_DIFFERS,
    noShows: { forgiveness: [forgave('Linh', { role: 'leadership' })] },
  },
  forgiveHereTakenBack: {
    ...HERE_DIFFERS,
    noShows: {
      forgiveness: [forgave('Linh', { role: 'leadership', forgiven: false })],
    },
  },
  forgiveNoShow: NO_SHOW_DIFFERS,
  forgiveNoShowWindow: { ...NO_SHOW_DIFFERS, asks: id('Linh') },
  forgiveNoShowDone: {
    ...NO_SHOW_DIFFERS,
    noShows: { forgiveness: [forgave('Linh')] },
    ctx: { forgave: id('Linh') },
  },
  forgiveClosed: { ...DAY_LATER, now: CLOSED },
  forgiveLeadership: {
    ...DAY_LATER,
    ctx: { viewerId: LEADER, via: 'leadership' },
  },
  forgiveOwn: {
    now: AFTER,
    hostGoing: true,
    marks: [
      ...ALL,
      {
        ...mark('Ana', 'no-show'),
        memberId: HOST,
        markedBy: COHOST,
      },
    ],
    noShows: {},
  },
  forgiveDown: { now: AFTER, marks: ALL, noShows: 'down' },
  // During the event: the mark of someone who left the list.
  leftChange: {
    now: DURING,
    marks: MID,
    going: PEOPLE.filter((p) => p !== 'Linh'),
    ctx: { ...AS_LEADER, change: id('Linh') },
  },
};

export function checkinCase(name: string | undefined): {
  view: CheckinView;
  ctx: Partial<CheckinPageContext>;
  offline: Case['offline'];
  asks: Case['asks'];
} {
  const c = CHECKIN_CASES[name ?? 'door'] ?? CHECKIN_CASES.door;
  const marks = c.marks ?? [];
  const going = c.going ?? PEOPLE;
  const event = {
    ...buildEventRsvps({
      title: 'Sample Dumpling Night',
      startsAt: START,
      eventUrl: 'https://www.meetup.com/sample-group/events/900/',
      hosts: [
        { meetupMemberId: HOST, name: 'Sample Dee' },
        { meetupMemberId: COHOST, name: 'Sample Rowan' },
      ],
      rsvps: [
        ...(c.hostGoing
          ? [
              {
                meetupMemberId: HOST,
                name: 'Sample Dee',
                status: 'going' as const,
                guests: 0,
              },
            ]
          : []),
        ...going.map((name_) => ({
          meetupMemberId: id(name_),
          name: c.rename?.[name_] ?? `Sample ${name_}`,
          status: 'going' as const,
          guests: name_ === 'Dao' ? 1 : 0,
        })),
      ],
    }),
    eventId: CHECKIN_EVENT,
    endsAt: END,
    venue: 'Sample Noodle House',
    meetupSays: new Map(
      Object.entries(c.meetup ?? {}).map(([name_, said]) => [id(name_), said]),
    ),
  };
  const view = buildCheckinView({
    eventId: CHECKIN_EVENT,
    event,
    marks,
    checked: new Set([
      ...PEOPLE.filter((p) => !UNCHECKED.includes(p)).map(id),
      ...marks.filter((m) => m.answer === 'matched').map((m) => m.memberId),
    ]),
    state: {
      eventId: CHECKIN_EVENT,
      finishedAt: c.finished ? END : null,
      finishedBy: c.finished ? HOST : null,
    },
    photos: new Set(
      c.photosDown ? [] : PEOPLE.filter((p) => !NO_PHOTO.includes(p)).map(id),
    ),
    photosDown: c.photosDown,
    names: new Map(PEOPLE.map((p) => [id(p), `Sample ${p}`])),
    notes: [
      ...(c.notes ?? []),
      // A "not sure" answer told leadership, unless the case says it did not.
      ...(c.untold
        ? []
        : marks
            .filter((m) => m.answer === 'not-sure')
            .map((m, i) => ({
              id: String(101 + i),
              kind: 'not-sure' as const,
              memberId: m.memberId,
            }))),
    ],
    noShows:
      typeof c.noShows !== 'object'
        ? c.noShows
        : {
            since: new Date(START.getTime() - 24 * HOUR),
            decisions: [],
            forgiveness: [],
            ...c.noShows,
          },
    now: c.now ?? DURING,
  });
  return { view, ctx: c.ctx ?? {}, offline: c.offline, asks: c.asks };
}

const BACK = ['#f1b27a', '#93bde0', '#a7cf8c', '#f3d06a', '#c2a5dc', '#f0a3b4'];
const SKIN = ['#f0c8a0', '#dca679', '#c48a5c', '#f4d6b6'];
const TOP = ['#3c5a7e', '#79404a', '#2f6d5d', '#69509a', '#875a22'];
const HAIR = ['#2a2018', '#3b2b1d', '#1d1d23', '#4b3627'];

/**
 * A drawn stand-in for a member's photo, as a data: address (the previews
 * allow those). Colours follow the member id, so a person looks the same
 * in every story.
 */
export function drawnPhoto(memberId: string): string {
  const n = Number(memberId) || 0;
  const pick = (list: string[], step: number) =>
    list[Math.floor(n / step) % list.length];
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<rect width="64" height="64" fill="${pick(BACK, 1)}"/>` +
    `<ellipse cx="32" cy="64" rx="25" ry="20" fill="${pick(TOP, 1)}"/>` +
    `<rect x="27" y="35" width="10" height="11" rx="4" fill="${pick(SKIN, 1)}"/>` +
    `<circle cx="32" cy="27" r="12" fill="${pick(SKIN, 1)}"/>` +
    `<path d="M19 27a13 13 0 0 1 26 0c-3-6-8-8-13-8s-10 2-13 8z" fill="${pick(HAIR, 1)}"/>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
