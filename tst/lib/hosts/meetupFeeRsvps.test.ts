import { describe, expect, it, vi } from 'vitest';

import Configuration from '../../../src/configuration.js';
import { getEventRsvpsForFees } from '../../../src/lib/client/meetup/queries.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import { readMeetupEventRsvps } from '../../../src/lib/hosts/meetupFeeRsvps.js';

const GROUP = Configuration.meetup.groupId;

const event = (over: Record<string, unknown> = {}) => ({
  id: '312000001',
  title: 'Sample noodle night',
  eventUrl: 'https://www.meetup.com/sample-group/events/312000001/',
  dateTime: '2026-12-11T18:00:00-08:00',
  status: 'ACTIVE',
  group: { id: GROUP },
  eventHosts: [{ member: { id: '4242', name: 'Sample Dee' } }],
  ...over,
});

const page = (nodes: unknown[], next?: string) => ({
  pageInfo: {
    hasNextPage: next !== undefined,
    hasPreviousPage: false,
    startCursor: 'a',
    endCursor: next ?? 'end',
  },
  totalCount: nodes.length,
  edges: nodes.map((node) => ({ node })),
});

const meetupWith = (
  nodes: unknown[] | unknown[][],
  eventValue: unknown = event(),
) => {
  const pages = (Array.isArray(nodes[0]) ? nodes : [nodes]) as unknown[][];
  let at = 0;
  return {
    getEventForFees: vi.fn().mockResolvedValue(eventValue),
    getEventRsvpsForFees: vi.fn(async () => {
      const current = pages[at];
      at += 1;
      return page(current, at < pages.length ? `c${at}` : undefined);
    }),
  };
};

describe('readMeetupEventRsvps', () => {
  it('maps YES to going with 1 plus guestsCount, and WAITLIST to the waitlist', async () => {
    const rsvps = await readMeetupEventRsvps(
      meetupWith([
        {
          status: 'YES',
          guestsCount: 0,
          member: { id: '5001', name: 'Sample Ann' },
        },
        {
          status: 'YES',
          guestsCount: 2,
          member: { id: '5002', name: 'Sample Ben' },
        },
        {
          status: 'WAITLIST',
          guestsCount: 0,
          member: { id: '5004', name: 'Sample Nia' },
        },
      ]),
      '312000001',
    );
    expect(rsvps.going).toEqual([
      { meetupMemberId: '5001', name: 'Sample Ann', people: 1 },
      { meetupMemberId: '5002', name: 'Sample Ben', people: 3 },
    ]);
    expect(rsvps.waitlist).toEqual([
      { meetupMemberId: '5004', name: 'Sample Nia' },
    ]);
    expect(rsvps.title).toBe('Sample noodle night');
    expect(rsvps.startsAt.toISOString()).toBe('2026-12-12T02:00:00.000Z');
    expect(rsvps.hostIds).toEqual(['4242']);
    expect(rsvps.hosts).toEqual([
      { meetupMemberId: '4242', name: 'Sample Dee' },
    ]);
  });

  it.each([null, undefined, '2', -1, 11, 1.5])(
    'a guestsCount of %j is unknown, never a number of people',
    async (guestsCount) => {
      const rsvps = await readMeetupEventRsvps(
        meetupWith([
          {
            status: 'YES',
            guestsCount,
            member: { id: '5001', name: 'Sample Ann' },
          },
        ]),
        '312000001',
      );
      expect(rsvps.standingOf('5001')).toEqual({
        status: 'going',
        people: 1,
        guestsKnown: false,
      });
    },
  );

  it('a missing guestsCount field is unknown too', async () => {
    const rsvps = await readMeetupEventRsvps(
      meetupWith([
        { status: 'YES', member: { id: '5001', name: 'Sample Ann' } },
      ]),
      '312000001',
    );
    expect(rsvps.standingOf('5001')).toMatchObject({ guestsKnown: false });
  });

  it('drops any other status and any node without a usable member id', async () => {
    const rsvps = await readMeetupEventRsvps(
      meetupWith([
        { status: 'NO', guestsCount: 0, member: { id: '5001', name: 'A' } },
        {
          status: 'YES_PENDING_PAYMENT',
          guestsCount: 0,
          member: { id: '5002', name: 'B' },
        },
        { status: 'YES', guestsCount: 0, member: null },
        { status: 'YES', guestsCount: 0, member: { id: 'abc', name: 'C' } },
        {
          status: 'YES',
          guestsCount: 0,
          member: { id: 5005, name: 'Sample Eve' },
        },
        null,
      ]),
      '312000001',
    );
    expect(rsvps.going).toEqual([
      { meetupMemberId: '5005', name: 'Sample Eve', people: 1 },
    ]);
    expect(rsvps.standingOf('5001')).toEqual({ status: 'none' });
    expect(rsvps.standingOf('5002')).toEqual({ status: 'none' });
  });

  it.each(['ATTENDED', 'NO_SHOW', 'EXCUSED_ABSENCE'])(
    'someone the host has since marked %s on Meetup is still going, with their guests',
    async (status) => {
      const rsvps = await readMeetupEventRsvps(
        meetupWith(
          [
            {
              status,
              guestsCount: 1,
              member: { id: '5001', name: 'Sample Ann' },
            },
          ],
          event({ status: 'PAST' }),
        ),
        '312000001',
      );
      expect(rsvps.standingOf('5001')).toEqual({
        status: 'going',
        people: 2,
        guestsKnown: true,
      });
      expect(rsvps.going).toEqual([
        { meetupMemberId: '5001', name: 'Sample Ann', people: 2 },
      ]);
      // Which mark it was is not carried anywhere.
      expect(JSON.stringify(rsvps)).not.toContain(status);
    },
  );

  it('asks Meetup for the attendance marks too, or it would leave those people out', () => {
    const asked = /rsvpStatus: \[([^\]]*)\]/.exec(getEventRsvpsForFees)?.[1];
    expect(asked?.split(/[\s,]+/).filter(Boolean)).toEqual([
      'YES',
      'WAITLIST',
      'ATTENDED',
      'NO_SHOW',
      'EXCUSED_ABSENCE',
    ]);
  });

  it('reads every page', async () => {
    const meetup = meetupWith([
      [
        {
          status: 'YES',
          guestsCount: 0,
          member: { id: '5001', name: 'Sample Ann' },
        },
      ],
      [
        {
          status: 'YES',
          guestsCount: 0,
          member: { id: '5002', name: 'Sample Ben' },
        },
      ],
    ]);
    const rsvps = await readMeetupEventRsvps(meetup, '312000001');
    expect(rsvps.going).toHaveLength(2);
    expect(meetup.getEventRsvpsForFees).toHaveBeenCalledTimes(2);
  });

  it('bounds a name and gives a blank one a stand-in', async () => {
    const rsvps = await readMeetupEventRsvps(
      meetupWith([
        {
          status: 'YES',
          guestsCount: 0,
          member: { id: '5001', name: 'x'.repeat(500) },
        },
        { status: 'YES', guestsCount: 0, member: { id: '5002', name: '   ' } },
        { status: 'YES', guestsCount: 0, member: { id: '5003', name: null } },
      ]),
      '312000001',
    );
    expect(rsvps.going.map((g) => g.name)).toEqual([
      'x'.repeat(100),
      'A member',
      'A member',
    ]);
  });

  it('rejects when Meetup has no such event, or no usable start: never "0 people going"', async () => {
    await expect(
      readMeetupEventRsvps(meetupWith([], null) as never, '312000001'),
    ).rejects.toThrow();
    await expect(
      readMeetupEventRsvps(
        meetupWith([], event({ dateTime: 'soon' })) as never,
        '312000001',
      ),
    ).rejects.toThrow();
  });

  it('rejects when either read fails', async () => {
    const meetup = meetupWith([]);
    meetup.getEventRsvpsForFees.mockRejectedValue(new Error('rate limited'));
    await expect(
      readMeetupEventRsvps(meetup as never, '312000001'),
    ).rejects.toThrow('rate limited');
  });

  it('keeps only a Meetup address for the event, and falls back to the event id', async () => {
    const withUrl = async (eventUrl: unknown) =>
      (
        await readMeetupEventRsvps(
          meetupWith([], event({ eventUrl })),
          '312000001',
        )
      ).eventUrl;
    expect(await withUrl('https://evil.example/x')).toBe(
      'https://www.meetup.com/events/312000001/',
    );
    expect(await withUrl('javascript:alert(1)')).toBe(
      'https://www.meetup.com/events/312000001/',
    );
    expect(await withUrl(null)).toBe(
      'https://www.meetup.com/events/312000001/',
    );
  });

  describe('which events have fees at all', () => {
    const going = [
      { status: 'YES', guestsCount: 0, member: { id: '5001', name: 'Ann' } },
    ];

    it("an event of another group is no such event, though Meetup's lookup finds it and lists the person as its host", async () => {
      const meetup = meetupWith(going, event({ group: { id: '999' } }));
      await expect(
        readMeetupEventRsvps(meetup, '312000001'),
      ).rejects.toBeInstanceOf(EventNotFoundError);
      // Nothing more is read about someone else's event.
      expect(meetup.getEventRsvpsForFees).not.toHaveBeenCalled();
    });

    it.each([
      ['no group', { group: null }],
      ['a group without an id', { group: {} }],
      ['a group id that is not one', { group: { id: { toString: GROUP } } }],
    ])('%s: no such event', async (_name, over) => {
      const meetup = meetupWith(going, event(over));
      await expect(
        readMeetupEventRsvps(meetup, '312000001'),
      ).rejects.toBeInstanceOf(EventNotFoundError);
      expect(meetup.getEventRsvpsForFees).not.toHaveBeenCalled();
    });

    it('the group is the one asked for, the configured one by default', async () => {
      const meetup = meetupWith(going, event({ group: { id: '999' } }));
      expect(
        (await readMeetupEventRsvps(meetup, '312000001', '999')).going,
      ).toHaveLength(1);
      // Meetup may send the id as a number.
      const numeric = meetupWith(
        going,
        event({ group: { id: Number(GROUP) } }),
      );
      expect(
        (await readMeetupEventRsvps(numeric, '312000001')).going,
      ).toHaveLength(1);
    });

    it.each(['CANCELLED', 'CANCELLED_PERM'])(
      'status %s: an answer that says cancelled, with the hosts, nobody going and no RSVP read',
      async (status) => {
        const meetup = meetupWith(going, event({ status }));
        const rsvps = await readMeetupEventRsvps(meetup, '312000001');
        expect(rsvps.cancelled).toBe(true);
        expect(rsvps.going).toEqual([]);
        expect(rsvps.waitlist).toEqual([]);
        expect(rsvps.standingOf('5001')).toEqual({ status: 'none' });
        expect(rsvps.hostIds).toEqual(['4242']);
        expect(rsvps.title).toBe('Sample noodle night');
        expect(meetup.getEventRsvpsForFees).not.toHaveBeenCalled();
      },
    );

    it.each(['CANCELLED', 'CANCELLED_PERM'])(
      "another group's %s event is still no such event: the group is checked first",
      async (status) => {
        const meetup = meetupWith(
          going,
          event({ status, group: { id: '999' } }),
        );
        await expect(
          readMeetupEventRsvps(meetup, '312000001'),
        ).rejects.toBeInstanceOf(EventNotFoundError);
        await expect(
          readMeetupEventRsvps(
            meetupWith(going, event({ status, group: null })),
            '312000001',
          ),
        ).rejects.toBeInstanceOf(EventNotFoundError);
      },
    );

    it('an event that is not cancelled says so', async () => {
      const rsvps = await readMeetupEventRsvps(meetupWith(going), '312000001');
      expect(rsvps.cancelled).toBe(false);
    });

    it('says when it ends, by its length; three hours when Meetup gives none', async () => {
      const lengthOf = async (duration: unknown) => {
        const { startsAt, endsAt } = await readMeetupEventRsvps(
          meetupWith(going, event({ duration })),
          '312000001',
        );
        return ((endsAt?.getTime() ?? 0) - startsAt.getTime()) / 60_000;
      };
      expect(await lengthOf('PT5H30M')).toBe(330);
      expect(await lengthOf(undefined)).toBe(180);
      expect(await lengthOf('soon')).toBe(180);
    });

    it('an event that is over says so, and only that one', async () => {
      const endedOf = async (status: string) =>
        (
          await readMeetupEventRsvps(
            meetupWith(going, event({ status })),
            '312000001',
          )
        ).ended;
      expect(await endedOf('PAST')).toBe(true);
      expect(await endedOf('ACTIVE')).toBe(false);
      expect(await endedOf('CANCELLED')).toBe(false);
    });

    it.each([
      'DRAFT',
      'AUTOSCHED_DRAFT',
      'AUTOSCHED_CANCELLED',
      'PENDING',
      'PROPOSED',
      'BLOCKED',
      'SOMETHING_NEW',
      null,
      undefined,
      7,
    ])('status %j: no such event, and no RSVP is read', async (status) => {
      const meetup = meetupWith(going, event({ status }));
      await expect(
        readMeetupEventRsvps(meetup, '312000001'),
      ).rejects.toBeInstanceOf(EventNotFoundError);
      expect(meetup.getEventRsvpsForFees).not.toHaveBeenCalled();
    });

    it.each(['ACTIVE', 'PAST'])('status %s has fees', async (status) => {
      const rsvps = await readMeetupEventRsvps(
        meetupWith(going, event({ status })),
        '312000001',
      );
      expect(rsvps.going).toHaveLength(1);
    });

    it('Meetup has no event with that id: no such event', async () => {
      await expect(
        readMeetupEventRsvps(meetupWith(going, null), '312000001'),
      ).rejects.toBeInstanceOf(EventNotFoundError);
    });

    it('Meetup failing is an outage, never "no such event"', async () => {
      const meetup = meetupWith(going);
      meetup.getEventForFees.mockRejectedValue(new Error('meetup down'));
      const failed = await readMeetupEventRsvps(meetup, '312000001').catch(
        (error: unknown) => error,
      );
      expect(failed).toBeInstanceOf(Error);
      expect(failed).not.toBeInstanceOf(EventNotFoundError);
      // Nor is a failed RSVP page, for an event that is there.
      const half = meetupWith(going);
      half.getEventRsvpsForFees.mockRejectedValue(new Error('meetup down'));
      const failedLater = await readMeetupEventRsvps(half, '312000001').catch(
        (error: unknown) => error,
      );
      expect(failedLater).not.toBeInstanceOf(EventNotFoundError);
      expect(failedLater).toBeInstanceOf(Error);
    });
  });
});
