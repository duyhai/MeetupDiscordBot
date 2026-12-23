import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  EventNotFoundError,
  EventRsvpFacts,
  RSVP_TTL_MS,
  buildEventRsvps,
  eventRsvpReader,
} from '../../../src/lib/fees/rsvpRead.js';

const facts = (over: Partial<EventRsvpFacts> = {}): EventRsvpFacts => ({
  title: 'Sample noodle night',
  startsAt: new Date('2026-12-11T18:00:00Z'),
  eventUrl: 'https://www.meetup.com/sample-group/events/312000001/',
  hosts: [{ meetupMemberId: '4242', name: 'Sample Dee' }],
  rsvps: [
    { meetupMemberId: '5001', name: 'Sample Ann', status: 'going', guests: 0 },
    { meetupMemberId: '5002', name: 'Sample Ben', status: 'going', guests: 1 },
    {
      meetupMemberId: '5003',
      name: 'Sample Cy',
      status: 'going',
      guests: null,
    },
    {
      meetupMemberId: '5004',
      name: 'Sample Nia',
      status: 'waitlist',
      guests: 2,
    },
  ],
  ...over,
});

describe('buildEventRsvps', () => {
  it('people is 1 plus the guests', () => {
    const rsvps = buildEventRsvps(facts());
    expect(rsvps.standingOf('5001')).toEqual({
      status: 'going',
      people: 1,
      guestsKnown: true,
    });
    expect(rsvps.standingOf('5002')).toEqual({
      status: 'going',
      people: 2,
      guestsKnown: true,
    });
  });

  it('an unknown guest count gives people 1 and guestsKnown false', () => {
    expect(buildEventRsvps(facts()).standingOf('5003')).toEqual({
      status: 'going',
      people: 1,
      guestsKnown: false,
    });
  });

  it.each([-1, 11, 1.5, Number.NaN])(
    'a guest count of %s is not believed',
    (guests) => {
      const rsvps = buildEventRsvps(
        facts({
          rsvps: [
            {
              meetupMemberId: '5001',
              name: 'Sample Ann',
              status: 'going',
              guests,
            },
          ],
        }),
      );
      expect(rsvps.standingOf('5001')).toEqual({
        status: 'going',
        people: 1,
        guestsKnown: false,
      });
    },
  );

  it('someone on the waitlist is on the waitlist, guests or not', () => {
    expect(buildEventRsvps(facts()).standingOf('5004')).toEqual({
      status: 'waitlist',
    });
  });

  it("a member on neither list has status 'none'", () => {
    const rsvps = buildEventRsvps(facts());
    expect(rsvps.standingOf('9999')).toEqual({ status: 'none' });
    expect(rsvps.standingOf('')).toEqual({ status: 'none' });
    expect(rsvps.standingOf('__proto__')).toEqual({ status: 'none' });
  });

  it('lists who is going and who waits, with the event and its hosts', () => {
    const rsvps = buildEventRsvps(facts());
    expect(rsvps.going).toEqual([
      { meetupMemberId: '5001', name: 'Sample Ann', people: 1 },
      { meetupMemberId: '5002', name: 'Sample Ben', people: 2 },
      { meetupMemberId: '5003', name: 'Sample Cy', people: 1 },
    ]);
    expect(rsvps.waitlist).toEqual([
      { meetupMemberId: '5004', name: 'Sample Nia' },
    ]);
    expect(rsvps.hostIds).toEqual(['4242']);
    expect(rsvps.hosts).toEqual([
      { meetupMemberId: '4242', name: 'Sample Dee' },
    ]);
    expect(rsvps.title).toBe('Sample noodle night');
    expect(rsvps.startsAt).toEqual(new Date('2026-12-11T18:00:00Z'));
    expect(rsvps.eventUrl).toBe(
      'https://www.meetup.com/sample-group/events/312000001/',
    );
  });

  it('a member listed twice is going if either line says so', () => {
    const rsvps = buildEventRsvps(
      facts({
        rsvps: [
          {
            meetupMemberId: '5001',
            name: 'Sample Ann',
            status: 'waitlist',
            guests: 0,
          },
          {
            meetupMemberId: '5001',
            name: 'Sample Ann',
            status: 'going',
            guests: 1,
          },
        ],
      }),
    );
    expect(rsvps.standingOf('5001')).toMatchObject({
      status: 'going',
      people: 2,
    });
    expect(rsvps.going).toHaveLength(1);
    expect(rsvps.waitlist).toHaveLength(0);
  });
});

describe('eventRsvpReader', () => {
  const setup = () => {
    let now = 1_000_000;
    const read = vi.fn(async (_id: string) => buildEventRsvps(facts()));
    const reader = eventRsvpReader(read, { now: () => now });
    return {
      read,
      reader,
      advance: (ms: number) => {
        now += ms;
      },
    };
  };

  it('two reads inside 60 seconds call the source once', async () => {
    const { read, reader, advance } = setup();
    const first = await reader('312000001');
    advance(RSVP_TTL_MS - 1);
    expect(await reader('312000001')).toBe(first);
    expect(read).toHaveBeenCalledTimes(1);
    expect(RSVP_TTL_MS).toBe(60_000);
  });

  it('a read after 60 seconds calls again', async () => {
    const { read, reader, advance } = setup();
    await reader('312000001');
    advance(RSVP_TTL_MS);
    await reader('312000001');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('each event is kept on its own', async () => {
    const { read, reader } = setup();
    await reader('312000001');
    await reader('312000002');
    expect(read.mock.calls).toEqual([['312000001'], ['312000002']]);
  });

  it('reads at the same moment share one call', async () => {
    const { read, reader } = setup();
    await Promise.all([reader('312000001'), reader('312000001')]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a failed read is not kept and rejects', async () => {
    const { read, reader } = setup();
    read.mockRejectedValueOnce(new Error('meetup down'));
    await expect(reader('312000001')).rejects.toThrow('meetup down');
    await expect(reader('312000001')).resolves.toBeDefined();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a failed read does not hide the answer from a moment before', async () => {
    // Stale is not served either: after the 60 seconds a failure rejects.
    const { read, reader, advance } = setup();
    await reader('312000001');
    advance(RSVP_TTL_MS);
    read.mockRejectedValueOnce(new Error('meetup down'));
    await expect(reader('312000001')).rejects.toThrow('meetup down');
  });

  it('an event id that is not one is refused without a read', async () => {
    const { read, reader } = setup();
    await expect(reader('abc')).rejects.toThrow(RangeError);
    await expect(reader('')).rejects.toThrow(RangeError);
    expect(read).not.toHaveBeenCalled();
  });

  it('"no such event" is kept for the 60 seconds: asking again does not read again', async () => {
    const { read, reader, advance } = setup();
    read.mockRejectedValue(new EventNotFoundError());
    await expect(reader('312000001')).rejects.toBeInstanceOf(
      EventNotFoundError,
    );
    advance(RSVP_TTL_MS - 1);
    await expect(reader('312000001')).rejects.toBeInstanceOf(
      EventNotFoundError,
    );
    expect(read).toHaveBeenCalledTimes(1);
    // Not for ever: an event published since is found.
    advance(1);
    read.mockResolvedValue(buildEventRsvps(facts()));
    expect((await reader('312000001')).title).toBe('Sample noodle night');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('cycling through ids inside a minute never pushes out a live answer', async () => {
    const { read, reader } = setup();
    // 200 real events, all read within the minute: the reader is full.
    for (let i = 0; i < 200; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(312000000 + i));
    }
    expect(read).toHaveBeenCalledTimes(200);
    // 300 more ids, as someone walking the id space would send.
    for (let i = 0; i < 300; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(400000000 + i));
    }
    expect(read).toHaveBeenCalledTimes(500);
    // Every one of the 200 is still answered without a read.
    for (let i = 0; i < 200; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(312000000 + i));
    }
    expect(read).toHaveBeenCalledTimes(500);
  });

  it('"no such event" answers give way to real ones, never the other way round', async () => {
    const { read, reader } = setup();
    read.mockImplementation(async (id: string) => {
      if (id.startsWith('4')) {
        throw new EventNotFoundError();
      }
      return buildEventRsvps(facts());
    });
    for (let i = 0; i < 200; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(400000000 + i)).catch(() => undefined);
    }
    // Full of ids that do not exist. Real events are still kept...
    for (let i = 0; i < 50; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(312000000 + i));
    }
    const before = read.mock.calls.length;
    for (let i = 0; i < 50; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(312000000 + i));
    }
    expect(read.mock.calls.length).toBe(before);
    // ...and more ids that do not exist push none of them out.
    for (let i = 0; i < 300; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(410000000 + i)).catch(() => undefined);
    }
    const after = read.mock.calls.length;
    for (let i = 0; i < 50; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(312000000 + i));
    }
    expect(read.mock.calls.length).toBe(after);
  });

  it('never keeps more than 200 live answers: the 201st on is served and not kept', async () => {
    const { read, reader } = setup();
    for (let i = 0; i < 300; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(312000000 + i));
    }
    expect(read).toHaveBeenCalledTimes(300);
    // Asked again inside the minute: exactly 200 are answered from what is
    // kept, the first 200; each of the other 100 is read again.
    for (let i = 0; i < 300; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(312000000 + i));
    }
    expect(read).toHaveBeenCalledTimes(400);
    expect(read.mock.calls.slice(300).map(([id]) => id)).toEqual(
      Array.from({ length: 100 }, (_, i) => String(312000200 + i)),
    );
  });

  it('a cancelled event is an answer like any other, and is kept', async () => {
    const { read, reader } = setup();
    read.mockResolvedValue(buildEventRsvps({ ...facts(), cancelled: true }));
    const first = await reader('312000001');
    expect(first.cancelled).toBe(true);
    expect(first.going).toEqual([]);
    expect(first.standingOf('5001')).toEqual({ status: 'none' });
    expect(first.hostIds.length).toBeGreaterThan(0);
    await reader('312000001');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('forgets old events instead of growing without bound', async () => {
    const { read, reader, advance } = setup();
    for (let i = 0; i < 600; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reader(String(312000000 + i));
      advance(1000);
    }
    expect(read).toHaveBeenCalledTimes(600);
    // The newest is still kept.
    await reader('312000599');
    expect(read).toHaveBeenCalledTimes(600);
  });
});

describe('where Meetup may appear', () => {
  it('no file under src/lib/fees imports a Meetup client or type', () => {
    const dir = path.resolve(__dirname, '../../../src/lib/fees');
    const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(3);
    for (const name of files) {
      const source = readFileSync(path.join(dir, name), 'utf8');
      expect(source, name).not.toMatch(
        /client\/meetup|organizerMeetup|gqlClient/,
      );
    }
  });
});
