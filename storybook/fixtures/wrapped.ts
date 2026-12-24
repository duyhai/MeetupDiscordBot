/**
 * A made-up year for the Wrapped story. Nothing here is a real person,
 * event or count; the companions' ids are short made-up words, not Discord
 * ids, and their names are "Sample ..." like everyone else's.
 */
import { WRAPPED_STATS_VERSION } from '../../src/lib/wrapped/cache.js';

const event = (id: string, iso: string, title: string) => ({
  id,
  title,
  dateTime: iso,
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
});

const attended = [
  event('3001', '2026-01-17T19:00:00-08:00', 'Sample noodle night'),
  event('3002', '2026-02-07T11:00:00-08:00', 'Sample winter hike'),
  event('3003', '2026-03-14T18:00:00-07:00', 'Sample board games'),
  event('3004', '2026-04-04T18:00:00-07:00', 'Sample karaoke'),
  event('3005', '2026-06-06T12:00:00-07:00', 'Sample picnic'),
  event('3006', '2026-06-13T18:00:00-07:00', 'Sample dumpling crawl'),
  event('3007', '2026-06-20T10:00:00-07:00', 'Sample gallery walk'),
  event('3008', '2026-06-27T18:00:00-07:00', 'Sample board games'),
  event('3009', '2026-08-15T18:00:00-07:00', 'Sample night market'),
  event('3010', '2026-09-12T10:00:00-07:00', 'Sample pickleball'),
  event('3011', '2026-10-24T18:00:00-07:00', 'Sample hot pot'),
  event('3012', '2026-11-14T18:00:00-08:00', 'Sample book swap'),
];
const hosted = [
  event('3101', '2026-05-09T18:00:00-07:00', 'Sample noodle night'),
  event('3102', '2026-07-11T18:00:00-07:00', 'Sample board games'),
  event('3103', '2026-11-21T11:00:00-08:00', 'Sample winter hike'),
];

export const WRAPPED_NOW = new Date('2026-12-01T18:00:00Z');
export const WRAPPED_EVENTS = { attended, hosted };
export const WRAPPED_NAMES: Record<string, string> = {
  'sample-ann': 'Sample Ann',
  'sample-bo': 'Sample Bo',
  'sample-cy': 'Sample Cy',
};

export const WRAPPED = {
  meetupId: '4242',
  stats: {
    year: 2026,
    firstEvent: event('2900', '2024-03-02T10:00:00-08:00', 'Sample first hike'),
    attendedThisYear: attended.length,
    attendedAllTime: 40,
    topTypes: [
      {
        type: 'food',
        count: 5,
        firstEvents: [
          event('2901', '2024-04-06T18:00:00-07:00', 'Sample noodle night'),
          event('2902', '2024-05-11T18:00:00-07:00', 'Sample hot pot'),
        ],
        cohort: {
          named: [
            { discordUserId: 'sample-ann', earlyCount: 2, sharedCount: 4 },
            { discordUserId: 'sample-bo', earlyCount: 1, sharedCount: 2 },
          ],
          otherCount: 6,
        },
      },
      {
        type: 'games',
        count: 4,
        firstEvents: [
          event('2903', '2025-02-01T19:00:00-08:00', 'Sample board games'),
        ],
        cohort: { named: [], otherCount: 0 },
      },
      {
        type: 'outdoors',
        count: 3,
        firstEvents: [],
        cohort: { named: [], otherCount: 0 },
      },
    ],
    hosting: {
      thisYear: hosted.length,
      allTime: 7,
      topThisYear: [
        { event: hosted[0], attendance: 22 },
        { event: hosted[1], attendance: 14 },
        { event: hosted[2], attendance: 9 },
      ],
      allTimeBest: { event: hosted[0], attendance: 22 },
    },
    busiestMonth: { month: 5, count: 4, events: attended.slice(4, 8) },
    longestStreakMonths: 4,
    activeYears: [2024, 2025, 2026],
  },
  companions: {
    named: [
      {
        discordUserId: 'sample-ann',
        sharedCount: 6,
        sharedEvents: attended.slice(0, 3),
      },
      { discordUserId: 'sample-bo', sharedCount: 4 },
      { discordUserId: 'sample-cy', sharedCount: 3 },
    ],
    otherCount: 31,
  },
  builtAt: '2026-12-01T17:00:00.000Z',
  builtFrom: 'snapshot',
  statsVersion: WRAPPED_STATS_VERSION,
};
