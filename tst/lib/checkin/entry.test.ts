/* eslint-disable no-await-in-loop -- one case after another */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CheckinEntryDeps,
  alreadyAsked,
  historyCheckins,
  homeCheckins,
} from '../../../src/lib/checkin/entry.js';
import type { CheckinEventState } from '../../../src/lib/checkin/types.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import {
  ALL_MARKS,
  COHOST_ID,
  DAY,
  END,
  EVENT_ID,
  HOST_ID,
  HOUR,
  MID_MARKS,
  START,
  sampleEvent,
} from '../../web/host/checkinFakes.js';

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
const WHO = { meetupMemberId: HOST_ID, leadership: false };

function setup(
  now: Date,
  over: Partial<CheckinEntryDeps> = {},
  events: HostEvent[] = [listed()],
) {
  const store = {
    stateOf: vi.fn(async (eventId: string): Promise<CheckinEventState> => ({
      eventId,
      finishedAt: null,
      finishedBy: null,
    })),
    marksOf: vi.fn(async () => MID_MARKS),
  };
  const deps = {
    features: { decide: vi.fn(async () => true) },
    groupEvents: vi.fn(async () => events),
    event: vi.fn(async (_id: string) => sampleEvent()),
    store: async () => store,
    countedSince: vi.fn(async (): Promise<Date | undefined> => undefined),
    now: () => now,
    deadlineMs: 50,
    ...over,
  };
  return { deps, store };
}
const never = () => new Promise<never>(() => undefined);
const at = (ms: number) => new Date(START.getTime() + ms);

describe('homeCheckins', () => {
  it('says when check-in opens, days ahead, without reading the event', async () => {
    const { deps } = setup(at(-3 * DAY));
    const home = await homeCheckins(deps, WHO);
    expect(home.ahead.get(EVENT_ID)).toMatchObject({
      phase: 'before',
      onTheDay: false,
      opensAt: at(-HOUR),
    });
    expect(deps.event).not.toHaveBeenCalled();
    expect(home.toFinish).toEqual([]);
  });

  it('is on the day from midnight Pacific, and open one hour before the start', async () => {
    // 9 AM on the day; the event is at 6 PM.
    const morning = await homeCheckins(setup(at(-9 * HOUR)).deps, WHO);
    expect(morning.ahead.get(EVENT_ID)).toMatchObject({
      phase: 'before',
      onTheDay: true,
    });
    const open = await homeCheckins(setup(at(-HOUR)).deps, WHO);
    expect(open.ahead.get(EVENT_ID)).toMatchObject({
      phase: 'open',
      onTheDay: true,
    });
  });

  it('works the same for a co-host, and for nobody else', async () => {
    const { deps } = setup(at(-HOUR));
    const cohost = await homeCheckins(deps, {
      ...WHO,
      meetupMemberId: COHOST_ID,
    });
    expect(cohost.ahead.size).toBe(1);
    const other = await homeCheckins(deps, { ...WHO, meetupMemberId: '7' });
    expect(other.ahead.size).toBe(0);
  });

  it('reads the group list with one filter all day, whoever asks', async () => {
    const groupEvents = vi.fn(async (_filter: object) => [listed()]);
    await homeCheckins(setup(at(-3 * HOUR), { groupEvents }).deps, WHO);
    await homeCheckins(setup(at(-2 * HOUR), { groupEvents }).deps, {
      ...WHO,
      meetupMemberId: COHOST_ID,
    });
    const [[first], [second]] = groupEvents.mock.calls;
    expect(second).toEqual(first);
    expect(JSON.stringify(first)).not.toContain(HOST_ID);
  });

  it('someone marked only on Meetup needs no mark here, once both count', async () => {
    const marked = MID_MARKS.map((m) => m.memberId);
    const [first] = sampleEvent().going.filter(
      (g) => !marked.includes(g.meetupMemberId),
    );
    const event = async () => ({
      ...sampleEvent(),
      meetupSays: new Map([[first.meetupMemberId, 'no-show' as const]]),
    });
    const left = async (countedSince: () => Promise<Date | undefined>) =>
      (await homeCheckins(setup(END, { event, countedSince }).deps, WHO))
        .toFinish[0].left;
    expect(await left(async () => at(-DAY))).toBe(4);
    // Off, or not readable just now: they are asked for.
    expect(await left(async () => undefined)).toBe(5);
    expect(await left(() => Promise.reject(new Error('down')))).toBe(5);
  });

  it('an event past midnight stays until it ends', async () => {
    const late = sampleEvent();
    late.endsAt = at(8 * HOUR); // 2 AM the next day
    const { deps } = setup(at(7 * HOUR), { event: async () => late });
    const home = await homeCheckins(deps, WHO);
    expect(home.ahead.get(EVENT_ID)?.phase).toBe('open');
  });

  it('the moment it ends it is over, and waits to be finished', async () => {
    const { deps } = setup(END);
    const home = await homeCheckins(deps, WHO);
    expect(home.ahead.size).toBe(0);
    expect(home.over).toEqual(new Set([EVENT_ID]));
    expect(home.toFinish).toMatchObject([
      {
        left: 5,
        closesAt: new Date(END.getTime() + 7 * DAY),
        countsHere: false,
      },
    ]);
  });

  it('does not count the viewer among those left', async () => {
    const event = sampleEvent({ hostsGoing: true });
    const { deps } = setup(END, { event: async () => event });
    // Five people and the co-host; the host cannot mark themself.
    expect((await homeCheckins(deps, WHO)).toFinish[0].left).toBe(6);
  });

  it('says 0 left when all are marked and Finish was not pressed', async () => {
    const { deps, store } = setup(END);
    store.marksOf.mockResolvedValue(ALL_MARKS);
    expect((await homeCheckins(deps, WHO)).toFinish[0].left).toBe(0);
  });

  it('goes away once finished, after 7 days, and when nobody was going', async () => {
    const done = setup(END);
    done.store.stateOf.mockResolvedValue({
      eventId: EVENT_ID,
      finishedAt: END,
      finishedBy: HOST_ID,
    });
    const finished = await homeCheckins(done.deps, WHO);
    expect(finished.toFinish).toEqual([]);
    expect(finished.over.has(EVENT_ID)).toBe(true);
    const lastMinute = new Date(END.getTime() + 7 * DAY - 1);
    expect(
      (await homeCheckins(setup(lastMinute).deps, WHO)).toFinish,
    ).toHaveLength(1);
    const closed = new Date(END.getTime() + 7 * DAY);
    expect((await homeCheckins(setup(closed).deps, WHO)).toFinish).toEqual([]);
    const nobody = setup(END, {
      event: async () => sampleEvent({ going: [] }),
    });
    nobody.store.marksOf.mockResolvedValue([]);
    expect((await homeCheckins(nobody.deps, WHO)).toFinish).toEqual([]);
  });

  it('shows nothing for an event that was cancelled, deleted, or is no longer theirs', async () => {
    const cancelled = { ...sampleEvent(), cancelled: true };
    const others = { ...sampleEvent(), hostIds: ['7'] };
    for (const event of [
      async () => cancelled,
      async () => others,
      async () => Promise.reject(new EventNotFoundError()),
    ]) {
      const open = await homeCheckins(setup(at(0), { event }).deps, WHO);
      const after = await homeCheckins(setup(END, { event }).deps, WHO);
      expect([open.ahead.size, after.toFinish.length]).toEqual([0, 0]);
    }
  });

  it('shows nothing and reads nothing when the switch leaves them out or cannot be read', async () => {
    for (const decide of [
      vi.fn(async () => false),
      vi.fn(async () => Promise.reject(new Error('down'))),
    ]) {
      const { deps } = setup(at(0), { features: { decide } });
      const home = await homeCheckins(deps, WHO, Promise.resolve([listed()]));
      expect(home.ahead.size + home.toFinish.length + home.over.size).toBe(0);
      expect(deps.groupEvents).not.toHaveBeenCalled();
      expect(decide).toHaveBeenCalledWith('check-in', WHO);
    }
  });

  it('a slow or failed group list leaves what Home already knows, and never rejects', async () => {
    for (const groupEvents of [
      never,
      async () => Promise.reject(new Error()),
    ]) {
      const { deps } = setup(at(-HOUR), { groupEvents });
      expect((await homeCheckins(deps, WHO)).ahead.size).toBe(0);
      const own = await homeCheckins(deps, WHO, Promise.resolve([listed()]));
      expect(own.ahead.size).toBe(1);
      const failed = Promise.reject(new Error('Meetup is down'));
      expect((await homeCheckins(deps, WHO, failed)).ahead.size).toBe(0);
    }
  });

  it('when the event cannot be read: open near the start, nothing once its end is unknown', async () => {
    for (const event of [never, async () => Promise.reject(new Error())]) {
      const soon = await homeCheckins(setup(at(-HOUR), { event }).deps, WHO);
      expect(soon.ahead.get(EVENT_ID)?.phase).toBe('open');
      const later = await homeCheckins(
        setup(at(5 * HOUR), { event }).deps,
        WHO,
      );
      expect([
        later.ahead.size,
        later.toFinish.length,
        later.over.size,
      ]).toEqual([0, 0, 0]);
    }
  });

  it('when the marks cannot be read: no card with a guessed number', async () => {
    const { deps } = setup(END, {
      store: async () => Promise.reject(new Error()),
    });
    const home = await homeCheckins(deps, WHO);
    expect([home.toFinish.length, home.over.size]).toEqual([0, 0]);
  });

  it('two events on one day are both there, soonest first', async () => {
    const two = [
      listed({ id: '901', dateTime: at(3 * HOUR).toISOString() }),
      listed(),
    ];
    const { deps } = setup(at(-9 * HOUR), {}, two);
    const home = await homeCheckins(deps, WHO);
    expect([...home.ahead.keys()]).toEqual([EVENT_ID, '901']);
  });

  it('knows when our own no-show marks count', async () => {
    const before = setup(END, { countedSince: async () => at(-DAY) });
    expect((await homeCheckins(before.deps, WHO)).toFinish[0].countsHere).toBe(
      true,
    );
    const later = setup(END, { countedSince: async () => at(HOUR) });
    expect((await homeCheckins(later.deps, WHO)).toFinish[0].countsHere).toBe(
      false,
    );
    const down = setup(END, {
      countedSince: async () => Promise.reject(new Error()),
    });
    expect((await homeCheckins(down.deps, WHO)).toFinish[0].countsHere).toBe(
      false,
    );
  });
});

describe('the one time limit around everything Home reads', () => {
  const LIMIT_MS = 4_000;
  afterEach(() => {
    vi.useRealTimers();
  });

  /** `value` after 3.9 seconds, as from a very slow Meetup or database. */
  const slow =
    <T>(value: T) =>
    () =>
      new Promise<T>((resolve) => {
        setTimeout(() => resolve(value), 3_900);
      });

  /** What `run` gave after exactly LIMIT_MS; undefined when it still waits. */
  async function inTime<T>(run: () => Promise<T>): Promise<T | undefined> {
    vi.useFakeTimers();
    let answer: T | undefined;
    const done = run().then((value) => {
      answer = value;
    });
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    const seen = answer;
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    return seen;
  }

  it('every read slow: it answers at the limit, with what is known by then', async () => {
    const store = {
      stateOf: vi.fn(
        slow({ eventId: EVENT_ID, finishedAt: null, finishedBy: null }),
      ),
      marksOf: vi.fn(slow(MID_MARKS)),
    };
    const { deps } = setup(at(HOUR), {
      deadlineMs: undefined,
      features: { decide: slow(true) },
      groupEvents: vi.fn(slow([listed()])),
      event: vi.fn(slow(sampleEvent())),
      store: async () => store,
      countedSince: vi.fn(slow(undefined)),
    });
    const home = await inTime(() =>
      homeCheckins(deps, WHO, Promise.resolve([listed()])),
    );
    // The person is included and their own list is known: open, as listed.
    expect(home?.ahead.get(EVENT_ID)?.phase).toBe('open');
    // And nothing more is read for a page that has gone out already.
    expect(deps.event).not.toHaveBeenCalled();
  });

  it('every read but the switch slow: the same', async () => {
    const { deps } = setup(at(-HOUR / 2), {
      deadlineMs: undefined,
      groupEvents: slow([listed()]),
      event: slow(sampleEvent()),
    });
    const home = await inTime(() =>
      homeCheckins(deps, WHO, slow([listed()])()),
    );
    expect(home?.ahead.get(EVENT_ID)?.phase).toBe('open');
  });

  it('a group list that hangs does not hold back their own events', async () => {
    const { deps } = setup(END, {
      deadlineMs: undefined,
      groupEvents: never,
      countedSince: slow(at(-DAY)),
    });
    const home = await inTime(() =>
      homeCheckins(deps, WHO, Promise.resolve([listed()])),
    );
    expect(home?.over).toEqual(new Set([EVENT_ID]));
    expect(home?.toFinish).toMatchObject([{ left: 5, countsHere: true }]);
  });

  it('one event that hangs does not take the others with it', async () => {
    const two = [
      listed({ id: '901', dateTime: at(-DAY).toISOString() }),
      listed(),
    ];
    const { deps } = setup(
      END,
      {
        deadlineMs: undefined,
        event: vi.fn(async (id: string) => {
          if (id === '901') {
            await never();
          }
          return sampleEvent();
        }),
        countedSince: never,
      },
      two,
    );
    const home = await inTime(() => homeCheckins(deps, WHO));
    expect(home?.toFinish).toMatchObject([
      { event: { id: EVENT_ID }, countsHere: false },
    ]);
    expect(home?.over.has('901')).toBe(false);
  });

  it('the switch asked for the menu is not asked again, and its wait counts', async () => {
    const { deps } = setup(at(0), { deadlineMs: undefined, event: never });
    expect(alreadyAsked(deps, { on: false, tookMs: 5 })).toBeUndefined();
    // No answer is not a no: nothing shows, and Home knows it was not read.
    const unread = { on: false, unread: true, tookMs: 5 };
    const lost = alreadyAsked(deps, unread) ?? deps;
    expect(await homeCheckins(lost, WHO)).toMatchObject({ read: false });
    expect(await historyCheckins(lost, WHO, [listed()])).toBeUndefined();
    expect(deps.groupEvents).not.toHaveBeenCalled();
    // Asked by nobody before: the page asks itself.
    expect(alreadyAsked(deps, undefined)).toBe(deps);
    const rest = alreadyAsked(deps, { on: true, tookMs: 900 });
    expect(rest?.deadlineMs).toBe(LIMIT_MS - 900);
    expect(alreadyAsked(deps, { on: true, tookMs: 9_000 })?.deadlineMs).toBe(0);
    await inTime(() => homeCheckins(rest ?? deps, WHO));
    expect(deps.features.decide).not.toHaveBeenCalled();
  });

  it('a switch that hangs shows nothing, at the limit', async () => {
    const { deps } = setup(at(0), {
      deadlineMs: undefined,
      features: { decide: never },
    });
    const home = await inTime(() =>
      homeCheckins(deps, WHO, Promise.resolve([listed()])),
    );
    expect(home).toMatchObject({ read: false });
    expect(home?.ahead.size).toBe(0);
    expect(deps.groupEvents).not.toHaveBeenCalled();
  });

  it('My hosting has the same limit: the button stays, the count is "no"', async () => {
    const { deps } = setup(at(DAY), {
      deadlineMs: undefined,
      features: { decide: slow(true) },
      countedSince: slow(at(-DAY)),
    });
    const history = await inTime(() => historyCheckins(deps, WHO, [listed()]));
    expect(history?.open).toEqual(new Set([EVENT_ID]));
    expect(history?.countsHere(listed())).toBe(false);
  });

  it('looks up at most 8 started events, the latest ones', async () => {
    const many = Array.from({ length: 11 }, (_, i) =>
      listed({
        id: String(910 + i),
        dateTime: at(-(i + 1) * HOUR).toISOString(),
      }),
    );
    const event = vi.fn(async (_id: string) => sampleEvent());
    const { deps } = setup(at(0), { event }, many);
    const home = await homeCheckins(deps, WHO, Promise.resolve(many));
    expect(event.mock.calls.map(([id]) => id)).toEqual(
      many.slice(0, 8).map((e) => e.id),
    );
    // The other three may wait to be finished: that is not known.
    expect(home.read).toBe(false);
    const eight = setup(at(0), {}, many.slice(0, 8));
    expect((await homeCheckins(eight.deps, WHO)).read).toBe(true);
  });
});

describe('historyCheckins', () => {
  it('opens check-in for events of the last 7 days', async () => {
    const { deps } = setup(at(6 * DAY));
    const old = listed({ id: '800', dateTime: at(-2 * DAY).toISOString() });
    const history = await historyCheckins(deps, WHO, [listed(), old]);
    expect(history?.open).toEqual(new Set([EVENT_ID]));
    expect(history?.countsHere(listed())).toBe(false);
  });

  it('is absent when the switch leaves them out or cannot be read', async () => {
    for (const decide of [
      async () => false,
      async () => Promise.reject(new Error('down')),
    ]) {
      const { deps } = setup(at(DAY), { features: { decide } });
      expect(await historyCheckins(deps, WHO, [listed()])).toBeUndefined();
    }
  });
});
