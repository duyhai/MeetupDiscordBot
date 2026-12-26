/* eslint-disable @typescript-eslint/no-explicit-any */
import { CommandInteraction } from 'discord.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as discordLogger from '../../../src/lib/helpers/discordLogger.js';
import {
  DuplicateMeetupAccountError,
  recordManualOnboard,
  recordMeetupLink,
} from '../../../src/lib/helpers/memberLink.js';
import { InMemoryMemberRepository } from '../../../src/lib/repositories/inMemoryMemberRepository.js';
import * as memberRepository from '../../../src/util/memberRepository.js';

vi.mock('../../../src/lib/helpers/discordLogger.js', () => ({
  logActivity: vi.fn().mockResolvedValue(undefined),
  logAlert: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/util/memberRepository.js', () => ({
  ApplicationMemberRepository: vi.fn(),
}));

// The real checkBanLive over fake deps: nothing reaches Postgres or Discord.
const banLive = vi.hoisted(() => ({
  enabled: vi.fn(),
  watchList: vi.fn(),
  report: vi.fn(),
}));
vi.mock('../../../src/lib/bans/watch/live.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/lib/bans/watch/live.js')
  >()),
  productionBanLiveDeps: vi.fn(() => banLive),
}));

const savedConnections = vi.hoisted(() => new Map<string, string>());
vi.mock('../../../src/util/cache.js', () => ({
  ApplicationCache: () =>
    Promise.resolve({
      remove: (key: string) => {
        savedConnections.delete(key);
        return Promise.resolve();
      },
    }),
}));

const info = {
  meetupId: 'meetup-1',
  meetupName: 'Test User',
  meetupMemberUrl: 'https://www.meetup.com/members/1/',
};

/** The member a link is recorded for, as the Verify steps pass it. */
function memberOf(userId = 'discord-1') {
  return {
    client: {},
    userId,
    username: 'testUser',
  } as unknown as Parameters<typeof recordMeetupLink>[0];
}

function makeInteraction(userId = 'discord-1') {
  return {
    client: {},
    user: { id: userId, username: 'testUser', toString: () => `<@${userId}>` },
  } as unknown as CommandInteraction;
}

describe('recordMeetupLink', () => {
  let repo: InMemoryMemberRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = new InMemoryMemberRepository();
    banLive.enabled.mockResolvedValue(true);
    banLive.watchList.mockResolvedValue([
      { banId: 7, meetupIds: ['1001'], discordIds: [], names: ['Test Person'] },
    ]);
    banLive.report.mockResolvedValue(undefined);
    savedConnections.clear();
    savedConnections.set('discord-1-meetup-tokens', 'owner');
    savedConnections.set('discord-2-meetup-tokens', 'wrong-account');
    vi.mocked(memberRepository.ApplicationMemberRepository).mockResolvedValue(
      repo,
    );
  });

  it('stores a new link and logs activity', async () => {
    await expect(
      recordMeetupLink(memberOf(), info, 'self_onboard'),
    ).resolves.toBe(true);

    const row = await repo.findByDiscordId('discord-1');
    expect(row).toMatchObject({
      meetupId: 'meetup-1',
      meetupName: 'Test User',
      onboardMethod: 'self_onboard',
    });
    expect(vi.mocked(discordLogger.logActivity)).toHaveBeenCalled();
    expect(vi.mocked(discordLogger.logAlert)).not.toHaveBeenCalled();
  });

  it('a banned Meetup id is reported once and the link is still saved', async () => {
    const banned = { ...info, meetupId: '1001', meetupName: 'Someone Else' };

    await expect(
      recordMeetupLink(memberOf('111111111111111111'), banned, 'self_onboard'),
    ).resolves.toBe(true);

    expect(banLive.report).toHaveBeenCalledTimes(1);
    expect(banLive.report).toHaveBeenCalledWith([
      {
        source: 'link',
        match: { banId: 7, reason: 'meetup-id' },
        subject: { meetupId: '1001', discordId: '111111111111111111' },
      },
    ]);
    expect((await repo.findByDiscordId('111111111111111111'))?.meetupId).toBe(
      '1001',
    );
    expect(vi.mocked(discordLogger.logActivity)).toHaveBeenCalled();
  });

  it('the very name of a ban record reports nothing and the link is saved', async () => {
    const alike = { ...info, meetupId: '3001', meetupName: 'Test Person' };

    await expect(
      recordMeetupLink(memberOf(), alike, 'self_onboard'),
    ).resolves.toBe(true);

    expect(banLive.watchList).toHaveBeenCalled();
    expect(banLive.report).not.toHaveBeenCalled();
  });

  it('with the ban-watch flag off no ban is read and the link is saved as before', async () => {
    banLive.enabled.mockResolvedValue(false);
    const banned = { ...info, meetupId: '1001' };

    await expect(
      recordMeetupLink(memberOf(), banned, 'self_onboard'),
    ).resolves.toBe(true);

    expect(banLive.watchList).not.toHaveBeenCalled();
    expect(banLive.report).not.toHaveBeenCalled();
    expect(vi.mocked(discordLogger.logAlert)).not.toHaveBeenCalled();
  });

  it('a ban check that fails does not stop the link', async () => {
    banLive.watchList.mockRejectedValue(new Error('db down'));
    const banned = { ...info, meetupId: '1001' };

    await expect(
      recordMeetupLink(memberOf(), banned, 'self_onboard'),
    ).resolves.toBe(true);

    expect(vi.mocked(discordLogger.logAlert)).not.toHaveBeenCalled();
  });

  it('reports only after the link is saved', async () => {
    const banned = { ...info, meetupId: '1001' };
    let savedWhenReported: boolean | undefined;
    banLive.report.mockImplementation(async () => {
      savedWhenReported =
        (await repo.findByDiscordId('discord-1'))?.meetupId === '1001';
    });

    await recordMeetupLink(memberOf(), banned, 'web_link');

    expect(savedWhenReported).toBe(true);
  });

  it('a link that fails to save is not reported as a link', async () => {
    const banned = { ...info, meetupId: '1001' };
    vi.spyOn(repo, 'upsert').mockRejectedValue(new Error('db down'));

    await expect(
      recordMeetupLink(memberOf(), banned, 'web_link'),
    ).resolves.toBe(false);

    expect(banLive.report).not.toHaveBeenCalled();
  });

  it('a caller that already checked (a verify) asks for no second check', async () => {
    const banned = { ...info, meetupId: '1001' };

    await expect(
      recordMeetupLink(memberOf(), banned, 'self_onboard', { banWatch: false }),
    ).resolves.toBe(true);

    expect(banLive.enabled).not.toHaveBeenCalled();
    expect(banLive.report).not.toHaveBeenCalled();
  });

  it('a blocked duplicate link is not also checked against the ban list', async () => {
    await recordMeetupLink(memberOf('discord-1'), info, 'self_onboard');
    banLive.report.mockClear();
    banLive.watchList.mockClear();

    await expect(
      recordMeetupLink(memberOf('discord-2'), info, 'sync_v2'),
    ).rejects.toThrow(DuplicateMeetupAccountError);

    expect(banLive.watchList).not.toHaveBeenCalled();
  });

  it('blocks when the Meetup account is linked to another Discord user', async () => {
    await recordMeetupLink(memberOf('discord-1'), info, 'self_onboard');

    await expect(
      recordMeetupLink(memberOf('discord-2'), info, 'sync_v2'),
    ).rejects.toThrow(DuplicateMeetupAccountError);

    expect(await repo.findByDiscordId('discord-2')).toBeUndefined();
    expect(vi.mocked(discordLogger.logAlert)).toHaveBeenCalledTimes(1);
  });

  it('forgets the blocked account, so the retry asks which account to connect', async () => {
    await recordMeetupLink(memberOf('discord-1'), info, 'self_onboard');

    await expect(
      recordMeetupLink(memberOf('discord-2'), info, 'sync_v2'),
    ).rejects.toThrow(DuplicateMeetupAccountError);

    // Kept, the saved connection would be reused silently on every retry and
    // the member could never get past the duplicate block on their own.
    expect(savedConnections.has('discord-2-meetup-tokens')).toBe(false);
    expect(savedConnections.has('discord-1-meetup-tokens')).toBe(true);
  });

  it('names the blocked account and says how to switch to the right one', async () => {
    await recordMeetupLink(memberOf('discord-1'), info, 'self_onboard');

    let message = '';
    try {
      await recordMeetupLink(memberOf('discord-2'), info, 'sync_v2');
    } catch (error: unknown) {
      message = (error as Error).message;
    }

    // Often a shared browser still logged in to someone else's meetup.com
    // account; reconnecting alone hands that same account back.
    expect(message).toContain('Test User');
    expect(message).toMatch(/already linked to another Discord account/);
    expect(message).toMatch(/log out of meetup\.com/i);
    expect(message).toMatch(/contact the mods/i);
  });

  it('blocks a concurrent duplicate link that slips past the pre-check', async () => {
    await recordMeetupLink(memberOf('discord-1'), info, 'self_onboard');
    // Simulate the check-then-write race: the pre-check misses the row that
    // the repository's unique constraint will still reject.
    vi.spyOn(repo, 'findByMeetupId').mockResolvedValue(undefined);

    await expect(
      recordMeetupLink(memberOf('discord-2'), info, 'sync_v2'),
    ).rejects.toThrow(DuplicateMeetupAccountError);

    expect(await repo.findByDiscordId('discord-2')).toBeUndefined();
    expect(vi.mocked(discordLogger.logAlert)).toHaveBeenCalledTimes(1);
    const [, entry] = vi.mocked(discordLogger.logAlert).mock.calls[0];
    expect(entry.title).toContain('Duplicate Meetup link blocked');
    expect(savedConnections.has('discord-2-meetup-tokens')).toBe(false);
  });

  it('alerts (but allows) when a user switches Meetup accounts', async () => {
    await recordMeetupLink(memberOf(), info, 'self_onboard');
    await recordMeetupLink(
      memberOf(),
      { ...info, meetupId: 'meetup-2' },
      'self_onboard',
    );

    expect((await repo.findByDiscordId('discord-1'))?.meetupId).toBe(
      'meetup-2',
    );
    expect(vi.mocked(discordLogger.logAlert)).toHaveBeenCalledTimes(1);
  });

  it('re-sync of the same account is activity only', async () => {
    await recordMeetupLink(memberOf(), info, 'self_onboard');
    await recordMeetupLink(memberOf(), info, 'self_onboard');

    expect(vi.mocked(discordLogger.logAlert)).not.toHaveBeenCalled();
    expect(vi.mocked(discordLogger.logActivity)).toHaveBeenCalledTimes(2);
  });

  it('a link from the website keeps web_link and posts no second activity line', async () => {
    await recordMeetupLink(memberOf(), info, 'web_link');
    expect((await repo.findByDiscordId('discord-1'))?.onboardMethod).toBe(
      'web_link',
    );
    expect(discordLogger.logActivity).not.toHaveBeenCalled();
  });

  it('swallows repository failures and alerts instead of throwing', async () => {
    vi.mocked(memberRepository.ApplicationMemberRepository).mockRejectedValue(
      new Error('db down'),
    );

    await expect(
      recordMeetupLink(memberOf(), info, 'self_onboard'),
    ).resolves.toBe(false);
    expect(vi.mocked(discordLogger.logAlert)).toHaveBeenCalledTimes(1);
  });
});

describe('recordManualOnboard', () => {
  let repo: InMemoryMemberRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = new InMemoryMemberRepository();
    vi.mocked(memberRepository.ApplicationMemberRepository).mockResolvedValue(
      repo,
    );
  });

  it('records a null-meetup row and alerts (deprecated flow)', async () => {
    await recordManualOnboard(makeInteraction('mod-1'), 'target-1');

    const row = await repo.findByDiscordId('target-1');
    expect(row).toMatchObject({
      meetupId: null,
      onboardMethod: 'manual',
      onboardedBy: 'mod-1',
    });
    expect(vi.mocked(discordLogger.logAlert)).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite an existing linked row', async () => {
    await recordMeetupLink(memberOf('target-1'), info, 'self_onboard');
    vi.clearAllMocks();
    vi.mocked(memberRepository.ApplicationMemberRepository).mockResolvedValue(
      repo,
    );

    await recordManualOnboard(makeInteraction('mod-1'), 'target-1');

    expect((await repo.findByDiscordId('target-1'))?.meetupId).toBe('meetup-1');
  });

  it('never throws on repository failure', async () => {
    vi.mocked(memberRepository.ApplicationMemberRepository).mockRejectedValue(
      new Error('db down'),
    );
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      recordManualOnboard(makeInteraction('mod-1') as any, 'target-1'),
    ).resolves.toBeUndefined();
    expect(vi.mocked(discordLogger.logAlert)).toHaveBeenCalledTimes(1);
  });
});
