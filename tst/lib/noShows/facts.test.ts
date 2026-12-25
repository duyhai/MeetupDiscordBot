import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FEATURES } from '../../../src/lib/features/flags.js';
import {
  NoShowFactsDeps,
  changedNoShowReports,
  decideNoShow,
  forgiveNoShow,
  hostForgivenessOutlived,
  liveNoShowSide,
  noShowMarksOn,
  openNoShowSiteFacts,
  waitingNoShowMarks,
} from '../../../src/lib/noShows/facts.js';

const SWITCH = FEATURES['no-shows-both-sources'] as { built: boolean };
const NOW = new Date('2026-10-20T16:00:00Z');
const SINCE = new Date('2026-09-01T00:00:00Z');

/** `merged`: whether last month's stored report used our marks; undefined: there is none. */
function deps(
  stages: Record<string, string>,
  firstOnAt: Date | null = SINCE,
  merged: boolean | undefined = undefined,
) {
  const snapshots = { usedOurMarks: vi.fn(async () => merged) };
  const sources = {
    forEvents: vi.fn(async () => ({
      marks: [],
      decisions: [],
      forgiveness: [],
      seen: { marks: '', allDecisions: 0, allForgiveness: 0 },
    })),
    forMembers: vi.fn(async () => ({
      marks: [],
      decisions: [],
      forgiveness: [],
    })),
    monthsDecidedSince: vi.fn(async () => [{ year: 2026, month: 9 }]),
    marksChangedSince: vi.fn(async () => true),
    lateCorrections: vi.fn(async () => ({
      months: [] as { year: number; month: number }[],
      previous: false,
    })),
    liveSide: vi.fn(async (_ids: readonly string[]) => ({
      marks: [
        { eventId: '9005', memberId: '1001', answer: 'here' },
        { eventId: '9005', memberId: '1002', answer: 'here' },
      ],
      decisions: [] as unknown[],
      forgiveness: [] as unknown[],
    })),
    decide: vi.fn(async () => 'saved'),
    forgive: vi.fn(async () => 'saved'),
    storedDifferences: vi.fn(
      async () => [] as { period: unknown; differences: unknown }[],
    ),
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
    snapshots: vi.fn(async () => snapshots),
  };
  return {
    made: made as unknown as NoShowFactsDeps,
    spies: made,
    sources,
    snapshots,
  };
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
    expect(d.spies.snapshots).not.toHaveBeenCalled();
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
      expect(await changedNoShowReports(NOW, d.made)).toEqual({
        decided: [],
        previousMarks: false,
        previousSources: false,
      });
      expect(await noShowMarksOn(d.made)).toBe(false);
      expect(await liveNoShowSide(['9005'], d.made)).toBeUndefined();
      expect(await decideNoShow({} as never, d.made)).toBeUndefined();
      expect(await forgiveNoShow({} as never, d.made)).toBeUndefined();
      expect(await hostForgivenessOutlived({} as never, d.made)).toBe(false);
      expect(await waitingNoShowMarks(NOW, undefined, d.made)).toBeUndefined();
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
      previousSources: false,
    });
    expect(d.sources.marksChangedSince).toHaveBeenCalledWith({
      year: 2026,
      month: 9,
    });
  });

  const BOTH_ON = { 'no-shows-both-sources': 'on', 'check-in': 'on' };
  it.each<[string, Record<string, string>, boolean | undefined, boolean]>([
    [
      'switch off, built from both',
      { ...BOTH_ON, 'no-shows-both-sources': 'off' },
      true,
      true,
    ],
    [
      'check-in off, built from both',
      { ...BOTH_ON, 'check-in': 'off' },
      true,
      true,
    ],
    ['switch off, built from Meetup', { 'check-in': 'on' }, false, false],
    ['on, built from Meetup', BOTH_ON, false, true],
    ['on, built from both', BOTH_ON, true, false],
    ['on, not built yet', BOTH_ON, undefined, false],
    ['off, not built yet', {}, undefined, false],
  ])(
    'last month built the other way is due: %s',
    async (_why, stages, merged, due) => {
      const d = deps(stages, SINCE, merged);
      const changed = await changedNoShowReports(NOW, d.made);
      expect(changed?.previousSources).toBe(due);
      expect(d.snapshots.usedOurMarks).toHaveBeenCalledWith({
        year: 2026,
        month: 9,
      });
    },
  );

  it('a month that ended before the switch was first on stays as it is', async () => {
    const end = new Date('2026-10-01T07:00:00Z');
    const at = async (since: Date) =>
      (await changedNoShowReports(NOW, deps(BOTH_ON, since, false).made))
        ?.previousSources;
    expect(await at(end)).toBe(false);
    expect(await at(new Date(end.getTime() - 1))).toBe(true);
  });

  it('a mark leadership corrected late: its own month is due like a decided one, once, and last month', async () => {
    const d = deps(BOTH_ON);
    d.sources.marksChangedSince.mockResolvedValue(false);
    d.sources.lateCorrections.mockResolvedValue({
      months: [
        { year: 2026, month: 9 },
        { year: 2026, month: 8 },
      ],
      previous: true,
    });
    expect(await changedNoShowReports(NOW, d.made)).toEqual({
      decided: [
        { year: 2026, month: 9 },
        { year: 2026, month: 8 },
      ],
      previousMarks: true,
      previousSources: false,
    });
    expect(d.sources.lateCorrections).toHaveBeenCalledWith({
      first: { year: 2026, month: 9 },
      previous: { year: 2026, month: 9 },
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

  it('on: answers go to the store, and our side comes with the time of the switch', async () => {
    const d = deps(BOTH_ON);
    expect(await noShowMarksOn(d.made)).toBe(true);
    expect(await liveNoShowSide(['9005'], d.made)).toMatchObject({
      since: SINCE,
      forgiveness: [],
    });
    expect(await decideNoShow({} as never, d.made)).toBe('saved');
    expect(await forgiveNoShow({} as never, d.made)).toBe('saved');
  });

  it('counts what waits in the last two months, each once, as it is now', async () => {
    const d = deps(BOTH_ON);
    const difference = (memberId: string, over = {}) => ({
      event: { id: '9005', dateTime: '2026-09-13T19:00:00-07:00' },
      member: { id: memberId },
      meetupSays: 'no-show',
      siteSays: 'here',
      ...over,
    });
    const SEPT = { year: 2026, month: 9 };
    const OCT = { year: 2026, month: 10 };
    const waiting = () => waitingNoShowMarks(NOW, { timeoutMs: 5 }, d.made);
    expect(await waiting()).toEqual({ count: 0 });
    expect(d.sources.liveSide).not.toHaveBeenCalled();
    expect(d.sources.storedDifferences).toHaveBeenCalledWith([SEPT, OCT], {
      timeoutMs: 5,
    });

    d.sources.storedDifferences.mockResolvedValue([
      { period: SEPT, differences: [difference('1001'), difference('1002')] },
      // The same one again, on a later report about the same person.
      { period: OCT, differences: [difference('1001'), null] },
    ]);
    expect(await waiting()).toEqual({ count: 2, oldest: SEPT });

    // One was forgiven since the report.
    const live = await d.sources.liveSide(['9005']);
    d.sources.liveSide.mockResolvedValue({
      ...live,
      forgiveness: [
        {
          eventId: '9005',
          memberId: '1002',
          forgiven: true,
          role: 'host',
          by: '4242',
          at: NOW,
          version: 1,
        },
      ],
    });
    expect(await waiting()).toEqual({ count: 1, oldest: SEPT });
  });
});
