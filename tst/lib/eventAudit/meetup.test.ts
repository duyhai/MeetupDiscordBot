import { describe, expect, it, vi } from 'vitest';

import { getEventRsvpsForDropOuts } from '../../../src/lib/client/meetup/queries.js';
import {
  AuditEventNode,
  PaginationInput,
} from '../../../src/lib/client/meetup/types.js';
import {
  HOST_NAME_MAX,
  MEETUP_EVENT_URL,
  TITLE_MAX,
  gqlAuditReader,
  toObservation,
} from '../../../src/lib/eventAudit/meetup.js';
import { attendanceUrl } from '../../../src/lib/hosts/hostEvents.js';

const NOW = new Date('2026-11-10T18:00:00Z');
const URL_1 = 'https://www.meetup.com/1-5genasians/events/311000001/';

const node = (overrides: Partial<AuditEventNode> = {}): AuditEventNode => ({
  id: '311000001',
  title: 'Board games',
  status: 'ACTIVE',
  dateTime: '2026-12-05T19:00-08:00',
  createdTime: '2026-10-01T00:00:00Z',
  duration: 'PT2H',
  eventUrl: URL_1,
  yes: { totalCount: 20 },
  waitlist: { totalCount: 2 },
  rsvpSettings: { rsvpsClosed: false },
  venue: { id: '27' },
  featuredEventPhoto: { id: '500' },
  eventHosts: [{ member: { id: '4242', name: 'Hana' } }],
  ...overrides,
});

describe('toObservation', () => {
  it('maps a full node', () => {
    expect(toObservation(node())).toEqual({
      eventId: '311000001',
      title: 'Board games',
      status: 'ACTIVE',
      startAt: new Date('2026-12-06T03:00:00Z'),
      createdAt: new Date('2026-10-01T00:00:00Z'),
      duration: 'PT2H',
      eventUrl: URL_1,
      venueId: '27',
      photoId: '500',
      hosts: [{ id: '4242', name: 'Hana' }],
      rsvpYes: 20,
      waitlist: 2,
      rsvpsClosed: false,
      lastEditedAt: null,
    });
  });

  it('drops a node without a usable id or start', () => {
    expect(toObservation(node({ id: 'abc' }))).toBeUndefined();
    expect(toObservation(node({ dateTime: 'nope' }))).toBeUndefined();
    expect(toObservation(null)).toBeUndefined();
    expect(toObservation('x')).toBeUndefined();
  });

  it('keeps member text verbatim but bounded, and unknown values as null', () => {
    const long = toObservation(node({ title: 'x'.repeat(10_000) }));
    expect(long?.title).toHaveLength(TITLE_MAX);
    expect(toObservation(node({ title: '<script>' }))?.title).toBe('<script>');
    expect(toObservation(node({ title: null }))?.title).toBe('');
    const host = toObservation(
      node({
        eventHosts: [
          { member: { id: '1', name: 'y'.repeat(500) } },
          { member: { id: 'nope', name: 'Z' } },
          null,
          { member: null },
        ],
      }),
    );
    expect(host?.hosts).toEqual([{ id: '1', name: 'y'.repeat(HOST_NAME_MAX) }]);
    expect(
      toObservation(node({ yes: { totalCount: '7' } }))?.rsvpYes,
    ).toBeNull();
    expect(
      toObservation(node({ yes: { totalCount: -1 } }))?.rsvpYes,
    ).toBeNull();
    expect(toObservation(node({ yes: null }))?.rsvpYes).toBeNull();
    expect(
      toObservation(node({ waitlist: { totalCount: 1.5 } }))?.waitlist,
    ).toBeNull();
    expect(toObservation(node({ createdTime: 'nope' }))?.createdAt).toBeNull();
    expect(toObservation(node({ createdTime: null }))?.createdAt).toBeNull();
    expect(toObservation(node({ rsvpSettings: null }))?.rsvpsClosed).toBeNull();
    expect(toObservation(node({ status: 'WHATEVER' }))?.status).toBe('UNKNOWN');
    expect(toObservation(node({ duration: '2 hours' }))?.duration).toBeNull();
    expect(toObservation(node({ venue: null }))?.venueId).toBeNull();
    expect(
      toObservation(node({ featuredEventPhoto: { id: 'x' } }))?.photoId,
    ).toBeNull();
  });

  it('keeps only a Meetup event URL', () => {
    expect(
      toObservation(node({ eventUrl: 'javascript:alert(1)' }))?.eventUrl,
    ).toBeNull();
    expect(
      toObservation(node({ eventUrl: 'https://evil.example/' }))?.eventUrl,
    ).toBeNull();
    expect(MEETUP_EVENT_URL.test(URL_1)).toBe(true);
    // hostEvents still uses the shared pattern.
    expect(attendanceUrl(URL_1)).toBe(`${URL_1}attendees/`);
  });
});

const page = (nodes: AuditEventNode[], endCursor?: string) => ({
  edges: nodes.map((n) => ({ node: n })),
  pageInfo: {
    hasNextPage: endCursor !== undefined,
    hasPreviousPage: false,
    startCursor: undefined,
    endCursor,
  },
  totalCount: nodes.length,
});

describe('gqlAuditReader', () => {
  function fakeClient() {
    const upcoming = [node(), node({ id: '311000002', title: 'Hike' })];
    const past = [
      node({ id: '311000002', title: 'Hike (past copy)', status: 'PAST' }),
      node({ id: '311000003', status: 'PAST' }),
    ];
    const list = vi.fn(
      async (input: { after?: string }, filter: { status?: string[] }) => {
        if (filter.status?.[0] === 'ACTIVE') {
          return input.after === undefined
            ? page([upcoming[0], node({ id: 'bad' })], 'c1')
            : page([upcoming[1]]);
        }
        return page(past);
      },
    );
    const one = vi.fn(async (id: string): Promise<AuditEventNode | null> => {
      return id === '311000001' ? node() : null;
    });
    return {
      getGroupEventsForAudit: list,
      getEventForAudit: one,
      getEventRsvpsForDropOuts: vi.fn(async () => null),
    };
  }

  it('lists upcoming (all pages) and the last two days of past events, upcoming winning, bad nodes dropped', async () => {
    const client = fakeClient();
    const reader = gqlAuditReader(client);
    const events = await reader.listEvents(NOW);
    expect(events.map((e) => [e.eventId, e.title])).toEqual([
      ['311000001', 'Board games'],
      ['311000002', 'Hike'],
      ['311000003', 'Board games'],
    ]);
    expect(client.getGroupEventsForAudit).toHaveBeenCalledWith(
      { after: undefined, first: 100 },
      { status: ['ACTIVE'] },
    );
    expect(client.getGroupEventsForAudit).toHaveBeenLastCalledWith(
      { after: undefined, first: 100 },
      {
        status: ['PAST'],
        afterDateTime: '2026-11-08T18:00:00.000Z',
        beforeDateTime: '2026-11-10T18:00:00.000Z',
      },
    );
  });

  it('getEvent maps the node, or says null', async () => {
    const reader = gqlAuditReader(fakeClient());
    expect((await reader.getEvent('311000001'))?.title).toBe('Board games');
    expect(await reader.getEvent('999')).toBeNull();
  });

  it('an unreadable node from getEvent is an error, never "gone"', async () => {
    const client = fakeClient();
    client.getEventForAudit.mockResolvedValueOnce({ id: 'bad' });
    const reader = gqlAuditReader(client);
    await expect(reader.getEvent('311000001')).rejects.toThrow(/unreadable/);
  });

  it('other errors propagate', async () => {
    const client = fakeClient();
    client.getGroupEventsForAudit.mockRejectedValueOnce(new Error('502'));
    const reader = gqlAuditReader(client);
    await expect(reader.listEvents(NOW)).rejects.toThrow('502');
  });

  describe('listRsvps', () => {
    const rsvp = (id: string, status = 'YES') => ({ status, member: { id } });
    const answer = (
      people: unknown[],
      totalCount: number,
      more: {
        endCursor?: string;
        status?: string;
        dateTime?: string;
        id?: string;
      } = {},
    ) => ({
      id: more.id ?? '311000001',
      status: more.status ?? 'ACTIVE',
      dateTime: more.dateTime ?? '2026-12-05T19:00-08:00',
      rsvps: {
        edges: people.map((person) => ({ node: person as null })),
        totalCount,
        pageInfo: {
          hasNextPage: more.endCursor !== undefined,
          hasPreviousPage: false,
          endCursor: more.endCursor,
        },
      },
    });
    type Answer = ReturnType<typeof answer>;
    const listed = async (...pages: (Answer | Error | null)[]) => {
      const getEventRsvpsForDropOuts = vi.fn(
        async (_id: string, _input: PaginationInput) => {
          const next = pages.shift() ?? null;
          if (next instanceof Error) {
            throw next;
          }
          return next as never;
        },
      );
      const onRequest = vi.fn();
      const list = await gqlAuditReader({
        ...fakeClient(),
        getEventRsvpsForDropOuts,
      }).listRsvps('311000001', onRequest);
      return { list, requests: onRequest.mock.calls.length };
    };

    it('reads every page and splits going from waiting', async () => {
      const { list, requests } = await listed(
        answer([rsvp('1001'), rsvp('1002', 'WAITLIST')], 4, {
          endCursor: 'c1',
        }),
        answer([rsvp('1003', 'NO_SHOW'), rsvp('1004', 'ATTENDED')], 4),
      );
      expect(requests).toBe(2);
      expect(list).toEqual({
        status: 'ACTIVE',
        startAt: new Date('2026-12-06T03:00:00Z'),
        going: new Set(['1001', '1003', '1004']),
        waiting: new Set(['1002']),
        complete: true,
      });
    });

    it.each([
      ['fewer people than Meetup counts', [answer([rsvp('1001')], 2)]],
      ['a person without an id', [answer([rsvp('1001'), null], 2)]],
      ['a status it does not know', [answer([rsvp('1001', 'NEW')], 1)]],
      ['a person twice', [answer([rsvp('1001'), rsvp('1001')], 2)]],
      [
        'a total that changed between pages',
        [
          answer([rsvp('1001')], 3, { endCursor: 'c1' }),
          answer([rsvp('1002')], 2),
        ],
      ],
      [
        'a status that changed between pages',
        [
          answer([rsvp('1001')], 2, { endCursor: 'c1' }),
          answer([rsvp('1002')], 2, { status: 'CANCELLED' }),
        ],
      ],
      [
        'a start that changed between pages',
        [
          answer([rsvp('1001')], 2, { endCursor: 'c1' }),
          answer([rsvp('1002')], 2, { dateTime: '2026-12-06T19:00-08:00' }),
        ],
      ],
    ])('is not complete with %s', async (_what, pages) => {
      expect((await listed(...pages)).list.complete).toBe(false);
    });

    it('excused people hold a spot; people yet to pay are waiting for one', async () => {
      const { list } = await listed(
        answer(
          [
            rsvp('1001', 'EXCUSED_ABSENCE'),
            rsvp('1002', 'YES_PENDING_PAYMENT'),
          ],
          2,
        ),
      );
      expect(list).toMatchObject({
        going: new Set(['1001']),
        waiting: new Set(['1002']),
        complete: true,
      });
    });

    it('asks Meetup for everyone who holds or waits for a spot, ids only', () => {
      const q = String(getEventRsvpsForDropOuts);
      expect(
        /rsvpStatus: \[([^\]]*)\]/.exec(q)?.[1].trim().split(/\s+/),
      ).toEqual([
        'YES',
        'WAITLIST',
        'YES_PENDING_PAYMENT',
        'ATTENDED',
        'NO_SHOW',
        'EXCUSED_ABSENCE',
      ]);
      expect(q).toMatch(/member \{\s*id\s*\}/);
      expect(q).not.toMatch(/\bname\b/);
    });

    it('an answer about another event is an error', async () => {
      await expect(
        listed(answer([rsvp('1001')], 1, { id: '311000002' })),
      ).rejects.toThrow(/no RSVP list/);
    });

    it('a page that fails, a stalled cursor or no event is an error, never a short list', async () => {
      const first = () => answer([rsvp('1001')], 2, { endCursor: 'c1' });
      await expect(listed(first(), new Error('502'))).rejects.toThrow('502');
      await expect(listed(first(), first())).rejects.toThrow(/stalled/);
      await expect(listed(first(), null)).rejects.toThrow(/no RSVP list/);
    });
  });
});
