import { afterEach, describe, expect, it, vi } from 'vitest';

import { FEATURES, FlagStage } from '../../../src/lib/features/flags.js';
import { featureService } from '../../../src/lib/features/service.js';
import { StoredFlag } from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';

const KEY = 'hosting-path';
const member = { meetupMemberId: '4242', leadership: false };
const leader = { ...member, leadership: true };

const flag = (stage: FlagStage, percent = 0): StoredFlag => ({
  key: KEY,
  stage,
  percent,
  version: 1,
  changedBy: null,
  changedAt: null,
});

function setup(first: StoredFlag, tester = false) {
  let clock = 0;
  const get = vi.fn(async () => first);
  const isTester = vi.fn(async (_id: string) => tester);
  const service = featureService(async () => ({ get, isTester }), {
    now: () => clock,
    ttlMs: 30_000,
    deadlineMs: 20,
  });
  return {
    get,
    isTester,
    service,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('a feature that is not built', () => {
  const info = FEATURES[KEY] as { built: boolean };
  afterEach(() => {
    info.built = true;
  });

  it.each(['leadership', 'beta', 'percent', 'on'] as const)(
    'stored at %s: nobody sees it, tester or leader, and the store is not asked',
    async (stage) => {
      info.built = false;
      const { service, get, isTester } = setup(flag(stage, 100), true);
      await expect(service.enabled(KEY, member)).resolves.toBe(false);
      await expect(service.enabled(KEY, leader)).resolves.toBe(false);
      // `decide` too: it answers "no", it does not reject as for an outage.
      await expect(service.decide(KEY, member)).resolves.toBe(false);
      await expect(service.decide(KEY, leader)).resolves.toBe(false);
      expect(get).not.toHaveBeenCalled();
      expect(isTester).not.toHaveBeenCalled();
      // The control: the same stored flag, built.
      info.built = true;
      await expect(service.enabled(KEY, leader)).resolves.toBe(true);
    },
  );

  it('not built, with a store that is down: still "no", for decide as well', async () => {
    info.built = false;
    const service = featureService(async () => {
      throw new Error('postgres down');
    });
    await expect(service.decide(KEY, leader)).resolves.toBe(false);
    await expect(service.enabled(KEY, leader)).resolves.toBe(false);
    // The control: built, the same outage is an outage to decide.
    info.built = true;
    await expect(service.decide(KEY, leader)).rejects.toThrow();
    await expect(service.enabled(KEY, leader)).resolves.toBe(false);
  });

  it('event fees taken back to not built, with On stored: hidden from everyone', async () => {
    const fees = FEATURES['event-fees'] as { built: boolean };
    const service = featureService(async () => ({
      get: async () => ({ ...flag('on'), key: 'event-fees' as const }),
      isTester: async () => true,
    }));
    await expect(service.decide('event-fees', member)).resolves.toBe(true);
    fees.built = false;
    try {
      await expect(service.enabled('event-fees', leader)).resolves.toBe(false);
      await expect(service.decide('event-fees', leader)).resolves.toBe(false);
      await expect(service.decide('event-fees', member)).resolves.toBe(false);
    } finally {
      fees.built = true;
    }
  });
});

describe('feature service', () => {
  it('answers from the flag and the beta list', async () => {
    const { service, isTester } = setup(flag('beta'), true);
    await expect(service.enabled(KEY, member)).resolves.toBe(true);
    expect(isTester).toHaveBeenCalledWith('4242');
    const plain = setup(flag('beta'), false);
    await expect(plain.service.enabled(KEY, member)).resolves.toBe(false);
  });

  it('a store failure means hidden', async () => {
    const down = featureService(async () => {
      throw new Error('db down');
    });
    await expect(down.enabled(KEY, leader)).resolves.toBe(false);
    const { service, get } = setup(flag('on'));
    get.mockRejectedValueOnce(new Error('db down'));
    await expect(service.enabled(KEY, leader)).resolves.toBe(false);
  });

  it('decide gives the same answers, but rejects when it cannot tell', async () => {
    const { service } = setup(flag('beta'), true);
    await expect(service.decide(KEY, member)).resolves.toBe(true);
    const plain = setup(flag('beta'), false);
    await expect(plain.service.decide(KEY, member)).resolves.toBe(false);
    const down = featureService(async () => {
      throw new Error('db down');
    });
    await expect(down.decide(KEY, member)).rejects.toThrow();
    const slow = setup(flag('on'));
    slow.get.mockReturnValueOnce(new Promise(() => undefined));
    await expect(slow.service.decide(KEY, member)).rejects.toThrow();
    const list = setup(flag('beta'), true);
    list.isTester.mockRejectedValueOnce(new Error('db down'));
    await expect(list.service.decide(KEY, member)).rejects.toThrow();
  });

  it('a beta list failure means hidden', async () => {
    const { service, isTester } = setup(flag('beta'), true);
    isTester.mockRejectedValueOnce(new Error('db down'));
    await expect(service.enabled(KEY, member)).resolves.toBe(false);
  });

  it('a store slower than deadlineMs means hidden', async () => {
    const { service, get, isTester } = setup(flag('on'));
    get.mockReturnValueOnce(new Promise(() => undefined));
    await expect(service.enabled(KEY, member)).resolves.toBe(false);
    const slowList = setup(flag('beta'), true);
    slowList.isTester.mockReturnValueOnce(new Promise(() => undefined));
    await expect(slowList.service.enabled(KEY, member)).resolves.toBe(false);
    expect(isTester).not.toHaveBeenCalled();
  });

  it('the flag is read once within ttlMs', async () => {
    const { service, get, advance } = setup(flag('on'));
    await Promise.all([
      service.enabled(KEY, member),
      service.enabled(KEY, member),
    ]);
    advance(29_999);
    await service.enabled(KEY, member);
    expect(get).toHaveBeenCalledTimes(1);
    advance(1);
    await service.enabled(KEY, member);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('a failure is not cached', async () => {
    const { service, get } = setup(flag('on'));
    get.mockRejectedValueOnce(new Error('db down'));
    await expect(service.enabled(KEY, member)).resolves.toBe(false);
    await expect(service.enabled(KEY, member)).resolves.toBe(true);
  });

  it('isTester is asked only at beta and percent, and not for leadership', async () => {
    const asked = async (stage: FlagStage, who: typeof member) => {
      const { service, isTester } = setup(flag(stage));
      await service.enabled(KEY, who);
      return isTester.mock.calls.length;
    };
    await expect(asked('off', member)).resolves.toBe(0);
    await expect(asked('leadership', member)).resolves.toBe(0);
    await expect(asked('beta', member)).resolves.toBe(1);
    await expect(asked('percent', member)).resolves.toBe(1);
    await expect(asked('on', member)).resolves.toBe(0);
    await expect(asked('beta', leader)).resolves.toBe(0);
    await expect(asked('percent', leader)).resolves.toBe(0);
  });

  // Member 4242 is in bucket 66.
  it('a member inside the percentage keeps the feature when the beta list fails', async () => {
    const { service, isTester } = setup(flag('percent', 67));
    isTester.mockRejectedValue(new Error('db down'));
    await expect(service.enabled(KEY, member)).resolves.toBe(true);
    expect(isTester).not.toHaveBeenCalled();
  });

  it('forget makes the next call read again', async () => {
    const { service, get } = setup(flag('on'));
    await service.enabled(KEY, member);
    get.mockResolvedValue(flag('off'));
    service.forget();
    await expect(service.enabled(KEY, member)).resolves.toBe(false);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('a read already under way when forget runs is not kept', async () => {
    const { service, get } = setup(flag('off'));
    let answer: (f: StoredFlag) => void = () => undefined;
    get.mockReturnValueOnce(
      new Promise<StoredFlag>((resolve) => {
        answer = resolve;
      }),
    );
    const early = service.enabled(KEY, member);
    service.forget();
    answer(flag('on'));
    await early;
    await expect(service.enabled(KEY, member)).resolves.toBe(false);
  });
});
