import { describe, expect, it } from 'vitest';

import {
  FactSources,
  hostedCounts,
  volunteerFacts,
} from '../../../src/lib/hostingPath/cohostFacts.js';

const NOW = new Date('2026-12-01T18:00:00Z');
const down = async (): Promise<never> => {
  throw new Error('down');
};
const hangs = () => new Promise<never>(() => undefined);

const sources = (over: Partial<FactSources> = {}): FactSources => ({
  attended: async () => 5,
  quizPassed: async () => true,
  suspensions: async () => ({ listByMemberId: async () => [] }),
  bans: async () => ({ isBanned: async () => false }),
  now: () => NOW,
  deadlineMs: 30,
  ...over,
});
const GOOD = {
  isHost: false,
  attended: 5,
  quizPassed: true,
  suspended: false,
  banned: false,
};

describe('volunteerFacts', () => {
  it('reads each fact', async () => {
    expect(await volunteerFacts(sources(), '1', false)).toEqual(GOOD);
    const banned = await volunteerFacts(
      sources({
        bans: async () => ({
          isBanned: async ({ meetupIds }) => meetupIds.includes('1'),
        }),
      }),
      '1',
      true,
    );
    expect(banned).toMatchObject({ isHost: true, banned: true });
  });

  it.each([
    ['2026-11-20T18:00:00Z', true],
    ['2026-10-01T18:00:00Z', false],
  ])('a 30-day suspension from %s: suspended %s', async (from, suspended) => {
    const record = {
      id: 1,
      memberId: '1',
      memberName: null,
      suspendedAt: new Date(from),
      durationDays: 30,
      notes: null,
      createdAt: new Date(from),
    };
    const facts = await volunteerFacts(
      sources({
        suspensions: async () => ({ listByMemberId: async () => [record] }),
      }),
      '1',
      false,
    );
    expect(facts.suspended).toBe(suspended);
  });

  it.each([
    ['attended', { attended: down }],
    ['attended', { attended: hangs }],
    ['quizPassed', { quizPassed: down }],
    ['suspended', { suspensions: down }],
    ['suspended', { suspensions: async () => ({ listByMemberId: down }) }],
    ['banned', { bans: down }],
  ])(
    '%s is undefined when its source fails, the rest still read',
    async (fact, over) => {
      expect(await volunteerFacts(sources(over), '1', false)).toEqual({
        ...GOOD,
        [fact]: undefined,
      });
    },
  );
});

describe('hostedCounts', () => {
  it('counts what counts, 0 for none, and rejects before the first pull', async () => {
    const store = {
      isReady: async () => true,
      hostedTitles: async () => [
        { memberId: '1', title: 'Hike' },
        { memberId: '1', title: 'CANCELED: Hike' },
      ],
    };
    expect(await hostedCounts(store, ['1', '2'])).toEqual(
      new Map([
        ['1', 1],
        ['2', 0],
      ]),
    );
    await expect(
      hostedCounts({ ...store, isReady: async () => false }, ['1']),
    ).rejects.toThrow('not ready');
  });
});
