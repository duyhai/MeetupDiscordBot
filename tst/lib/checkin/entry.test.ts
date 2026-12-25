/* eslint-disable no-await-in-loop -- one case after another */
import { describe, expect, it, vi } from 'vitest';

import {
  CheckinEntryDeps,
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
    event: vi.fn(async () => sampleEvent()),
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
