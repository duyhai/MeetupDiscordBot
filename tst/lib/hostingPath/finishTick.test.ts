import { describe, expect, it, vi } from 'vitest';

import type { LiveEvent } from '../../../src/lib/hostingPath/liveEvent.js';
import {
  FINISH_SCHEDULE,
  FinishTickDeps,
  MAX_CHECKS_PER_TICK,
  runFinishTick,
} from '../../../src/lib/hostingPath/finishTick.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import type {
  CohostRequest,
  SiteHostChange,
} from '../../../src/lib/repositories/postgresCohostRepository.js';
import { cohostRequest, event } from '../../web/host/cohostFakes.js';
import { FakeCache } from '../../web/fakeCache.js';

const HOUR = 60 * 60 * 1000;
// Wednesday 2026-12-23, noon Pacific.
const NOW = new Date('2026-12-23T20:00:00Z');
const fromNow = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const HOST = { id: '900', name: 'Sample Host' };
const SECOND = { id: '901', name: 'Sample Two' };
const ANN = { id: '5001', name: 'Sample Ann' };
const RSVP = '{"limit":12}';

const starting = (over: Partial<HostEvent> = {}) =>
  event({
    dateTime: fromNow(240).toISOString(),
    hosts: [HOST, SECOND, ANN],
    ...over,
  });
const before = {
  hostIds: [HOST.id, SECOND.id],
  title: 'Sample dinner',
  rsvp: RSVP,
};
const unfinished = (over: Partial<CohostRequest> = {}) =>
  cohostRequest({
    status: 'needs_hand',
    failure: 'Meetup did not confirm that the co-host was added.',
    baseline: before,
    decidedBy: HOST.id,
    version: 3,
    ...over,
  });

function setup(
  requests: CohostRequest[],
  events: HostEvent[] = [starting()],
  over: Partial<FinishTickDeps> = {},
  /** What a fresh read says, when it is not what the events list says. */
  live: Record<string, Partial<LiveEvent>> = {},
  changes: Omit<SiteHostChange, 'at'>[] = [],
) {
  const told: { request: string; event: string }[] = [];
  const cache = new FakeCache();
  const store = {
    unfinished: vi.fn(async (_stuckBefore: Date) => requests),
    acceptListed: vi.fn(async (id: string, version: number, _stuck: Date) => {
      const row = requests.find((r) => r.id === id);
      if (row?.version !== version || row.status === 'accepted') {
        return undefined;
      }
      Object.assign(row, { status: 'accepted', version: version + 1 });
      return { ...row };
    }),
    hostChangesAfter: vi.fn(async () =>
      changes.map((change) => ({ ...change, at: NOW })),
    ),
    forEvents: vi.fn(async () => requests),
  };
  const read = vi.fn(async (id: string): Promise<LiveEvent | undefined> => {
    const listed = events.find((e) => e.id === id);
    return (
      listed && {
        id,
        title: listed.title,
        status: 'ACTIVE',
        dateTime: listed.dateTime,
        hostIds: listed.hosts.map((h) => h.id),
        rsvp: RSVP,
        ...live[id],
      }
    );
  });
  const deps: FinishTickDeps = {
    now: () => NOW,
    cache: async () => cache,
    active: async () => true,
    store: async () => store,
    upcoming: vi.fn(async () => events),
    read,
    mayCohost: async () => true,
    announce: (request, e) => {
      told.push({ request: request.id, event: e.id });
    },
    readMs: 20,
    ...over,
  };
  return { told, store, read, cache, deps, tick: () => runFinishTick(deps) };
}

describe('runFinishTick', () => {
  it('finishes a request once Meetup lists the volunteer, and says so once', async () => {
    const t = setup([unfinished()]);
    expect(await t.tick()).toBe(1);
    expect(t.told).toEqual([{ request: '7', event: '1' }]);
    expect(await t.tick()).toBe(0);
    expect(t.told).toHaveLength(1);
    expect(t.cache.values.size).toBe(0);
  });

  it('asks for those that need a hand, or whose process died 10 minutes ago', async () => {
    const t = setup([]);
    await t.tick();
    expect(t.store.unfinished).toHaveBeenCalledWith(
      new Date(NOW.getTime() - 10 * 60 * 1000),
    );
    // Nothing to finish: Meetup is not asked at all.
    expect(t.deps.upcoming).not.toHaveBeenCalled();
  });

  it('asks Meetup nothing more while its events list lacks the volunteer', async () => {
    const t = setup([unfinished()], [starting({ hosts: [HOST, SECOND] })]);
    expect(await t.tick()).toBe(0);
    expect(t.read).not.toHaveBeenCalled();
    expect(t.told).toEqual([]);
  });

  it.each<[string, Partial<LiveEvent>]>([
    ['the volunteer is not listed any more', { hostIds: ['900', '901'] }],
    ['a host from before is gone', { hostIds: ['900', '5001'] }],
    ['the title changed', { title: 'Another dinner' }],
    ['the RSVP settings changed', { rsvp: '{"limit":2}' }],
    ['the event is cancelled', { status: 'CANCELLED' }],
    ['the event started', { dateTime: fromNow(-1).toISOString() }],
  ])('leaves it to a host when a fresh read says %s', async (_what, live) => {
    const t = setup([unfinished()], [starting()], {}, { '1': live });
    expect(await t.tick()).toBe(0);
    expect(t.store.acceptListed).not.toHaveBeenCalled();
    expect(t.told).toEqual([]);
  });

  it('a host this site removed since is not a lost host', async () => {
    const t = setup(
      [unfinished()],
      [starting()],
      {},
      { '1': { hostIds: ['900', '5001'] } },
      [{ eventId: '1', memberId: '901', action: 'remove' }],
    );
    expect(await t.tick()).toBe(1);
  });

  it('one with nothing to compare with only has to be listed', async () => {
    const t = setup([unfinished({ baseline: null })]);
    expect(await t.tick()).toBe(1);
  });

  it.each([
    ['cancelled', [starting({ counted: false })]],
    ['not coming up any more', []],
    ['already started', [starting({ dateTime: fromNow(-1).toISOString() })]],
    ['without a start that can be read', [starting({ dateTime: 'soon' })]],
  ])('leaves a request for an event that is %s', async (_what, events) => {
    const t = setup([unfinished()], events);
    expect(await t.tick()).toBe(0);
    expect(t.read).not.toHaveBeenCalled();
  });

  it('never finishes one for someone banned or suspended', async () => {
    const mayCohost = vi.fn(async () => false);
    const t = setup([unfinished()], undefined, { mayCohost });
    expect(await t.tick()).toBe(0);
    expect(mayCohost).toHaveBeenCalledWith('5001');
    expect(t.told).toEqual([]);
  });

  it.each<[string, Partial<FinishTickDeps>]>([
    [
      'their standing cannot be read',
      { mayCohost: async () => Promise.reject(new Error('down')) },
    ],
    [
      'Meetup does not answer in time',
      { read: async () => new Promise<undefined>(() => undefined) },
    ],
  ])(
    'when %s it stays, and holds back no other',
    async (_what, { mayCohost, read }) => {
      const t = setup(
        [unfinished(), unfinished({ id: '8', eventId: '2' })],
        [starting(), starting({ id: '2' })],
      );
      const only = <A extends unknown[], R>(
        bad: ((...args: A) => Promise<R>) | undefined,
        good: (...args: A) => Promise<R>,
      ) => {
        let first = true;
        return async (...args: A) => {
          const use = first && bad ? bad : good;
          first = false;
          return use(...args);
        };
      };
      t.deps.mayCohost = only(mayCohost, t.deps.mayCohost);
      t.deps.read = only(read, t.deps.read);
      expect(await t.tick()).toBe(1);
      expect(t.told.map((m) => m.request)).toEqual(['8']);
      // Tried again on the next tick.
      expect(await t.tick()).toBe(1);
      expect(t.told.map((m) => m.request)).toEqual(['8', '7']);
    },
  );

  it('says nothing when a host finished it at the same moment', async () => {
    const t = setup([unfinished()]);
    t.store.acceptListed.mockResolvedValue(undefined);
    expect(await t.tick()).toBe(0);
    expect(t.told).toEqual([]);
  });

  it('fails when the events list does not answer, so a lasting outage is alerted', async () => {
    const t = setup([unfinished()], [], {
      upcoming: async () => new Promise(() => undefined),
    });
    await expect(t.tick()).rejects.toThrow();
    expect(t.cache.values.size).toBe(0);
  });

  it('stops a run that is already going once the flag is Off', async () => {
    let on = true;
    const t = setup([unfinished(), unfinished({ id: '8' })], undefined, {
      active: async () => on,
      announce: () => {
        on = false;
      },
    });
    expect(await t.tick()).toBe(1);
  });

  it('reads at most so many events from Meetup in one tick', async () => {
    const many = Array.from({ length: MAX_CHECKS_PER_TICK + 3 }, (_, i) =>
      unfinished({ id: String(100 + i) }),
    );
    const t = setup(many);
    expect(await t.tick()).toBe(MAX_CHECKS_PER_TICK);
    expect(t.read).toHaveBeenCalledTimes(MAX_CHECKS_PER_TICK);
  });

  it('does nothing in the quiet hours, or while another process has the lease', async () => {
    const early = setup([unfinished()], undefined, {
      now: () => new Date('2026-12-23T17:59:00Z'),
    });
    expect(await early.tick()).toBe(0);
    const t = setup([unfinished()]);
    await t.cache.set('cohost-finish-claim', 'someone-else');
    expect(await t.tick()).toBe(0);
    expect(t.told).toEqual([]);
  });

  it('runs every 10 minutes, and its alert names nobody', () => {
    expect(FINISH_SCHEDULE.everyMs).toBe(10 * 60 * 1000);
    expect(FINISH_SCHEDULE.failing.description).toBe(
      'Co-host requests that need a hand are not finishing by themselves. A host can still finish them on the request page.',
    );
  });

  it('logs only the name of what went wrong', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await setup([unfinished()], undefined, {
        read: async () => {
          throw new TypeError('secret detail');
        },
      }).tick();
      const logged = JSON.stringify(out.mock.calls);
      expect(logged).toContain('Co-host request not checked: TypeError');
      expect(logged).not.toContain('secret');
    } finally {
      out.mockRestore();
    }
  });
});
