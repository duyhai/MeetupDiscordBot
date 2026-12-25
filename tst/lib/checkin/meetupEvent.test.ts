import { describe, expect, it, vi } from 'vitest';

import Configuration from '../../../src/configuration.js';
import { readCheckinEvent } from '../../../src/lib/checkin/meetupEvent.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import { eventLengthMs } from '../../../src/lib/hosts/eventLength.js';

const GROUP = Configuration.meetup.groupId;
const HOUR = 60 * 60 * 1000;

const event = (over: Record<string, unknown> = {}) => ({
  id: '900',
  title: 'Sample Dumpling Night',
  eventUrl: 'https://www.meetup.com/sample-group/events/900/',
  dateTime: '2026-12-12T18:00:00-08:00',
  duration: 'PT2H',
  venue: { name: '  Sample Noodle House ' },
  status: 'PAST',
  group: { id: GROUP },
  eventHosts: [{ member: { id: '4242', name: 'Sample Dee' } }],
  ...over,
});
const node = (id: string, name: string, status: string, guestsCount = 0) => ({
  status,
  guestsCount,
  member: { id, name },
});
const meetupWith = (nodes: unknown[], eventValue: unknown = event()) => ({
  getEventForCheckin: vi.fn().mockResolvedValue(eventValue),
  getEventRsvpsForCheckin: vi.fn().mockResolvedValue({
    pageInfo: {
      hasNextPage: false,
      hasPreviousPage: false,
      startCursor: 'a',
      endCursor: 'b',
    },
    totalCount: nodes.length,
    edges: nodes.map((n) => ({ node: n })),
  }),
});

describe('eventLengthMs', () => {
  it.each([
    ['PT2H', 2 * HOUR],
    ['PT2H30M', 2.5 * HOUR],
    ['PT90M', 1.5 * HOUR],
    ['PT7200S', 2 * HOUR],
    ['P1DT1H', 25 * HOUR],
    ['P4D', 96 * HOUR],
    ['P14D', 14 * 24 * HOUR],
  ])('%s', (duration, ms) => {
    expect(eventLengthMs(duration)).toBe(ms);
  });

  it.each([
    undefined,
    null,
    '',
    'PT0S',
    'P',
    'two hours',
    7200,
    'P15D',
    'P30D',
    'PT-2H',
  ])('%s is the three-hour default', (duration) => {
    expect(eventLengthMs(duration)).toBe(3 * HOUR);
  });
});

describe('readCheckinEvent', () => {
  it('lists everyone who said yes, whatever Meetup has since marked them, with guests', async () => {
    const meetup = meetupWith([
      node('1001', 'Sample Ana', 'YES'),
      node('1002', 'Sample Kai', 'ATTENDED', 1),
      node('1003', 'Sample Linh', 'NO_SHOW'),
      node('1004', 'Sample Waiting', 'WAITLIST'),
    ]);
    const read = await readCheckinEvent(meetup, '900');
    expect(read.going).toEqual([
      { meetupMemberId: '1001', name: 'Sample Ana', people: 1 },
      { meetupMemberId: '1002', name: 'Sample Kai', people: 2 },
      { meetupMemberId: '1003', name: 'Sample Linh', people: 1 },
    ]);
    expect(read.hostIds).toEqual(['4242']);
    expect(read.title).toBe('Sample Dumpling Night');
    expect(read.endsAt).toEqual(new Date('2026-12-13T04:00:00Z'));
    expect(read.venue).toBe('Sample Noodle House');
    expect(read.eventId).toBe('900');
    // Whom Meetup itself has marked is kept apart from the list.
    expect([...(read.meetupSays ?? [])]).toEqual([
      ['1002', 'attended'],
      ['1003', 'no-show'],
    ]);
  });

  it('says when the read began, before Meetup was asked anything', async () => {
    const meetup = meetupWith([node('1001', 'Sample Ana', 'YES')]);
    let asked = 0;
    meetup.getEventForCheckin.mockImplementation(async () => {
      asked = Date.now();
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      return event();
    });
    const read = await readCheckinEvent(meetup, '900');
    expect(read.readAt?.getTime()).toBeLessThanOrEqual(asked);
  });

  describe('a read that may be missing someone has no time, and still lists the rest', () => {
    const ana = node('1001', 'Sample Ana', 'YES');
    const linh = node('1003', 'Sample Linh', 'NO_SHOW');
    const page = (nodes: unknown[], totalCount: unknown, next = false) => ({
      pageInfo: {
        hasNextPage: next,
        hasPreviousPage: false,
        startCursor: 'a',
        endCursor: next ? 'more' : 'end',
      },
      totalCount,
      edges: nodes.map((n) => ({ node: n })),
    });
    const readOf = async (...pages: ReturnType<typeof page>[]) => {
      const meetup = meetupWith([]);
      pages.forEach((p) =>
        meetup.getEventRsvpsForCheckin.mockResolvedValueOnce(p),
      );
      const read = await readCheckinEvent(meetup, '900');
      return { ids: read.going.map((p) => p.meetupMemberId), read };
    };

    it.each([
      [
        'three people, two of them over two pages',
        [page([ana], 3, true), page([linh], 3)],
        ['1001', '1003'],
      ],
      [
        'one entry without its member',
        [page([ana, { ...linh, member: null }], 2)],
        ['1001'],
      ],
      ['an empty entry', [page([ana, null], 2)], ['1001']],
      [
        'one listed twice in place of another',
        [page([ana], 2, true), page([ana], 2)],
        ['1001'],
      ],
      [
        'a mark it does not know',
        [page([ana, { ...linh, status: 'NEW' }], 2)],
        ['1001'],
      ],
      [
        'a total that changed on the way',
        [page([ana], 3, true), page([linh], 2)],
        ['1001', '1003'],
      ],
      ['no total', [page([ana, linh], undefined)], ['1001', '1003']],
    ])('%s', async (_what, pages, ids) => {
      const got = await readOf(...pages);
      expect(got.ids).toEqual(ids);
      expect(got.read.readAt).toBeUndefined();
    });

    it('everyone over two pages, one listed twice: it has', async () => {
      const got = await readOf(page([ana, linh], 2, true), page([linh], 2));
      expect(got.ids).toEqual(['1001', '1003']);
      expect(got.read.readAt).toBeInstanceOf(Date);
    });

    it('a member id that comes as a number is the same person, no-show too', async () => {
      const { read } = await readOf(
        page([ana, node(1003 as never, 'Sample Linh', 'NO_SHOW')], 2),
      );
      expect(read.meetupSays?.get('1003')).toBe('no-show');
      expect(read.readAt).toBeInstanceOf(Date);
    });
  });

  it('an event with no length ends three hours after it starts', async () => {
    const read = await readCheckinEvent(
      meetupWith([], event({ duration: null })),
      '900',
    );
    expect(read.endsAt).toEqual(new Date('2026-12-13T05:00:00Z'));
  });

  it('keeps the id Meetup gives back, whatever was asked for', async () => {
    const read = await readCheckinEvent(
      meetupWith([], event({ id: '901' })),
      '900',
    );
    expect(read.eventId).toBe('901');
  });

  it.each([
    [undefined],
    [null],
    [900],
    [''],
    ['0900'],
    ['abc123'],
    ['9'.repeat(21)],
  ])('an event whose id comes back as %j is no event of ours', async (id) => {
    await expect(
      readCheckinEvent(meetupWith([], event({ id })), '900'),
    ).rejects.toBeInstanceOf(EventNotFoundError);
  });

  it.each([
    [undefined],
    [null],
    [{}],
    [{ name: null }],
    [{ name: '   ' }],
    [{ name: 42 }],
    [{ name: 'Online event' }],
  ])('no venue to show for %j', async (venue) => {
    const read = await readCheckinEvent(
      meetupWith([], event({ venue })),
      '900',
    );
    expect(read.venue).toBeNull();
  });

  it('a very long venue name is cut, and control characters are spaces', async () => {
    const read = await readCheckinEvent(
      meetupWith(
        [],
        event({ venue: { name: `Sample\nHall ${'x'.repeat(200)}` } }),
      ),
      '900',
    );
    expect(read.venue).toHaveLength(80);
    expect(read.venue?.startsWith('Sample Hall x')).toBe(true);
  });

  it("another group's event, a draft or no event at all is EventNotFoundError, before any RSVP is read", async () => {
    for (const value of [
      event({ group: { id: '999' } }),
      event({ status: 'DRAFT' }),
      null,
    ]) {
      const meetup = meetupWith([], value);
      // eslint-disable-next-line no-await-in-loop
      await expect(readCheckinEvent(meetup, '900')).rejects.toBeInstanceOf(
        EventNotFoundError,
      );
      expect(meetup.getEventRsvpsForCheckin).not.toHaveBeenCalled();
    }
  });

  it('a failed read is an outage, never an empty list', async () => {
    const meetup = meetupWith([]);
    meetup.getEventRsvpsForCheckin.mockRejectedValue(new Error('Meetup down'));
    await expect(readCheckinEvent(meetup, '900')).rejects.toThrow(
      'Meetup down',
    );
  });
});
