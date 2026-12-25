/* eslint-disable no-await-in-loop -- one case after another */
import { describe, expect, it, vi } from 'vitest';

import {
  OPENING_LEASE_KEY,
  OpeningTickDeps,
  openingWords,
  runOpeningTick,
} from '../../../src/lib/hosts/checkinOpeningTick.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import {
  COHOST_ID,
  DAY,
  EVENT_ID,
  HOST_ID,
  HOUR,
  START,
  sampleEvent,
} from '../../web/host/checkinFakes.js';
import { FakeCache } from '../../web/fakeCache.js';

const at = (ms: number) => new Date(START.getTime() + ms);
const listed = (over: Partial<HostEvent> = {}): HostEvent => ({
  id: EVENT_ID,
  title: 'Sample Dumpling Night',
  dateTime: START.toISOString(),
  eventUrl: 'https://www.meetup.com/sample-group/events/900/',
  type: 'food',
  counted: true,
  hosts: [
    { id: HOST_ID, name: 'Sample Dee' },
    { id: COHOST_ID, name: 'Sample Cho' },
  ],
  ...over,
});

/** The table's own rule: the first claim wins, for good. */
function claims() {
  const rows = new Set<string>();
  return {
    rows,
    told: async (eventId: string) =>
      new Set(
        [...rows]
          .filter((r) => r.startsWith(`${eventId}/`))
          .map((r) => r.split('/')[1]),
      ),
    claim: vi.fn(async (eventId: string, memberId: string) => {
      const key = `${eventId}/${memberId}`;
      const first = !rows.has(key);
      rows.add(key);
      return first;
    }),
  };
}

function setup(now: Date, over: Partial<OpeningTickDeps> = {}) {
  let clock = now;
  const store = claims();
  const cache = new FakeCache();
  const send = vi.fn(
    async (_to: string, _words: unknown, _whose: unknown) => undefined,
  );
  const alert = vi.fn(async (_entry: unknown) => true);
  const deps: OpeningTickDeps = {
    now: () => clock,
    cache: async () => cache,
    active: async () => true,
    upcoming: vi.fn(async () => [listed()]),
    freshEvent: vi.fn(async () => sampleEvent()),
    reach: vi.fn(async (memberId: string) => ({
      discordId: `d${memberId}`,
      leadership: false,
    })),
    includes: vi.fn(async () => true),
    stopped: vi.fn(async () => false),
    store: async () => store,
    send,
    alert,
    ...over,
  };
  return {
    deps,
    store,
    cache,
    send,
    alert,
    to: () => send.mock.calls.map(([to]) => to),
    set: (next: Date) => {
      clock = next;
    },
    tick: () => runOpeningTick(deps),
  };
}

describe('runOpeningTick', () => {
  it('tells every host and co-host once, when check-in opens', async () => {
    const t = setup(at(-HOUR - 1));
    expect(await t.tick()).toBe(0);
    expect(t.to()).toEqual([]);
    t.set(at(-HOUR));
    expect(await t.tick()).toBe(2);
    expect(t.to()).toEqual([`d${HOST_ID}`, `d${COHOST_ID}`]);
    t.set(at(-HOUR / 2));
    expect(await t.tick()).toBe(0);
    expect(t.to()).toHaveLength(2);
    expect(t.cache.values.has(OPENING_LEASE_KEY)).toBe(false);
  });

  it('says the approved words', () => {
    const event = { ...sampleEvent(), title: 'Sample noodle night' };
    expect(openingWords(event)).toEqual({
      content:
        'Check-in is open for **Sample noodle night**, which starts at 6 PM.\n' +
        'Mark people as they arrive. You can change a mark until Saturday, December 19.',
      button: 'Open check-in',
      path: '/host/events/900/checkin',
    });
  });

  it('a title cannot ping anyone or change how the message looks', () => {
    const { content } = openingWords({
      ...sampleEvent(),
      title: '@everyone **big**\n# news <@123456789012345678>',
    });
    expect(content.split('\n')).toHaveLength(2);
    expect(content).not.toContain('@everyone');
    expect(content).not.toMatch(/<@\d/);
    expect(content).not.toContain('**big**');
  });

  it('says nothing once the event has started, so turning it on late sends no old ones', async () => {
    const t = setup(at(0));
    expect(await t.tick()).toBe(0);
    expect(t.deps.freshEvent).not.toHaveBeenCalled();
    // Turned on between opening and the start: still useful.
    t.set(at(-60_000));
    expect(await t.tick()).toBe(2);
  });

  it('two events on one day are told about each at its own time', async () => {
    const later = listed({
      id: '901',
      dateTime: at(3 * HOUR).toISOString(),
    });
    const t = setup(at(-HOUR), {
      upcoming: async () => [listed(), later],
      freshEvent: async (id) => ({
        ...sampleEvent(),
        eventId: id,
        startsAt: id === '901' ? at(3 * HOUR) : START,
      }),
    });
    expect(await t.tick()).toBe(2);
    t.set(at(2 * HOUR));
    expect(await t.tick()).toBe(2);
  });

  it('only to people the switch includes, asked for each one as the page asks', async () => {
    const includes = vi.fn(
      async (who: { meetupMemberId: string }) =>
        who.meetupMemberId === COHOST_ID,
    );
    const t = setup(at(-HOUR), {
      includes,
      reach: async (id) => ({ discordId: `d${id}`, leadership: true }),
    });
    expect(await t.tick()).toBe(1);
    expect(t.to()).toEqual([`d${COHOST_ID}`]);
    expect(includes).toHaveBeenCalledWith({
      meetupMemberId: HOST_ID,
      leadership: true,
    });
    // Not marked as told: someone included a little later still hears.
    expect(t.store.rows).toEqual(new Set([`${EVENT_ID}/${COHOST_ID}`]));
  });

  it('nothing to someone the site turns away or with no Discord, and no claim for them', async () => {
    const t = setup(at(-HOUR), { reach: async () => undefined });
    expect(await t.tick()).toBe(0);
    expect(t.store.claim).not.toHaveBeenCalled();
    expect(t.deps.freshEvent).not.toHaveBeenCalled();
  });

  it('reads the event again just before sending: cancelled or moved, it sends nothing', async () => {
    for (const fresh of [
      { ...sampleEvent(), cancelled: true },
      { ...sampleEvent(), startsAt: at(DAY), endsAt: at(DAY + HOUR) },
      { ...sampleEvent(), startsAt: at(-2 * HOUR) },
    ]) {
      const t = setup(at(-HOUR), { freshEvent: async () => fresh });
      expect(await t.tick()).toBe(0);
      expect(t.store.claim).not.toHaveBeenCalled();
    }
  });

  it('someone who is no longer a host by then gets nothing', async () => {
    const t = setup(at(-HOUR), {
      freshEvent: async () => ({ ...sampleEvent(), hostIds: [COHOST_ID] }),
    });
    expect(await t.tick()).toBe(1);
    expect(t.to()).toEqual([`d${COHOST_ID}`]);
  });

  it('a co-host added since the list was read is told too', async () => {
    const t = setup(at(-HOUR), {
      upcoming: async () => [
        listed({ hosts: [{ id: HOST_ID, name: 'Sample Dee' }] }),
      ],
    });
    await t.tick();
    expect(t.to()).toEqual([`d${HOST_ID}`, `d${COHOST_ID}`]);
  });

  it('a refused message is not tried again, and does not stop the others', async () => {
    const t = setup(at(-HOUR));
    t.send.mockRejectedValueOnce(new Error('Cannot send messages'));
    expect(await t.tick()).toBe(1);
    expect(await t.tick()).toBe(0);
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  it('a failure before the claim is tried again at the next tick', async () => {
    let down = true;
    const reach = async (id: string) => {
      if (down && id === HOST_ID) {
        throw new Error('Postgres is down');
      }
      return { discordId: `d${id}`, leadership: false };
    };
    const t = setup(at(-HOUR), { reach });
    await expect(t.tick()).rejects.toThrow('1 host');
    expect(t.to()).toEqual([`d${COHOST_ID}`]);
    down = false;
    expect(await t.tick()).toBe(1);
    expect(t.to()).toEqual([`d${COHOST_ID}`, `d${HOST_ID}`]);
  });

  it('an event deleted since is no failure; one that cannot be read is', async () => {
    const gone = setup(at(-HOUR), {
      freshEvent: async () => Promise.reject(new EventNotFoundError()),
    });
    expect(await gone.tick()).toBe(0);
    const down = setup(at(-HOUR), {
      freshEvent: async () => Promise.reject(new Error('Meetup is down')),
    });
    await expect(down.tick()).rejects.toThrow();
    expect(down.store.claim).not.toHaveBeenCalled();
  });

  it('goes out for an early morning event too', async () => {
    // 7 AM Pacific, opening at 6 AM.
    const early = new Date('2026-12-13T15:00:00Z');
    const t = setup(new Date(early.getTime() - HOUR), {
      upcoming: async () => [listed({ dateTime: early.toISOString() })],
      freshEvent: async () => ({ ...sampleEvent(), startsAt: early }),
    });
    expect(await t.tick()).toBe(2);
  });

  it('two processes at once send one message each', async () => {
    const a = setup(at(-HOUR));
    const b = { ...a.deps, cache: async () => new FakeCache() };
    const [one, two] = await Promise.all([a.tick(), runOpeningTick(b)]);
    expect((one ?? 0) + (two ?? 0)).toBe(2);
    expect(a.send).toHaveBeenCalledTimes(2);
  });

  it('the event starting between two messages: the second does not go out', async () => {
    const t = setup(at(-60_000));
    t.send.mockImplementationOnce(async () => {
      t.set(at(0));
      return undefined;
    });
    expect(await t.tick()).toBe(1);
    expect(t.to()).toEqual([`d${HOST_ID}`]);
    expect(t.store.rows).toEqual(new Set([`${EVENT_ID}/${HOST_ID}`]));
  });

  it('carries whose message it is, for the button that stops them', async () => {
    const t = setup(at(-HOUR));
    await t.tick();
    expect(t.send).toHaveBeenCalledWith(
      `d${HOST_ID}`,
      openingWords(sampleEvent()),
      { memberId: HOST_ID, eventId: EVENT_ID },
    );
  });

  it('does nothing while another process holds the lease, or while the switch is off', async () => {
    const t = setup(at(-HOUR));
    await t.cache.set(OPENING_LEASE_KEY, 'other');
    expect(await t.tick()).toBeUndefined();
    const off = setup(at(-HOUR), { active: async () => false });
    expect(await off.tick()).toBeUndefined();
    expect(off.deps.upcoming).not.toHaveBeenCalled();
  });
});

describe('a host who stopped the reminders', () => {
  const only = (stopped: string) => vi.fn(async (id: string) => id === stopped);

  it('gets none, is not claimed, and the other host still does', async () => {
    const t = setup(at(-HOUR), { stopped: only(HOST_ID) });
    expect(await t.tick()).toBe(1);
    expect(t.to()).toEqual([`d${COHOST_ID}`]);
    expect(t.store.rows).toEqual(new Set([`${EVENT_ID}/${COHOST_ID}`]));
    // Asked before anything else is looked up about them.
    expect(t.deps.reach).not.toHaveBeenCalledWith(HOST_ID);
  });

  it('when all of them stopped, the event is not read from Meetup', async () => {
    const t = setup(at(-HOUR), { stopped: async () => true });
    expect(await t.tick()).toBe(0);
    expect(t.deps.freshEvent).not.toHaveBeenCalled();
    expect(t.store.claim).not.toHaveBeenCalled();
  });

  it('turning them back on before the start still brings this one', async () => {
    let off = true;
    const t = setup(at(-HOUR), {
      stopped: async (id) => off && id === HOST_ID,
    });
    await t.tick();
    off = false;
    expect(await t.tick()).toBe(1);
    expect(t.to()).toEqual([`d${COHOST_ID}`, `d${HOST_ID}`]);
  });

  it('is asked again right before the claim: a stop pressed meanwhile counts', async () => {
    let pressed = false;
    const t = setup(at(-HOUR), {
      stopped: vi.fn(async (id: string) => pressed && id === HOST_ID),
      reach: async (id) => ({ discordId: `d${id}`, leadership: false }),
    });
    // The last thing looked up before the claim.
    t.deps.includes = async (who) => {
      pressed ||=
        who.meetupMemberId === HOST_ID &&
        vi.mocked(t.deps.freshEvent).mock.calls.length > 0;
      return true;
    };
    expect(await t.tick()).toBe(1);
    expect(t.to()).toEqual([`d${COHOST_ID}`]);
    expect(t.store.rows.has(`${EVENT_ID}/${HOST_ID}`)).toBe(false);
  });

  it('a choice that cannot be read sends nothing, claims nothing, and is tried again', async () => {
    let down = true;
    const t = setup(at(-HOUR), {
      stopped: async (id) => {
        if (down && id === HOST_ID) {
          throw new Error('Postgres is down');
        }
        return false;
      },
    });
    await expect(t.tick()).rejects.toThrow('1 host');
    expect(t.to()).toEqual([`d${COHOST_ID}`]);
    expect(t.store.rows.has(`${EVENT_ID}/${HOST_ID}`)).toBe(false);
    down = false;
    expect(await t.tick()).toBe(1);
  });

  it('unreadable only at the last look: still nothing sent, nothing claimed', async () => {
    const stopped = vi.fn(async (_id: string) => false);
    const t = setup(at(-HOUR), {
      stopped,
      upcoming: async () => [
        listed({ hosts: [{ id: HOST_ID, name: 'Sample Dee' }] }),
      ],
      freshEvent: async () => ({ ...sampleEvent(), hostIds: [HOST_ID] }),
    });
    stopped
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('Postgres is down'));
    await expect(t.tick()).rejects.toThrow('1 host');
    expect(t.send).not.toHaveBeenCalled();
    expect(t.store.claim).not.toHaveBeenCalled();
  });
});

describe('when Discord does not take the messages', () => {
  /** Discord's own answer for an inbox closed to the bot. */
  const closed = () =>
    Object.assign(new Error('Cannot send messages to this user'), {
      code: 50007,
    });

  it('every one refused: staff hear once, and none is sent again', async () => {
    const t = setup(at(-HOUR));
    t.send.mockRejectedValue(closed());
    expect(await t.tick()).toBe(0);
    expect(t.alert).toHaveBeenCalledTimes(1);
    const words = JSON.stringify(t.alert.mock.calls[0]);
    expect(words).toContain('2 of 2');
    expect(words).not.toContain(HOST_ID);
    await t.tick();
    expect(t.send).toHaveBeenCalledTimes(2);
    expect(t.alert).toHaveBeenCalledTimes(1);
  });

  it('one closed inbox is no news, alone or among others', async () => {
    const t = setup(at(-HOUR));
    t.send.mockRejectedValueOnce(closed());
    expect(await t.tick()).toBe(1);
    const alone = setup(at(-HOUR), {
      freshEvent: async () => ({ ...sampleEvent(), hostIds: [HOST_ID] }),
    });
    alone.send.mockRejectedValue(closed());
    expect(await alone.tick()).toBe(0);
    expect([t.alert, alone.alert].map((a) => a.mock.calls.length)).toEqual([
      0, 0,
    ]);
  });

  it('any other failure is told, even when the rest went out', async () => {
    const t = setup(at(-HOUR));
    t.send.mockRejectedValueOnce(new Error('Service Unavailable'));
    expect(await t.tick()).toBe(1);
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.alert.mock.calls[0])).toContain('1 of 2');
  });

  it('an alert that fails does not break the tick', async () => {
    const t = setup(at(-HOUR));
    t.send.mockRejectedValue(new Error('down'));
    t.alert.mockRejectedValue(new Error('down too'));
    expect(await t.tick()).toBe(0);
  });
});
