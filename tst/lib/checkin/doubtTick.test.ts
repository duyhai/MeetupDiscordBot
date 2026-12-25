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
import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import { sampleEvent } from '../../web/host/checkinFakes.js';

const NOW = new Date('2026-12-13T05:00:00Z');
const waiting = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    eventId: String(900 + i),
    memberId: String(1001 + i),
    host: '4242',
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
});
