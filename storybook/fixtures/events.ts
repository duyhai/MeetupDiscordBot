/**
 * Made-up group events for the Calendar and My hosting stories, and one
 * made-up event request. This repository and the built previews are public:
 * nothing here is a real person, event, place or photo.
 */
export const EVENTS_NOW = new Date('2026-12-01T18:00:00Z');

const HOSTS = [
  { id: '4242', name: 'Dee' },
  { id: '4301', name: 'Sample Bo' },
  { id: '4302', name: 'Sample Cy' },
];

const KINDS = [
  ['Sample noodle night', 'food'],
  ['Sample board games', 'games'],
  ['Sample winter hike', 'outdoors'],
  ['Sample pickleball', 'active'],
  ['Sample gallery walk', 'arts'],
  ['Sample karaoke', 'nightlife'],
  ['Sample book swap', 'learning'],
  ['Sample coffee hour', 'social'],
] as const;

/**
 * One event every five days from February 2026 to January 2027, at 6 pm or
 * noon Pacific; every other one is hosted by the story's host (id 4242).
 */
export const GROUP_EVENTS = Array.from({ length: 70 }, (_, i) => {
  const [title, type] = KINDS[i % KINDS.length];
  const when = new Date(Date.UTC(2026, 1, 3 + i * 5, i % 3 === 0 ? 20 : 2));
  return {
    id: String(2000 + i),
    title: i === 12 ? `${title} (cancelled)` : title,
    dateTime: when.toISOString(),
    eventUrl: `https://www.meetup.com/g/events/${2000 + i}/`,
    type,
    counted: i !== 12,
    hosts: [HOSTS[i % 2 === 0 ? 0 : 1 + (i % 4 === 1 ? 0 : 1)]],
    city: 'Sampleville',
  };
});

interface Filter {
  status?: readonly string[];
  hostId?: string;
  afterDateTime?: string;
  beforeDateTime?: string;
}

/** What Meetup's event list would answer, from the made-up events. */
export async function fetchGroupEvents(filter: Filter) {
  const now = EVENTS_NOW.getTime();
  return GROUP_EVENTS.filter((event) => {
    const at = new Date(event.dateTime).getTime();
    const status = at < now ? 'PAST' : 'ACTIVE';
    return (
      (!filter.status || filter.status.includes(status)) &&
      (!filter.hostId || event.hosts.some((h) => h.id === filter.hostId)) &&
      (!filter.afterDateTime || at >= Date.parse(filter.afterDateTime)) &&
      (!filter.beforeDateTime || at < Date.parse(filter.beforeDateTime))
    );
  });
}

const request = (over: Record<string, unknown>) => ({
  id: '31',
  kind: 'fresh',
  sourceEventId: null,
  title: 'Sample dumpling crawl',
  description: 'A made-up walk between three made-up dumpling shops.',
  startLocal: '2026-12-19T18:00',
  duration: 'PT2H',
  rsvpLimit: 12,
  guestLimit: 1,
  featuredPhotoId: null,
  venueId: null,
  howToFindUs: 'Look for the paper dumpling on the table.',
  meetupMemberId: '4242',
  discordUserId: null,
  hostName: 'Dee Sample',
  tier: 'regular',
  source: 'web',
  cohostSpots: 1,
  discordPost: null,
  status: 'pending',
  denyReason: null,
  failure: null,
  decidedBy: null,
  decidedAt: null,
  meetupEventId: null,
  eventUrl: null,
  version: 1,
  createdAt: new Date(EVENTS_NOW.getTime() - 86_400_000),
  updatedAt: new Date(EVENTS_NOW.getTime() - 86_400_000),
  ...over,
});

/** The host's own event requests: one waiting, one published. */
export const EVENT_REQUESTS = [
  request({}),
  request({
    id: '30',
    title: 'Sample noodle night',
    startLocal: '2026-12-11T18:00',
    status: 'published',
    decidedBy: 'system',
    decidedAt: EVENTS_NOW,
    meetupEventId: '101',
    eventUrl: 'https://www.meetup.com/g/events/101/',
  }),
];
