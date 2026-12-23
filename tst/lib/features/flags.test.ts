import { describe, expect, it } from 'vitest';

import {
  FEATURES,
  FlagStage,
  FlagState,
  Viewer,
  bucketOf,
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

  it('event fees is not built yet, so the Features page takes no stage but Off', () => {
    // Sign-in alone is not a feature anyone can use. The PR that adds the
    // pay page (and its fee and RSVP checks) sets this to true.
    expect(FEATURES['event-fees'].built).toBe(false);
    const key: string = 'event-fees' satisfies keyof typeof FEATURES;
    expect(key).not.toBe('testers');
  });

  it('a percentage left on another stage lets nobody in', () => {
    expect(sees(at('off', 100), leader)).toBe(false);
    expect(sees(at('beta', 100), member)).toBe(false);
  });

  // A changed hash would swap who is in at every percentage already set.
  it('the bucket of an id is fixed', () => {
    expect(bucketOf('hosting-path', '4242')).toBe(66);
  });

  it('no feature takes the beta list address (/features/testers)', () => {
    expect(Object.keys(FEATURES)).not.toContain('testers');
  });
});
