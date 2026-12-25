import { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Configuration from '../../../../src/configuration.js';
import {
  defaultNewMembersDeps,
  finishNewMembersSafely,
  recordNewMembersSafely,
} from '../../../../src/lib/bans/watch/newMembers.js';
import { FLAG_STAGES } from '../../../../src/lib/features/flags.js';

// The production wiring of the new members list, run for real over fakes of
// what it reaches: the flag store, its two repositories, the alerts channel
// and the log. A flag forced on, or the wrong group, fails here.

const fakes = vi.hoisted(() => ({
  logged: [] as string[],
  stage: 'off',
  flagGet: vi.fn(),
  storeInstance: vi.fn(),
  purgeLeftover: vi.fn(),
  store: {
    recordRun: vi.fn(),
    purgeBefore: vi.fn(),
    claimPost: vi.fn(),
    releasePost: vi.fn(),
  },
  knownMeetupIds: vi.fn(),
  logAlert: vi.fn(),
}));

vi.mock('tslog', () => {
  const render = (arg: unknown): string => {
    if (arg instanceof Error) return `${arg.message} ${arg.stack ?? ''}`;
    return JSON.stringify(arg);
  };
  const log = (...args: unknown[]) =>
    fakes.logged.push(args.map(render).join(' '));
  class Logger {
    debug = log;

    info = log;

    warn = log;

    error = log;
  }
  return { Logger };
});
vi.mock(
  '../../../../src/lib/repositories/postgresFeatureFlagRepository.js',
  () => ({
    PostgresFeatureFlagRepository: {
      instance: async () => ({ get: fakes.flagGet }),
    },
  }),
);
vi.mock(
  '../../../../src/lib/repositories/postgresNewMemberRepository.js',
  () => ({
    PostgresNewMemberRepository: { instance: fakes.storeInstance },
    purgeLeftoverNewMembers: fakes.purgeLeftover,
  }),
);
vi.mock('../../../../src/util/identityRepository.js', () => ({
  ApplicationIdentityRepository: async () => ({
    knownMeetupIds: fakes.knownMeetupIds,
  }),
}));
vi.mock('../../../../src/lib/helpers/discordLogger.js', () => ({
  logAlert: fakes.logAlert,
}));

const client = {} as Client;
const roster = [
  {
    id: '7001',
    name: 'Sample Ann',
    username: null,
    memberPhoto: null,
    status: 'ACTIVE',
  },
  {
    id: '7002',
    name: 'Sample Ben',
    username: null,
    memberPhoto: null,
    status: 'ACTIVE',
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DATABASE_URL', 'postgres://new-members-wiring.invalid/none');
  fakes.logged.length = 0;
  fakes.stage = 'off';
  fakes.flagGet.mockImplementation(async () => ({ stage: fakes.stage }));
  fakes.storeInstance.mockResolvedValue(fakes.store);
  fakes.store.recordRun.mockResolvedValue({ stored: 1, skipped: 0 });
  fakes.store.purgeBefore.mockResolvedValue(0);
  fakes.store.claimPost.mockResolvedValue(1);
  fakes.store.releasePost.mockResolvedValue(undefined);
  fakes.purgeLeftover.mockResolvedValue(undefined);
  fakes.knownMeetupIds.mockResolvedValue(new Set(['7001']));
  fakes.logAlert.mockResolvedValue(true);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Both steps of a daily run, as digest.ts calls them. */
async function runDay() {
  const held = await recordNewMembersSafely(
    defaultNewMembersDeps(client),
    roster,
  );
  await finishNewMembersSafely(defaultNewMembersDeps(client));
  return held;
}

describe('defaultNewMembersDeps', () => {
  it('with the stored flag Off is off: nothing is read, stored or posted', async () => {
    expect(await defaultNewMembersDeps(client).enabled()).toBe(false);
    expect(fakes.flagGet).toHaveBeenCalledWith('ban-watch');
    expect(await runDay()).toEqual({ holdFirstSightings: false });
    expect(fakes.knownMeetupIds).not.toHaveBeenCalled();
    expect(fakes.storeInstance).not.toHaveBeenCalled();
    expect(fakes.logAlert).not.toHaveBeenCalled();
  });

  it('is on at every other stage', async () => {
    const on = [];
    for (const stage of FLAG_STAGES) {
      fakes.stage = stage;
      // eslint-disable-next-line no-await-in-loop
      if (await defaultNewMembersDeps(client).enabled()) on.push(stage);
    }
    expect(on).toEqual(FLAG_STAGES.filter((stage) => stage !== 'off'));
  });

  it('with no database configured touches no database', async () => {
    vi.stubEnv('DATABASE_URL', '');
    await runDay();
    expect(fakes.flagGet).not.toHaveBeenCalled();
    expect(fakes.purgeLeftover).not.toHaveBeenCalled();
    expect(fakes.storeInstance).not.toHaveBeenCalled();
  });

  it('asks who was seen before in our own Meetup group, and posts to the alerts channel', async () => {
    fakes.stage = 'leadership';
    await runDay();
    expect(fakes.knownMeetupIds).toHaveBeenCalledWith(
      Configuration.meetup.groupId,
      ['7001', '7002'],
    );
    expect(fakes.store.recordRun.mock.calls[0][1]).toEqual([
      { memberId: '7002', name: 'Sample Ben' },
    ]);
    expect(fakes.logAlert).toHaveBeenCalledTimes(1);
    expect(fakes.logAlert.mock.calls[0][0]).toBe(client);
  });

  it('never logs a name or an id, on a good day or a failed one', async () => {
    fakes.stage = 'leadership';
    await runDay();
    fakes.store.recordRun.mockResolvedValue({ stored: 0, skipped: 201 });
    fakes.logAlert.mockResolvedValue(false);
    await runDay();
    // As a database error quotes the row it refused.
    const quoted = new Error('Key (member_id)=(7002) Sample Ben');
    fakes.store.recordRun.mockRejectedValue(quoted);
    fakes.store.purgeBefore.mockRejectedValue(quoted);
    fakes.store.claimPost.mockRejectedValue(quoted);
    await runDay();
    expect(fakes.logged.length).toBeGreaterThan(5);
    expect(fakes.logged.join('\n')).not.toMatch(/Sample|700[12]/);
  });
});
