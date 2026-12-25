/**
 * The tick that tells leadership about a "not sure" whose note did not go.
 * Fakes only; invented ids.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  DOUBT_KEPT_MS,
  DOUBTS_PER_TICK,
  DoubtTickDeps,
  runDoubtTick,
} from '../../../src/lib/checkin/doubtTick.js';
import { checkinNoteLinks } from '../../../src/lib/checkin/noteLinks.js';
import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import type { PostgresCheckinRepository } from '../../../src/lib/repositories/postgresCheckinRepository.js';
import { sampleEvent } from '../../web/host/checkinFakes.js';

const NOW = new Date('2026-12-13T05:00:00Z');
type Waiting = Awaited<ReturnType<PostgresCheckinRepository['waitingDoubts']>>;
const waiting = (n: number): Waiting =>
  Array.from({ length: n }, (_, i) => ({
    eventId: String(900 + i),
    memberId: String(1001 + i),
    host: '4242',
    via: 'host',
  }));

function setup(over: Partial<DoubtTickDeps> = {}, n = 1) {
  const store = {
    waitingDoubts: vi.fn(async () => waiting(n)),
    claimNote: vi.fn(async () => ({ state: 'claimed' as const, id: '7' })),
    noteSent: vi.fn(async () => undefined),
    releaseNote: vi.fn(async () => undefined),
  };
  const alert = vi.fn(async (_entry: LogEntry): Promise<unknown> => true);
  const deps: DoubtTickDeps = {
    now: () => NOW,
    active: async () => true,
    store: vi.fn(async () => store),
    event: vi.fn(async () => sampleEvent()),
    alert,
    ...over,
  };
  return { deps, store, alert };
}

describe('runDoubtTick', () => {
  it('sends the same note the page sends, claimed first and then recorded', async () => {
    const { deps, store, alert } = setup();
    expect(await runDoubtTick(deps)).toBe(1);
    expect(store.waitingDoubts).toHaveBeenCalledWith(
      new Date(NOW.getTime() - DOUBT_KEPT_MS),
      DOUBTS_PER_TICK,
      [],
    );
    expect(store.claimNote).toHaveBeenCalledWith({
      eventId: '900',
      kind: 'not-sure',
      memberId: '1001',
      sentBy: '4242',
    });
    const [entry] = alert.mock.calls[0];
    expect(entry.title).toBe('Check-in: host was not sure about a photo');
    expect(JSON.stringify(entry.fields)).toContain('Sample Dumpling Night');
    expect(store.noteSent).toHaveBeenCalledWith('7');
  });

  it('has the links every note has, and calls leadership looking in what they are', async () => {
    const { deps, store, alert } = setup();
    await runDoubtTick(deps);
    store.waitingDoubts.mockResolvedValue([
      { ...waiting(1)[0], via: 'leadership' },
    ]);
    await runDoubtTick(deps);
    const [fromHost, fromLeader] = alert.mock.calls.map(([entry]) => entry);
    const open = (entry: LogEntry) =>
      entry.fields?.find((f) => f.name === 'Open')?.value;
    expect(open(fromHost)).toBe(
      checkinNoteLinks({
        eventId: '900',
        memberId: '1001',
        sentBy: '4242',
        via: 'host',
      }),
    );
    expect(fromLeader.title).toBe(
      'Check-in: leadership was not sure about a photo',
    );
    expect(fromLeader.fields?.map((f) => f.name)).toEqual([
      'Event',
      'Sent by leadership',
      'Attendee',
      'Open',
    ]);
    expect(open(fromLeader)).toContain("Sender's Meetup profile");
    expect(JSON.stringify(fromLeader)).not.toMatch(/\bhost\b(?!\/)/i);
  });

  it('touches nothing while check-in is Off', async () => {
    const { deps, alert } = setup({ active: async () => false });
    expect(await runDoubtTick(deps)).toBe(0);
    expect(deps.store).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it('posts nothing that somebody else is sending', async () => {
    const { deps, store, alert } = setup();
    store.claimNote.mockResolvedValue({ state: 'sending', id: '7' } as never);
    expect(await runDoubtTick(deps)).toBe(0);
    expect(alert).not.toHaveBeenCalled();
  });

  it('stops at the first one Discord does not take, and gives it back', async () => {
    const { deps, store, alert } = setup({}, 3);
    alert.mockResolvedValue(false);
    expect(await runDoubtTick(deps)).toBe(0);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(store.releaseNote).toHaveBeenCalledWith('7');
  });

  it('an event Meetup cannot read now waits; one that is gone is told all the same', async () => {
    const event = vi
      .fn()
      .mockRejectedValueOnce(new Error('Meetup down'))
      .mockRejectedValueOnce(new EventNotFoundError());
    const { deps, alert } = setup({ event }, 2);
    expect(await runDoubtTick(deps)).toBe(1);
    const [entry] = alert.mock.calls[0];
    expect(entry.fields?.[0].value).toContain(
      'An event that is no longer on Meetup',
    );
    expect(entry.fields?.[0].value).toContain('/events/901/');
  });

  describe('events that cannot be read', () => {
    /** As the store: what waits, oldest first, without the events named. */
    const from = (all: ReturnType<typeof waiting>) => {
      const app = setup();
      const gone = new Set<string>();
      app.store.waitingDoubts.mockImplementation((async (
        _since: Date,
        limit: number,
        without: readonly string[] = [],
      ) =>
        all
          .filter((d) => !gone.has(d.memberId) && !without.includes(d.eventId))
          .slice(0, limit)) as never);
      app.store.claimNote.mockImplementation((async (input: {
        memberId: string;
      }) => {
        gone.add(input.memberId);
        return { state: 'claimed', id: '7' };
      }) as never);
      return app;
    };
    const unreadable = (ids: (id: string) => boolean) =>
      vi.fn(async (id: string) => {
        if (ids(id)) {
          throw new Error('Meetup down');
        }
        return sampleEvent();
      });

    it('hold up no other note, however many are older, and are asked for once', async () => {
      const app = from([
        ...waiting(DOUBTS_PER_TICK + 5).map((d) => ({ ...d, eventId: '900' })),
        { eventId: '901', memberId: '5001', host: '4242', via: 'host' },
        { eventId: '901', memberId: '5002', host: '4242', via: 'host' },
      ]);
      const event = unreadable((id) => id === '900');
      expect(await runDoubtTick({ ...app.deps, event })).toBe(2);
      expect(event.mock.calls).toEqual([['900'], ['901']]);
    });

    it('also when each of the older ones is another event', async () => {
      const app = from(waiting(DOUBTS_PER_TICK * 2 + 1));
      const last = String(900 + DOUBTS_PER_TICK * 2);
      const event = unreadable((id) => id !== last);
      expect(await runDoubtTick({ ...app.deps, event })).toBe(1);
    });

    it('fail the tick when none could be read, so that the alert goes out', async () => {
      const app = from(waiting(3));
      const event = unreadable(() => true);
      await expect(runDoubtTick({ ...app.deps, event })).rejects.toThrow(
        'none of the events',
      );
      expect(app.alert).not.toHaveBeenCalled();
      // With nothing waiting there is nothing to fail.
      expect(await runDoubtTick({ ...from([]).deps, event })).toBe(0);
    });

    it('at most so many notes go in one tick', async () => {
      const app = from(waiting(DOUBTS_PER_TICK + 3));
      expect(await runDoubtTick(app.deps)).toBe(DOUBTS_PER_TICK);
    });
  });
});
