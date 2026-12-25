/**
 * Made-up hosts, events and co-host requests for the host Home stories.
 * Nothing here is a real person or event.
 */
import { checkinNight } from './checkinEntry.js';
import { GAMES, NOODLES } from './pictures.js';

const NOW = new Date('2026-12-01T18:00:00Z');
const at = (day: number) => new Date(Date.UTC(2026, 11, day, 18)).toISOString();
const DAY_MS = 86_400_000;

const event = (
  id: string,
  title: string,
  day: number,
  type = 'food',
  picture?: string,
) => ({
  ...(picture === undefined ? {} : { tilePhotoUrl: picture }),
  id,
  title,
  dateTime: at(day),
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
  type,
  counted: true,
  hosts: [{ id: '4242', name: 'Dee' }],
  city: 'Sampleville',
});

const request = (over: Record<string, unknown>) => ({
  id: '7',
  eventId: '101',
  meetupMemberId: '5001',
  memberName: 'Sample Ann',
  note: null,
  status: 'pending',
  decisionNote: null,
  decidedBy: null,
  failure: null,
  baseline: null,
  leaving: null,
  version: 1,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

export interface HomeCase {
  events: ReturnType<typeof event>[];
  openings: { eventId: string; spots: number; version: number }[];
  requests: ReturnType<typeof request>[];
  /** Ids of events already announced. */
  announced?: string[];
  /** YYYY-MM-DD; December 1 unless set (June shows no Wrapped strip). */
  today?: string;
  name?: string;
  via?: 'discord' | 'meetup';
  linked?: boolean;
  /** The time on the page, when the day alone is not enough. */
  now?: Date;
  /** Host check-in is on for this host, who also hosted these before. */
  checkin?: { ended: ReturnType<typeof event>[] };
}

export const HOME_NOW = NOW;

/** Sat, Dec 12: check-in for that evening's event opened at 5 PM. */
const CHECKIN_DAY = {
  events: [
    checkinNight({ id: '4242', name: 'Dee' }),
    event('102', 'Sample board games', 17, 'games', GAMES),
  ],
  openings: [],
  requests: [],
  today: '2026-12-12',
};

export const HOME_CASES: Record<string, HomeCase> = {
  checkinToday: {
    ...CHECKIN_DAY,
    now: new Date('2026-12-12T18:00:00Z'),
    checkin: { ended: [] },
  },
  checkinOpen: {
    ...CHECKIN_DAY,
    now: new Date('2026-12-13T01:10:00Z'),
    checkin: { ended: [] },
  },
  checkinFinish: {
    ...CHECKIN_DAY,
    events: [event('102', 'Sample board games', 17, 'games', GAMES)],
    today: '2026-12-13',
    now: new Date('2026-12-13T18:00:00Z'),
    checkin: { ended: [checkinNight({ id: '4242', name: 'Dee' })] },
  },
  busy: {
    events: [
      event('101', 'Sample noodle night', 11, 'food', NOODLES),
      event('102', 'Sample board games', 17, 'games', GAMES),
      event('103', 'Sample winter hike', 20, 'outdoors'),
    ],
    openings: [
      { eventId: '101', spots: 2, version: 1 },
      { eventId: '103', spots: 1, version: 1 },
    ],
    requests: [
      request({ status: 'accepted' }),
      request({
        id: '8',
        meetupMemberId: '5002',
        memberName: 'Sample Ben',
        createdAt: new Date(NOW.getTime() - 2 * DAY_MS),
      }),
      request({
        id: '9',
        eventId: '103',
        meetupMemberId: '5003',
        memberName: 'Sample Cat',
        createdAt: new Date(NOW.getTime() - 3_600_000),
      }),
    ],
    announced: ['102'],
  },
  calm: {
    events: [
      event('101', 'Sample noodle night', 11, 'food', NOODLES),
      event('102', 'Sample board games', 17, 'games', GAMES),
    ],
    openings: [],
    requests: [],
    announced: ['102'],
  },
  none: { events: [], openings: [], requests: [], today: '2026-06-01' },
  notLinked: {
    events: [event('101', 'Sample noodle night', 11, 'food', NOODLES)],
    openings: [],
    requests: [],
    via: 'meetup',
    linked: false,
  },
  long: {
    events: [
      event(
        '101',
        'Sample end-of-year potluck, gift swap and karaoke night at the community hall (bring a dish to share)',
        11,
      ),
    ],
    openings: [{ eventId: '101', spots: 3, version: 1 }],
    requests: [
      request({
        id: '8',
        meetupMemberId: '5002',
        memberName: 'Sample Bartholomew Longlastname-Hyphenated',
        createdAt: new Date(NOW.getTime() - 9 * DAY_MS),
      }),
      request({
        id: '9',
        meetupMemberId: '5003',
        memberName: 'Sample Cat',
        status: 'needs_hand',
        leaving: 'stepped_down',
      }),
    ],
    name: 'Dee',
    via: 'meetup',
    linked: false,
  },
};
