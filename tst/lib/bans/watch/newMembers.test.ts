import { Client } from 'discord.js';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import {
  NEW_MEMBER_RUN_MAX,
  NEW_MEMBER_STEP_MS,
  NEW_MEMBERS_URL,
  NewMembersDeps,
  defaultNewMembersDeps,
  finishNewMembersSafely,
  newMembersEntry,
  recordNewMembersSafely,
  utcDay,
} from '../../../../src/lib/bans/watch/newMembers.js';
import { MEMBERSHIP_STATUSES } from '../../../../src/lib/client/meetup/types.js';
import { logAlert } from '../../../../src/lib/helpers/discordLogger.js';

vi.mock('../../../../src/lib/helpers/discordLogger.js', () => ({
  logAlert: vi.fn().mockResolvedValue(true),
}));

const NOW = new Date('2026-10-05T18:00:30Z');
const person = (id: string, name: string | null = `Sample ${id}`) => ({
  id,
  name,
  username: null,
  memberPhoto: null,
  status: 'ACTIVE',
});

function made(overrides: Partial<NewMembersDeps> = {}) {
  const store = {
    recordRun: vi.fn(async (_day: string, m: readonly unknown[]) => ({
      stored: m.length,
      skipped: 0,
    })),
    purgeBefore: vi.fn(async (_day: string) => 0),
    claimPost: vi.fn(async (_day: string): Promise<number | undefined> => 3),
    releasePost: vi.fn(async (_day: string) => undefined),
  };
  const deps = {
    enabled: vi.fn(async () => true),
    seenBefore: vi.fn(async () => new Set(['1', '2'])),
    store: vi.fn(async () => store),
    purgeLeftover: vi.fn(async (_day: string) => undefined),
    post: vi.fn(async () => true),
    now: () => NOW,
    ...overrides,
  };
  return { deps, store };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('recordNewMembersSafely', () => {
  it('keeps the people the bot had never seen, with the day and the limit', async () => {
    const { deps, store } = made();
    await recordNewMembersSafely(deps, [
      person('1'),
      person('3'),
      person('4', null),
    ]);
    expect(deps.seenBefore).toHaveBeenCalledWith(['1', '3', '4']);
    expect(store.recordRun).toHaveBeenCalledWith(
      '2026-10-05',
      [
        { memberId: '3', name: 'Sample 3' },
        { memberId: '4', name: '' },
      ],
      NEW_MEMBER_RUN_MAX,
    );
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('lists only who is in the group, and has the sweep keep the others new', async () => {
    const { deps, store } = made();
    const statuses = [...MEMBERSHIP_STATUSES, null, 'SOMETHING_NEW'];
    const roster = statuses.map((status, i) => ({
      ...person(String(10 + i)),
      status,
    }));
    const inGroup = roster.filter((m) =>
      ['ACTIVE', 'LEADER'].includes(m.status ?? ''),
    );
    const others = roster.filter((m) => !inGroup.includes(m));
    expect(await recordNewMembersSafely(deps, roster)).toEqual({
      holdFirstSightings: false,
      holdFirstSightingsOf: new Set(others.map((m) => m.id)),
    });
    expect(store.recordRun).toHaveBeenCalledWith(
      '2026-10-05',
      inGroup.map((m) => ({ memberId: m.id, name: m.name })),
      NEW_MEMBER_RUN_MAX,
    );
  });

  it.each(['REMOVED', null])(
    'a roster on which everyone is %s records no check',
    async (status) => {
      const { deps } = made();
      const advice = await recordNewMembersSafely(deps, [
        { ...person('3'), status },
      ]);
      expect(deps.store).not.toHaveBeenCalled();
      expect(advice.holdFirstSightingsOf).toEqual(new Set(['3']));
    },
  );

  it('records a check that found nobody', async () => {
    const { deps, store } = made();
    await recordNewMembersSafely(deps, [person('1')]);
    expect(store.recordRun).toHaveBeenCalledWith('2026-10-05', [], 200);
  });

  it('an empty roster is a failed read: no check is recorded', async () => {
    const { deps } = made();
    await recordNewMembersSafely(deps, []);
    expect(deps.seenBefore).not.toHaveBeenCalled();
    expect(deps.store).not.toHaveBeenCalled();
  });

  it('with ban-watch Off reads and keeps nothing', async () => {
    const { deps } = made({ enabled: vi.fn(async () => false) });
    await recordNewMembersSafely(deps, [person('3')]);
    expect(deps.seenBefore).not.toHaveBeenCalled();
    expect(deps.store).not.toHaveBeenCalled();
  });

  it('lets the sweep store baselines once the people are kept, or with ban-watch Off', async () => {
    const roster = [person('3')];
    expect(await recordNewMembersSafely(made().deps, roster)).toEqual({
      holdFirstSightings: false,
    });
    const off = made({ enabled: vi.fn(async () => false) });
    expect(await recordNewMembersSafely(off.deps, roster)).toEqual({
      holdFirstSightings: false,
    });
  });

  it.each(['enabled', 'seenBefore', 'store'] as const)(
    'holds first sightings back when %s fails, so a later run still sees them as new',
    async (which) => {
      const { deps } = made({
        [which]: async () => {
          throw new Error('db down');
        },
      });
      expect(await recordNewMembersSafely(deps, [person('3')])).toEqual({
        holdFirstSightings: true,
      });
    },
  );

  it('holds first sightings back when the people could not be stored', async () => {
    const { deps, store } = made();
    store.recordRun.mockRejectedValue(new Error('db down'));
    expect(await recordNewMembersSafely(deps, [person('3')])).toEqual({
      holdFirstSightings: true,
    });
  });

  it('records no check when who was seen before cannot be read', async () => {
    const { deps } = made({
      seenBefore: async () => {
        throw new Error('db down');
      },
    });
    await recordNewMembersSafely(deps, [person('3')]);
    expect(deps.store).not.toHaveBeenCalled();
  });

  it('a slow read lets the sweep go on after the deadline, and stores nothing late', async () => {
    let answer: (seen: Set<string>) => void = () => undefined;
    const { deps, store } = made({
      seenBefore: () =>
        new Promise<Set<string>>((resolve) => {
          answer = resolve;
        }),
    });
    const run = recordNewMembersSafely(deps, [person('3')]);
    await vi.advanceTimersByTimeAsync(NEW_MEMBER_STEP_MS);
    expect(await run).toEqual({ holdFirstSightings: true });
    answer(new Set());
    await vi.advanceTimersByTimeAsync(1);
    expect(store.recordRun).not.toHaveBeenCalled();
  });
});

describe('finishNewMembersSafely', () => {
  it('deletes what is over 30 days old, then posts the number and the link once', async () => {
    const { deps, store } = made();
    await finishNewMembersSafely(deps);
    expect(store.purgeBefore).toHaveBeenCalledWith('2026-09-05');
    expect(store.claimPost).toHaveBeenCalledWith('2026-10-05');
    expect(deps.post).toHaveBeenCalledTimes(1);
    expect(deps.post).toHaveBeenCalledWith({
      title: 'New Meetup members today',
      description:
        `3 new members. Compare with the ban list: ${NEW_MEMBERS_URL}\n` +
        'That page is for the 1.5 Leadership Team only.',
    });
    expect(store.releasePost).not.toHaveBeenCalled();
  });

  it('posts nothing when there is nobody, or the day is already posted', async () => {
    const { deps, store } = made();
    store.claimPost.mockResolvedValue(undefined);
    await finishNewMembersSafely(deps);
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('gives the day back when the post did not land', async () => {
    const { deps, store } = made({ post: vi.fn(async () => false) });
    await finishNewMembersSafely(deps);
    expect(store.releasePost).toHaveBeenCalledWith('2026-10-05');
  });

  it('still posts when the clean-up fails', async () => {
    const { deps, store } = made();
    store.purgeBefore.mockRejectedValue(new Error('db down'));
    await finishNewMembersSafely(deps);
    expect(deps.post).toHaveBeenCalledTimes(1);
  });

  it('with ban-watch Off still deletes what an earlier time left behind', async () => {
    const { deps } = made({ enabled: vi.fn(async () => false) });
    await finishNewMembersSafely(deps);
    expect(deps.purgeLeftover).toHaveBeenCalledWith('2026-09-05');
    const on = made();
    await finishNewMembersSafely(on.deps);
    expect(on.deps.purgeLeftover).not.toHaveBeenCalled();
  });

  it('with ban-watch Off opens nothing and posts nothing', async () => {
    const { deps } = made({ enabled: vi.fn(async () => false) });
    await finishNewMembersSafely(deps);
    expect(deps.store).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('never rejects, and never waits past its deadline', async () => {
    const { deps } = made({ store: () => new Promise(() => undefined) });
    const run = finishNewMembersSafely(deps);
    await vi.advanceTimersByTimeAsync(NEW_MEMBER_STEP_MS);
    await expect(run).resolves.toBeUndefined();
  });
});

it('the post holds a number, the page link and who that page is for, and nothing else', async () => {
  const lines = newMembersEntry(1).description.split('\n');
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe('That page is for the 1.5 Leadership Team only.');
  expect(lines[0]).toMatch(
    /^1 new member\. Compare with the ban list: https:\/\/[^ ]+\/dashboard\/members\/new$/,
  );
  const client = {} as Client;
  await defaultNewMembersDeps(client).post(newMembersEntry(2));
  expect(logAlert).toHaveBeenCalledWith(client, newMembersEntry(2));
});

it('utcDay counts whole UTC days back', () => {
  expect(utcDay(new Date('2026-03-01T00:00:00Z'), 1)).toBe('2026-02-28');
});
