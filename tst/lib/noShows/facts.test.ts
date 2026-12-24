import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FEATURES } from '../../../src/lib/features/flags.js';
import {
  NoShowFactsDeps,
  changedNoShowReports,
  openNoShowSiteFacts,
} from '../../../src/lib/noShows/facts.js';

const SWITCH = FEATURES['no-shows-both-sources'] as { built: boolean };
const NOW = new Date('2026-10-20T16:00:00Z');
const SINCE = new Date('2026-09-01T00:00:00Z');

function deps(stages: Record<string, string>, firstOnAt: Date | null = SINCE) {
  const sources = {
    forEvents: vi.fn(async () => ({
      marks: [],
      decisions: [],
      seen: { marks: '', decisions: 0, allDecisions: 0 },
    })),
    forMembers: vi.fn(async () => ({ marks: [], decisions: [] })),
    monthsDecidedSince: vi.fn(async () => [{ year: 2026, month: 9 }]),
    marksChangedSince: vi.fn(async () => true),
  };
  const made = {
    flags: vi.fn(async () => ({
      get: async (key: string) => ({
        stage: stages[key] ?? 'off',
        percent: 100,
      }),
      firstOnAt: async () => firstOnAt,
    })),
    sources: vi.fn(async () => sources),
    names: vi.fn(),
  };
  return { made: made as unknown as NoShowFactsDeps, spies: made, sources };
}

beforeEach(() => {
  SWITCH.built = true;
});
afterEach(() => {
  SWITCH.built = false;
});

describe('our side of the no-shows', () => {
  it('until the feature is built, not even the switch is read', async () => {
    SWITCH.built = false;
    const d = deps({ 'no-shows-both-sources': 'on', 'check-in': 'on' });
    expect(await openNoShowSiteFacts(d.made)).toBeUndefined();
    expect(await changedNoShowReports(NOW, d.made)).toBeUndefined();
    expect(d.spies.flags).not.toHaveBeenCalled();
    expect(d.spies.sources).not.toHaveBeenCalled();
  });

  it.each([
    ['off', 'on'],
    ['leadership', 'on'],
    ['beta', 'on'],
    ['percent', 'on'],
    ['on', 'off'],
  ])(
    'switch at %s, check-in at %s: nothing, and no table is read',
    async (both, checkin) => {
      const d = deps({ 'no-shows-both-sources': both, 'check-in': checkin });
      expect(await openNoShowSiteFacts(d.made)).toBeUndefined();
      expect(await changedNoShowReports(NOW, d.made)).toBeUndefined();
      expect(d.spies.sources).not.toHaveBeenCalled();
    },
  );

  it('on, with check-in at any stage but Off', async () => {
    const d = deps({ 'no-shows-both-sources': 'on', 'check-in': 'leadership' });
    const facts = await openNoShowSiteFacts(d.made);
    expect(facts?.since).toBe(SINCE);
    // Late drop-outs are understood by the merge, but nothing feeds them yet.
    expect((await facts?.forEvents(['1']))?.lateDrops).toEqual([]);
    expect((await facts?.forMembers(['1']))?.lateDrops).toEqual([]);
    expect(await changedNoShowReports(NOW, d.made)).toEqual({
      decided: [{ year: 2026, month: 9 }],
      previousMarks: true,
    });
    expect(d.sources.marksChangedSince).toHaveBeenCalledWith({
      year: 2026,
      month: 9,
    });
  });

  it('a switch that cannot be read is an error, never "off"', async () => {
    const d = deps({});
    d.spies.flags.mockRejectedValue(new Error('no database'));
    await expect(openNoShowSiteFacts(d.made)).rejects.toThrow('no database');
  });

  it('on without a time it was turned on is an error', async () => {
    const d = deps({ 'no-shows-both-sources': 'on', 'check-in': 'on' }, null);
    await expect(openNoShowSiteFacts(d.made)).rejects.toThrow('turned on');
  });
});
