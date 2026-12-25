/**
 * Invented people and one invented event for the check-in tests. Nobody
 * here is a real member; ids are made up.
 */
import {
  CheckinEvent,
  buildCheckinView,
} from '../../../src/lib/checkin/service.js';
import type {
  CheckinAnswer,
  CheckinMark,
  CheckinNoteRecord,
} from '../../../src/lib/checkin/types.js';
import { buildEventRsvps } from '../../../src/lib/fees/rsvpRead.js';

export const EVENT_ID = '900';
export const HOST_ID = '4242';
export const COHOST_ID = '4343';
/** Sat, Dec 12 2026, 6:00 PM to 8:00 PM Pacific. */
export const START = new Date('2026-12-13T02:00:00Z');
export const END = new Date('2026-12-13T04:00:00Z');
export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

export const PEOPLE = [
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
] as const;
export type Person = (typeof PEOPLE)[number];
export const idOf = (name: Person): string =>
  String(1001 + PEOPLE.indexOf(name));
/** Not yet photo-checked. Riya has no photo on Meetup. */
export const UNCHECKED: Person[] = ['Ana', 'Kai', 'Riya'];
export const NO_PHOTO: Person[] = ['Riya'];

export function sampleEvent(
  over: {
    going?: readonly Person[];
    guests?: Partial<Record<Person, number>>;
    hostsGoing?: boolean;
    rename?: Partial<Record<Person, string>>;
    title?: string;
    venue?: string | null;
  } = {},
): CheckinEvent {
  const hosts = [
    { meetupMemberId: HOST_ID, name: 'Sample Dee' },
    { meetupMemberId: COHOST_ID, name: 'Sample Cho' },
  ];
  return {
    ...buildEventRsvps({
      title: over.title ?? 'Sample Dumpling Night',
      startsAt: START,
      eventUrl: 'https://www.meetup.com/sample-group/events/900/',
      hosts,
      rsvps: [
        ...(over.hostsGoing
          ? hosts.map((h) => ({ ...h, status: 'going' as const, guests: 0 }))
          : []),
        ...(over.going ?? PEOPLE).map((name) => ({
          meetupMemberId: idOf(name),
          name: over.rename?.[name] ?? `Sample ${name}`,
          status: 'going' as const,
          guests: over.guests?.[name] ?? (name === 'Dao' ? 1 : 0),
        })),
      ],
    }),
    eventId: EVENT_ID,
    endsAt: END,
    venue: over.venue === undefined ? 'Sample Noodle House' : over.venue,
  };
}

export const markOf = (
  name: Person,
  answer: CheckinAnswer,
  markedBy = HOST_ID,
): CheckinMark => ({
  eventId: EVENT_ID,
  memberId: idOf(name),
  answer,
  markedBy,
  markedAt: START,
});

/** The picture's "mid event": seven of twelve marked. */
export const MID_MARKS: CheckinMark[] = [
  markOf('Ana', 'matched'),
  markOf('Kai', 'not-sure'),
  markOf('Bao', 'here'),
  markOf('Dao', 'here'),
  markOf('Hana', 'here'),
  markOf('Linh', 'no-show'),
  markOf('Minh', 'here'),
];
export const ALL_MARKS: CheckinMark[] = [
  ...MID_MARKS,
  markOf('Riya', 'here'),
  markOf('Theo', 'no-show'),
  markOf('Jun', 'here'),
  markOf('Mei', 'here'),
  markOf('Yuki', 'here'),
];

export function sampleView(
  over: {
    event?: CheckinEvent;
    marks?: CheckinMark[];
    finished?: boolean;
    now?: Date;
    noShows?: Parameters<typeof buildCheckinView>[0]['noShows'];
    notes?: CheckinNoteRecord[];
    names?: Map<string, string>;
  } = {},
) {
  const marks = over.marks ?? [];
  const matched = new Set(
    marks.filter((m) => m.answer === 'matched').map((m) => m.memberId),
  );
  return buildCheckinView({
    eventId: EVENT_ID,
    event: over.event ?? sampleEvent(),
    marks,
    checked: new Set([
      HOST_ID,
      COHOST_ID,
      ...PEOPLE.filter((p) => !UNCHECKED.includes(p)).map(idOf),
      ...matched,
    ]),
    state: {
      eventId: EVENT_ID,
      finishedAt: over.finished ? END : null,
      finishedBy: over.finished ? HOST_ID : null,
    },
    photos: new Set(PEOPLE.filter((p) => !NO_PHOTO.includes(p)).map(idOf)),
    notes: over.notes ?? [],
    names: over.names,
    noShows: over.noShows,
    now: over.now ?? START,
  });
}
