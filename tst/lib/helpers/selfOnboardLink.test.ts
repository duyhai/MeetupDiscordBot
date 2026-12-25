import { ButtonInteraction, Collection, Guild } from 'discord.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SERVER_ROLES } from '../../../src/constants.js';
import { GqlMeetupClient } from '../../../src/lib/client/meetup/gqlClient.js';
import {
  DuplicateMeetupAccountError,
  recordMeetupLink,
} from '../../../src/lib/helpers/memberLink.js';
import { selfOnboardUser } from '../../../src/lib/helpers/onboardUser.js';
import { verifyContextOf } from '../../../src/lib/helpers/verifyContext.js';

vi.mock('../../../src/lib/helpers/memberLink.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/lib/helpers/memberLink.js')
  >()),
  recordMeetupLink: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../../src/lib/helpers/identity/monitor.js', () => ({
  updateBaselineSilently: vi.fn().mockResolvedValue(undefined),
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

const USER_ID = 'discord-7';

function fakeInteraction() {
  const guildMember = {
    id: USER_ID,
    nickname: null,
    permissions: { has: vi.fn().mockReturnValue(false) },
    setNickname: vi.fn().mockResolvedValue(undefined),
    roles: {
      // The member still holds a role named Reverify: the bot leaves it be.
      cache: new Map([['reverify-role', {}]]),
      add: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    },
  };
  const rolesFetch = vi.fn((id?: string) =>
    Promise.resolve(
      id === undefined
        ? new Collection([
            ['reverify-role', { id: 'reverify-role', name: 'Reverify' }],
          ])
        : { id },
    ),
  );
  const guild = {
    members: { fetch: vi.fn().mockResolvedValue(guildMember) },
    roles: { fetch: rolesFetch },
  } as unknown as Guild;
  const interaction = {
    guild,
    client: {
      users: {
        fetch: vi.fn().mockResolvedValue({
          id: USER_ID,
          tag: 'member#0001',
          username: 'member',
        }),
      },
    },
    user: { id: USER_ID, username: 'member', toString: () => `<@${USER_ID}>` },
  } as unknown as ButtonInteraction;
  return { interaction, guildMember, rolesFetch };
}

const meetupClient = {
  getUserInfo: vi.fn().mockResolvedValue({
    self: {
      id: '300',
      name: 'jane doe',
      gender: 'FEMALE',
      memberUrl: 'https://www.meetup.com/members/300/',
    },
  }),
  getUserMembershipInfo: vi.fn().mockResolvedValue({
    groupByUrlname: { id: '7595882', name: '1.5 Gen Asians', isMember: true },
  }),
} as unknown as GqlMeetupClient;

describe('self link', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    banLive.enabled.mockResolvedValue(true);
    banLive.watchList.mockResolvedValue([
      { banId: 7, meetupIds: ['300'], discordIds: [], names: ['Test Person'] },
    ]);
    banLive.report.mockResolvedValue(undefined);
  });

  it('records the link, then gives the lounge role and lifts Onboarding', async () => {
    const { interaction, guildMember, rolesFetch } = fakeInteraction();

    await expect(
      selfOnboardUser(meetupClient, verifyContextOf(interaction)),
    ).resolves.toEqual({
      meetupName: 'jane doe',
      meetupMemberUrl: 'https://www.meetup.com/members/300/',
    });

    expect(recordMeetupLink).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID, username: 'member' }),
      {
        meetupId: '300',
        meetupName: 'jane doe',
        meetupMemberUrl: 'https://www.meetup.com/members/300/',
      },
      'self_onboard',
      // The verify check already ran: one check, one alert, one ceiling.
      { banWatch: false },
    );
    expect(guildMember.setNickname).toHaveBeenCalledWith('Jane D.');
    expect(rolesFetch.mock.calls).toEqual([
      [SERVER_ROLES.ladies_lounge],
      [SERVER_ROLES.onboarding],
    ]);
    expect(guildMember.roles.add).toHaveBeenCalledTimes(1);
    expect(guildMember.roles.add).toHaveBeenCalledWith({
      id: SERVER_ROLES.ladies_lounge,
    });
    expect(guildMember.roles.remove).toHaveBeenCalledTimes(1);
    expect(guildMember.roles.remove).toHaveBeenCalledWith({
      id: SERVER_ROLES.onboarding,
    });
  });

  it('a caller with its own save uses it, before any role, and no second ban check', async () => {
    const { interaction, guildMember } = fakeInteraction();
    const saveLink = vi.fn(async () => {
      expect(guildMember.roles.add).not.toHaveBeenCalled();
    });
    await selfOnboardUser(meetupClient, {
      ...verifyContextOf(interaction),
      saveLink,
      banWatch: false,
    });
    expect(saveLink).toHaveBeenCalledWith({
      meetupId: '300',
      meetupName: 'jane doe',
      meetupMemberUrl: 'https://www.meetup.com/members/300/',
    });
    expect(recordMeetupLink).not.toHaveBeenCalled();
    expect(banLive.report).not.toHaveBeenCalled();
    expect(guildMember.roles.add).toHaveBeenCalledTimes(1);
  });

  it('a save that throws gives no nickname and no role', async () => {
    const { interaction, guildMember } = fakeInteraction();
    await expect(
      selfOnboardUser(meetupClient, {
        ...verifyContextOf(interaction),
        saveLink: () => Promise.reject(new Error('not saved')),
      }),
    ).rejects.toThrow('not saved');
    expect(guildMember.setNickname).not.toHaveBeenCalled();
    expect(guildMember.roles.add).not.toHaveBeenCalled();
  });

  it('a banned Meetup id at verify is reported once and the verify still completes', async () => {
    const { interaction, guildMember } = fakeInteraction();

    await expect(
      selfOnboardUser(meetupClient, verifyContextOf(interaction)),
    ).resolves.toEqual({
      meetupName: 'jane doe',
      meetupMemberUrl: 'https://www.meetup.com/members/300/',
    });

    // recordMeetupLink is mocked here, so this is the verify check alone.
    expect(banLive.report).toHaveBeenCalledTimes(1);
    expect(banLive.report).toHaveBeenCalledWith([
      {
        source: 'verify',
        match: { banId: 7, reason: 'meetup-id' },
        subject: { meetupId: '300', discordId: USER_ID },
      },
    ]);
    expect(recordMeetupLink).toHaveBeenCalledTimes(1);
    expect(guildMember.roles.remove).toHaveBeenCalledWith({
      id: SERVER_ROLES.onboarding,
    });
  });

  it('with the ban-watch flag off verify reads no ban and completes as before', async () => {
    banLive.enabled.mockResolvedValue(false);
    const { interaction, guildMember } = fakeInteraction();

    await selfOnboardUser(meetupClient, verifyContextOf(interaction));

    expect(banLive.watchList).not.toHaveBeenCalled();
    expect(banLive.report).not.toHaveBeenCalled();
    expect(guildMember.roles.remove).toHaveBeenCalledTimes(1);
  });

  it('a ban check that fails does not stop the verify', async () => {
    banLive.watchList.mockRejectedValue(new Error('db down'));
    const { interaction, guildMember } = fakeInteraction();

    await expect(
      selfOnboardUser(meetupClient, verifyContextOf(interaction)),
    ).resolves.toBeDefined();
    expect(guildMember.roles.remove).toHaveBeenCalledTimes(1);
  });

  it('looks for no Reverify role: roles are fetched only by id', async () => {
    const { interaction, guildMember, rolesFetch } = fakeInteraction();

    await selfOnboardUser(meetupClient, verifyContextOf(interaction));

    for (const call of rolesFetch.mock.calls) {
      expect(call).toHaveLength(1);
      expect(typeof call[0]).toBe('string');
    }
    // No remove call, whatever its arguments, names the Reverify role.
    const names = (arg: unknown) =>
      arg === 'reverify-role' ||
      (typeof arg === 'object' &&
        arg !== null &&
        (arg as { id?: unknown }).id === 'reverify-role');
    for (const call of guildMember.roles.remove.mock.calls as unknown[][]) {
      expect(call.some(names), JSON.stringify(call)).toBe(false);
    }
  });

  it('still onboards when the link could not be saved', async () => {
    vi.mocked(recordMeetupLink).mockResolvedValueOnce(false);
    const { interaction, guildMember } = fakeInteraction();

    await selfOnboardUser(meetupClient, verifyContextOf(interaction));

    expect(guildMember.roles.remove).toHaveBeenCalledWith({
      id: SERVER_ROLES.onboarding,
    });
  });

  it('a link refused as a duplicate onboards nobody', async () => {
    vi.mocked(recordMeetupLink).mockRejectedValueOnce(
      new DuplicateMeetupAccountError('already linked'),
    );
    const { interaction, guildMember } = fakeInteraction();

    await expect(
      selfOnboardUser(meetupClient, verifyContextOf(interaction)),
    ).rejects.toThrow(DuplicateMeetupAccountError);

    expect(guildMember.roles.add).not.toHaveBeenCalled();
    expect(guildMember.roles.remove).not.toHaveBeenCalled();
  });
});
