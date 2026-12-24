import { GqlMeetupClient } from '../../../src/lib/client/meetup/gqlClient.js';
import {
  BaseUserInfo,
  Event,
  EventStatus,
  GroupEventFilter,
  MemberRsvpFilter,
  Rsvp,
  RsvpFilter,
} from '../../../src/lib/client/meetup/types.js';
import { FakeSuspension } from './fakeSuspensions.js';

// Invented people and events for the no-show tests: one small group whose
// Meetup answers all come from the same table of RSVPs, so the month's list,
// a member's own history and a single event's list can never disagree by
// accident.

export const sampleMember = (id: string): BaseUserInfo => ({
  id,
  name: `Sample ${id}`,
  memberUrl: `https://www.meetup.com/members/${id}/`,
  gender: 'NONE',
});

export const sampleEvent = (
  id: string,
  dateTime: string,
  over: { title?: string; status?: EventStatus } = {},
): Event => ({
  id,
  title: over.title ?? `Sample event ${id}`,
  dateTime,
  eventUrl: `https://www.meetup.com/sample-group/events/${id}/`,
  maxTickets: 10,
  status: over.status ?? 'PAST',
  eventHosts: [{ member: sampleMember('4242') }],
});

type Status = Rsvp['status'];
const page = <T>(nodes: T[]) => ({
  edges: nodes.map((node) => ({ node })),
  pageInfo: {
    hasNextPage: false,
    hasPreviousPage: false,
    startCursor: '',
    endCursor: '',
  },
  totalCount: nodes.length,
});

/** A small Meetup. Every call is recorded as `method:id`. */
export class NoShowWorld {
  readonly calls: string[] = [];

  /** Members who are no longer in the group. */
  readonly left = new Set<string>();

  /** Methods (or `method:id`) that fail. */
  readonly broken = new Set<string>();

  private readonly events = new Map<string, Event>();

  private readonly rsvps = new Map<string, Map<string, Status>>();

  event(event: Event, rsvps: Record<string, Status> = {}): this {
    this.events.set(event.id, event);
    this.rsvps.set(event.id, new Map(Object.entries(rsvps)));
    return this;
  }

  /** `null` takes the person off the event's list. */
  set(eventId: string, memberId: string, status: Status | null): this {
    if (status === null) {
      this.rsvps.get(eventId)?.delete(memberId);
    } else {
      this.rsvps.get(eventId)?.set(memberId, status);
    }
    return this;
  }

  /** Meetup has no such event any more. */
  remove(eventId: string): this {
    this.events.delete(eventId);
    return this;
  }

  callsTo(method: string): string[] {
    return this.calls.filter((call) => call.startsWith(`${method}:`));
  }

  private called(method: string, id: string): void {
    this.calls.push(`${method}:${id}`);
    if (this.broken.has(method) || this.broken.has(`${method}:${id}`)) {
      throw new Error(`${method} failed`);
    }
  }

  client(): GqlMeetupClient {
    return {
      getGroupEvents: async (_page: unknown, filter: GroupEventFilter = {}) => {
        this.called('getGroupEvents', filter.hostId ?? 'group');
        const from = Date.parse(filter.afterDateTime ?? '2000-01-01');
        const to = Date.parse(filter.beforeDateTime ?? '2100-01-01');
        const found = [...this.events.values()].filter((e) => {
          const at = Date.parse(e.dateTime);
          return (
            at >= from &&
            at <= to &&
            (filter.status ?? [e.status]).includes(e.status) &&
            (filter.hostId === undefined ||
              e.eventHosts.some((h) => h.member.id === filter.hostId))
          );
        });
        return { groupByUrlname: { id: 'g', events: page(found) } };
      },
      getEventRsvps: async (
        eventId: string,
        _page: unknown,
        filter?: RsvpFilter,
      ) => {
        this.called('getEventRsvps', eventId);
        const rsvps = [...(this.rsvps.get(eventId) ?? [])]
          .filter(([, status]) =>
            (filter?.rsvpStatus ?? [status]).includes(status),
          )
          .map(([id, status]) => ({ member: sampleMember(id), status }));
        return { event: { id: eventId, rsvps: page(rsvps) } };
      },
      getMemberRsvpEvents: async (
        memberId: string,
        _groupId: string,
        filter: MemberRsvpFilter,
      ) => {
        this.called('getMemberRsvpEvents', memberId);
        if (this.left.has(memberId)) {
          return undefined;
        }
        return [...this.events.values()]
          .filter(
            (e) =>
              e.status === 'PAST' &&
              filter.rsvpStatus.includes(
                this.rsvps.get(e.id)?.get(memberId) ?? 'NO',
              ),
          )
          .map(({ id, title, dateTime, eventUrl }) => ({
            id,
            title,
            dateTime,
            eventUrl,
          }));
      },
      getEventForFees: async (eventId: string) => {
        this.called('getEventForFees', eventId);
        const found = this.events.get(eventId);
        return found ? { ...found, group: { id: 'g' } } : null;
      },
      getGroupMembersByIds: async (ids: string[]) => {
        this.called('getGroupMembersByIds', ids.join(','));
        return ids.filter((id) => !this.left.has(id)).map(sampleMember);
      },
    } as unknown as GqlMeetupClient;
  }
}

export const SEPTEMBER_2026 = { year: 2026, month: 9 };
export const SEPTEMBER_ASOF = new Date('2026-10-01T07:00:00.000Z');
export const SEPTEMBER_CUTOFF = new Date('2026-10-01T00:00:00.000Z');

/** Suspended after the no-show on September 5: that one is used up. */
export const PINNED_SUSPENSIONS: FakeSuspension[] = [
  { memberId: '1007', suspendedDay: '2026-09-10', durationDays: 30 },
];

/**
 * The pinned month: one of everything today's report can say. The stored
 * report for it is in tst/integration/__goldens__ and
 * tst/lib/reports/__goldens__.
 */
export function pinnedWorld(): NoShowWorld {
  const world = new NoShowWorld()
    .event(sampleEvent('8410', '2026-04-10T19:00:00-07:00'), {
      '1005': 'NO_SHOW',
      '1003': 'YES',
    })
    .event(sampleEvent('9005', '2026-09-05T19:00:00-07:00'), {
      '1001': 'NO_SHOW',
      '1002': 'NO_SHOW',
      '1003': 'YES',
      '1006': 'NO_SHOW',
      '1007': 'NO_SHOW',
    })
    .event(sampleEvent('9019', '2026-09-19T19:00:00-07:00'), {
      '1001': 'NO_SHOW',
      '1002': 'YES',
      '1003': 'YES',
      '1005': 'NO_SHOW',
    })
    // A no-show on an event whose title says cancelled counts today.
    .event(
      sampleEvent('9022', '2026-09-22T19:00:00-07:00', {
        title: 'Cancelled: sample picnic',
      }),
      { '1008': 'NO_SHOW' },
    )
    .event(sampleEvent('9026', '2026-09-26T19:00:00-07:00'), {
      '1002': 'YES',
      '1009': 'EXCUSED_ABSENCE',
    });
  world.left.add('1006');
  return world;
}
