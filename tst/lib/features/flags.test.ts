import { afterEach, describe, expect, it } from 'vitest';

import {
  FEATURES,
  FLAG_STAGES,
  FlagStage,
  FlagState,
  Viewer,
  bucketOf,
  isBuilt,
  isInAudience,
} from '../../../src/lib/features/flags.js';

const member = {
  meetupMemberId: '4242',
  leadership: false,
  betaTester: false,
};
const leader = { ...member, leadership: true };
const tester = { ...member, betaTester: true };
const at = (stage: FlagStage, percent = 0): FlagState => ({ stage, percent });
const sees = (s: FlagState, v: Viewer) => isInAudience('hosting-path', s, v);

describe('feature flag audience', () => {
  it.each([
    ['off', false, false, false],
    ['leadership', true, false, false],
    ['beta', true, true, false],
    ['percent', true, true, false],
    ['on', true, true, true],
  ] as const)('%s', (stage, l, t, m) => {
    expect([
      sees(at(stage), leader),
      sees(at(stage), tester),
      sees(at(stage), member),
    ]).toEqual([l, t, m]);
  });

  it('100 percent includes everyone and raising it only adds people', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => String(i + 1));
    const inAt = (p: number) =>
      ids.filter((id) =>
        sees(at('percent', p), { ...member, meetupMemberId: id }),
      );
    expect(inAt(100)).toHaveLength(2000);
    expect(inAt(50)).toEqual(expect.arrayContaining(inAt(10)));
    expect(inAt(10).length).toBeGreaterThan(140);
    expect(inAt(10).length).toBeLessThan(260);
  });

  it('the percentage is a strict boundary: bucket 66 is out at 66, in at 67', () => {
    expect(bucketOf('hosting-path', '4242')).toBe(66);
    expect(sees(at('percent', 66), member)).toBe(false);
    expect(sees(at('percent', 67), member)).toBe(true);
    const nobody = Array.from({ length: 2000 }, (_, i) => String(i + 1)).filter(
      (id) => sees(at('percent', 0), { ...member, meetupMemberId: id }),
    );
    expect(nobody).toEqual([]);
  });

  it('the hosting path is built, so its stage can be changed', () => {
    expect(FEATURES['hosting-path'].built).toBe(true);
  });

  it('event fees is built, so its stage can be changed', () => {
    // The pay page exists, with its fee and live RSVP checks.
    expect(FEATURES['event-fees'].built).toBe(true);
    const key: string = 'event-fees' satisfies keyof typeof FEATURES;
    expect(key).not.toBe('testers');
  });

  describe('a feature that is not built is dark by itself', () => {
    const info = FEATURES['hosting-path'] as { built: boolean };
    afterEach(() => {
      info.built = true;
    });

    it('nobody is in its audience at any stored stage', () => {
      info.built = false;
      for (const stage of FLAG_STAGES) {
        for (const leadership of [true, false]) {
          for (const betaTester of [true, false]) {
            expect(
              isInAudience(
                'hosting-path',
                { stage, percent: 100 },
                { meetupMemberId: '4242', leadership, betaTester },
              ),
            ).toBe(false);
          }
        }
      }
      expect(isBuilt('hosting-path')).toBe(false);
      // The control: built again, the same stored stage lets people in.
      info.built = true;
      expect(
        isInAudience(
          'hosting-path',
          { stage: 'on', percent: 0 },
          { meetupMemberId: '4242', leadership: false, betaTester: false },
        ),
      ).toBe(true);
    });

    it('event fees, taken back to not built with On stored: nobody sees it', () => {
      const fees = FEATURES['event-fees'] as { built: boolean };
      expect(isBuilt('event-fees')).toBe(true);
      fees.built = false;
      try {
        expect(
          isInAudience(
            'event-fees',
            { stage: 'on', percent: 100 },
            { meetupMemberId: '4242', leadership: true, betaTester: true },
          ),
        ).toBe(false);
      } finally {
        fees.built = true;
      }
    });

    it('every feature is built today', () => {
      const unbuilt = (
        Object.keys(FEATURES) as (keyof typeof FEATURES)[]
      ).filter((key) => !isBuilt(key));
      expect(unbuilt).toEqual([]);
    });
  });

  it('a percentage left on another stage lets nobody in', () => {
    expect(sees(at('off', 100), leader)).toBe(false);
    expect(sees(at('beta', 100), member)).toBe(false);
  });

  // A changed hash would swap who is in at every percentage already set.
  it('the bucket of an id is fixed', () => {
    expect(bucketOf('hosting-path', '4242')).toBe(66);
  });

  it('the ban watch flag keeps its key', () => {
    expect(FEATURES['ban-watch'].name).toBe('Ban watch');
  });

  it('the reused-picture flag keeps its key', () => {
    expect(FEATURES['reused-picture'].built).toBe(true);
  });

  it('photo checks says that it does not wait for check-in', () => {
    expect(FEATURES['photo-checks'].name).toBe('Photo checks');
    expect(FEATURES['photo-checks'].description).toContain(
      'Works while host check-in is Off.',
    );
  });

  it('no feature takes the beta list address (/features/testers)', () => {
    expect(Object.keys(FEATURES)).not.toContain('testers');
  });
});

it('the no-show switch says that attendance numbers change too', () => {
  expect(FEATURES['no-shows-both-sources'].description).toBe(
    'The staff no-show numbers count marks from Meetup and from host check-in, and hosts can forgive a no-show at their own event. ' +
      'Attendance numbers leave those no-shows out too. ' +
      'Only the last stage counts, for everyone at once, and only while host check-in is not Off.',
  );
});
