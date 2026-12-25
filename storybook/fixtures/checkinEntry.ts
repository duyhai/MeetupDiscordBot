/**
 * What the ways in to check-in read, made up: which events are open, which
 * have ended, and who still needs a mark. Nobody here is a real member.
 */
import type { CheckinEntryDeps } from '../../src/lib/checkin/entry.js';
import { buildEventRsvps } from '../../src/lib/fees/rsvpRead.js';
import type { HostEvent } from '../../src/lib/hosts/hostEvents.js';

const HOUR = 3_600_000;

/** Every event runs two hours, with three people going and nobody marked. */
export function checkinEntry(
  events: readonly HostEvent[],
  now: Date,
): CheckinEntryDeps {
  return {
    features: { decide: async () => true },
    groupEvents: async () => [...events],
    event: async (eventId) => {
      const listed = events.find((e) => e.id === eventId);
      if (!listed) {
        throw new Error('no such made-up event');
      }
      const startsAt = new Date(listed.dateTime);
      return {
        ...buildEventRsvps({
          title: listed.title,
          startsAt,
          eventUrl: listed.eventUrl,
          hosts: listed.hosts.map((h) => ({
            meetupMemberId: h.id,
            name: h.name,
          })),
          rsvps: ['Ana', 'Bao', 'Dao'].map((name, i) => ({
            meetupMemberId: String(1001 + i),
            name: `Sample ${name}`,
            status: 'going' as const,
            guests: 0,
          })),
        }),
        eventId,
        endsAt: new Date(startsAt.getTime() + 2 * HOUR),
        venue: 'Sample Noodle House',
      };
    },
    store: async () => ({
      stateOf: async (eventId) => ({
        eventId,
        finishedAt: null,
        finishedBy: null,
      }),
      marksOf: async () => [],
    }),
    countedSince: async () => undefined,
    now: () => now,
    deadlineMs: 500,
  };
}

/** The event the check-in stories show: Sat, Dec 12 2026 at 6 PM. */
export const checkinNight = (host: { id: string; name: string }) => ({
  id: '900',
  title: 'Sample Dumpling Night',
  dateTime: '2026-12-13T02:00:00.000Z',
  eventUrl: 'https://www.meetup.com/g/events/900/',
  type: 'food' as const,
  counted: true,
  hosts: [host],
  city: 'Sampleville',
});
