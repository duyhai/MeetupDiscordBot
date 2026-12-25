import { describe, expect, it, vi } from 'vitest';

import { GUEST_HOST_BLACKLIST } from '../../../src/constants.js';
import {
  HostResolveDeps,
  publishTier,
  resolveHost,
} from '../../../src/lib/hosts/eligibility.js';

const DISCORD = '123456789012345678';
const MEETUP = '4242';

function deps(over: Partial<HostResolveDeps> = {}): HostResolveDeps {
  return {
    isBanned: vi.fn().mockResolvedValue(false),
    discordIdForMeetup: vi.fn().mockResolvedValue(undefined),
    meetupIdForDiscord: vi.fn().mockResolvedValue(MEETUP),
    hasGuestHostRole: vi.fn().mockResolvedValue(false),
    pastHostedCount: vi.fn().mockResolvedValue(0),
    isPromoted: vi.fn().mockResolvedValue(false),
    ...over,
  };
}

describe('resolveHost staff roles (the badge)', () => {
  it('carries Leadership and Organizer for a host and for a member', async () => {
    const staffRoles = vi
      .fn()
      .mockResolvedValue(['leadership', 'organizer'] as const);
    await expect(
      resolveHost(
        deps({ hasGuestHostRole: vi.fn().mockResolvedValue(true), staffRoles }),
        { discordUserId: DISCORD },
      ),
    ).resolves.toMatchObject({
      kind: 'host',
      staffRoles: ['leadership', 'organizer'],
    });
    await expect(
      resolveHost(deps({ staffRoles }), { discordUserId: DISCORD }),
    ).resolves.toMatchObject({
      kind: 'member',
      staffRoles: ['leadership', 'organizer'],
    });
  });

  it('a failing lookup is no badge, never a refused sign-in', async () => {
    const result = await resolveHost(
      deps({
        hasGuestHostRole: vi.fn().mockResolvedValue(true),
        staffRoles: vi.fn().mockRejectedValue(new Error('discord down')),
      }),
      { discordUserId: DISCORD },
    );
    expect(result.kind).toBe('host');
    expect(result).not.toHaveProperty('staffRoles');
  });

  it('holding none is an empty list, not an unread one', async () => {
    const staffRoles = vi.fn().mockResolvedValue([]);
    await expect(
      resolveHost(deps({ staffRoles }), { discordUserId: DISCORD }),
    ).resolves.toMatchObject({ kind: 'member', staffRoles: [] });
  });

  it('is not asked without a Discord link: they hold none', async () => {
    const staffRoles = vi.fn();
    await expect(
      resolveHost(
        deps({ pastHostedCount: vi.fn().mockResolvedValue(3), staffRoles }),
        { meetupMemberId: MEETUP },
      ),
    ).resolves.toMatchObject({ kind: 'host', staffRoles: [] });
    expect(staffRoles).not.toHaveBeenCalled();
  });
});

describe('resolveHost', () => {
  it('discord path, linked, Guest Host role: a regular host, count not read', async () => {
    const d = deps({ hasGuestHostRole: vi.fn().mockResolvedValue(true) });
    await expect(resolveHost(d, { discordUserId: DISCORD })).resolves.toEqual({
      kind: 'host',
      meetupMemberId: MEETUP,
      discordUserId: DISCORD,
      tier: 'regular',
    });
    expect(d.pastHostedCount).not.toHaveBeenCalled();
  });

  it('discord path, linked, no role but past events: a host', async () => {
    const d = deps({ pastHostedCount: vi.fn().mockResolvedValue(2) });
    await expect(
      resolveHost(d, { discordUserId: DISCORD }),
    ).resolves.toMatchObject({ kind: 'host', hostedCount: 2 });
  });

  it('meetup path, unlinked, 3 past events: a regular host with no Discord id', async () => {
    const d = deps({ pastHostedCount: vi.fn().mockResolvedValue(3) });
    const result = await resolveHost(d, { meetupMemberId: MEETUP });
    expect(result).toEqual({
      kind: 'host',
      meetupMemberId: MEETUP,
      tier: 'regular',
      hostedCount: 3,
      staffRoles: [],
    });
    expect(d.hasGuestHostRole).not.toHaveBeenCalled();
  });

  it('meetup path: a Discord account named along with it is part of the ban check only', async () => {
    const alsoDiscordId = '999999999999999999';
    const d = deps({
      discordIdForMeetup: vi.fn().mockResolvedValue(DISCORD),
      isBanned: vi.fn(async ({ discordIds }: { discordIds: string[] }) =>
        discordIds.includes(alsoDiscordId),
      ),
      hasGuestHostRole: vi.fn().mockResolvedValue(true),
    });
    await expect(
      resolveHost(d, { meetupMemberId: MEETUP, alsoDiscordId }),
    ).resolves.toEqual({ kind: 'refused', reason: 'banned' });
    expect(d.isBanned).toHaveBeenCalledWith({
      meetupIds: [MEETUP],
      discordIds: [DISCORD, alsoDiscordId],
    });
    await expect(
      resolveHost(
        { ...d, isBanned: vi.fn().mockResolvedValue(false) },
        { meetupMemberId: MEETUP, alsoDiscordId },
      ),
    ).resolves.toMatchObject({ kind: 'host', discordUserId: DISCORD });
  });

  it('meetup path, linked: the Guest Host role counts too', async () => {
    const d = deps({
      discordIdForMeetup: vi.fn().mockResolvedValue(DISCORD),
      hasGuestHostRole: vi.fn().mockResolvedValue(true),
    });
    await expect(
      resolveHost(d, { meetupMemberId: MEETUP }),
    ).resolves.toMatchObject({ kind: 'host', discordUserId: DISCORD });
  });

  it('meetup path, linked Discord id blacklisted: refused before any Meetup read', async () => {
    const d = deps({
      discordIdForMeetup: vi.fn().mockResolvedValue(GUEST_HOST_BLACKLIST[0]),
      pastHostedCount: vi.fn().mockResolvedValue(9),
    });
    await expect(resolveHost(d, { meetupMemberId: MEETUP })).resolves.toEqual({
      kind: 'refused',
      reason: 'blacklisted',
      linked: true,
    });
    expect(d.pastHostedCount).not.toHaveBeenCalled();
    expect(d.hasGuestHostRole).not.toHaveBeenCalled();
  });

  it('discord path, blacklisted Discord id: refused', async () => {
    const d = deps({ hasGuestHostRole: vi.fn().mockResolvedValue(true) });
    await expect(
      resolveHost(d, { discordUserId: GUEST_HOST_BLACKLIST[1] }),
    ).resolves.toMatchObject({ kind: 'refused', reason: 'blacklisted' });
  });

  it('a blacklisted Meetup id is refused on both paths', async () => {
    const constants = await import('../../../src/constants.js');
    constants.GUEST_HOST_MEETUP_BLACKLIST.push(MEETUP);
    try {
      const d = deps({ pastHostedCount: vi.fn().mockResolvedValue(5) });
      await expect(
        resolveHost(d, { meetupMemberId: MEETUP }),
      ).resolves.toMatchObject({ reason: 'blacklisted' });
      await expect(
        resolveHost(d, { discordUserId: DISCORD }),
      ).resolves.toMatchObject({ reason: 'blacklisted' });
    } finally {
      constants.GUEST_HOST_MEETUP_BLACKLIST.pop();
    }
  });

  it('linked, no role and no past events: a member (Wrapped only), count read', async () => {
    const d = deps();
    await expect(resolveHost(d, { discordUserId: DISCORD })).resolves.toEqual({
      kind: 'member',
      meetupMemberId: MEETUP,
      discordUserId: DISCORD,
    });
    expect(d.pastHostedCount).toHaveBeenCalledWith(MEETUP);
    expect(d.isPromoted).not.toHaveBeenCalled();
  });

  it('meetup path, linked, no role and no past events: a member too', async () => {
    const d = deps({ discordIdForMeetup: vi.fn().mockResolvedValue(DISCORD) });
    await expect(resolveHost(d, { meetupMemberId: MEETUP })).resolves.toEqual({
      kind: 'member',
      meetupMemberId: MEETUP,
      discordUserId: DISCORD,
    });
  });

  it('a Meetup sign-in with no Discord link and no counted hosted event is not linked', async () => {
    const d = deps({
      discordIdForMeetup: vi.fn().mockResolvedValue(undefined),
    });
    await expect(resolveHost(d, { meetupMemberId: '4242' })).resolves.toEqual({
      kind: 'refused',
      reason: 'not-linked',
    });
    expect(d.pastHostedCount).toHaveBeenCalledWith('4242');
  });

  it('discord path with no linked Meetup account: not linked', async () => {
    const d = deps({
      meetupIdForDiscord: vi.fn().mockResolvedValue(undefined),
    });
    await expect(resolveHost(d, { discordUserId: DISCORD })).resolves.toEqual({
      kind: 'refused',
      reason: 'not-linked',
    });
    expect(d.hasGuestHostRole).not.toHaveBeenCalled();
  });

  it('a promoted row makes the tier promoted', async () => {
    const d = deps({
      pastHostedCount: vi.fn().mockResolvedValue(25),
      isPromoted: vi.fn().mockResolvedValue(true),
    });
    await expect(
      resolveHost(d, { meetupMemberId: MEETUP }),
    ).resolves.toMatchObject({ kind: 'host', tier: 'promoted' });
  });

  it('a promoted row alone does not make a host: promoted is a tier of hosts', async () => {
    const d = deps({
      isPromoted: vi.fn().mockResolvedValue(true),
      discordIdForMeetup: vi.fn().mockResolvedValue(DISCORD),
    });
    await expect(resolveHost(d, { meetupMemberId: MEETUP })).resolves.toEqual({
      kind: 'member',
      meetupMemberId: MEETUP,
      discordUserId: DISCORD,
    });
  });

  it.each([
    ['linked', DISCORD, [DISCORD]],
    ['unlinked', undefined, []],
  ])(
    'meetup path, %s, on the ban list: refused before any other read',
    async (_what, linked, discordIds) => {
      const d = deps({
        isBanned: vi.fn().mockResolvedValue(true),
        discordIdForMeetup: vi.fn().mockResolvedValue(linked),
      });
      await expect(resolveHost(d, { meetupMemberId: MEETUP })).resolves.toEqual(
        { kind: 'refused', reason: 'banned' },
      );
      expect(d.isBanned).toHaveBeenCalledWith({
        meetupIds: [MEETUP],
        discordIds,
      });
      expect(d.hasGuestHostRole).not.toHaveBeenCalled();
      expect(d.pastHostedCount).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['linked', MEETUP, [MEETUP]],
    ['unlinked', undefined, []],
  ])(
    'discord path, %s, on the ban list: refused, never "not linked"',
    async (_what, linked, meetupIds) => {
      const d = deps({
        isBanned: vi.fn().mockResolvedValue(true),
        meetupIdForDiscord: vi.fn().mockResolvedValue(linked),
      });
      await expect(resolveHost(d, { discordUserId: DISCORD })).resolves.toEqual(
        { kind: 'refused', reason: 'banned' },
      );
      expect(d.isBanned).toHaveBeenCalledWith({
        meetupIds,
        discordIds: [DISCORD],
      });
    },
  );

  it('a ban list that cannot be read is never "not banned"', async () => {
    const d = deps({
      isBanned: vi.fn().mockRejectedValue(new Error('ban list down')),
      hasGuestHostRole: vi.fn().mockResolvedValue(true),
    });
    for (const who of [
      { meetupMemberId: MEETUP },
      { discordUserId: DISCORD },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(resolveHost(d, who)).rejects.toThrow('ban list down');
    }
  });

  it('a lookup that throws propagates', async () => {
    const d = deps({
      pastHostedCount: vi.fn().mockRejectedValue(new Error('meetup down')),
    });
    await expect(resolveHost(d, { meetupMemberId: MEETUP })).rejects.toThrow(
      'meetup down',
    );
  });
});

describe('publishTier', () => {
  it('publishes a host at their tier', () => {
    expect(
      publishTier({ kind: 'host', meetupMemberId: '1', tier: 'promoted' }),
    ).toBe('promoted');
    expect(
      publishTier({ kind: 'host', meetupMemberId: '1', tier: 'regular' }),
    ).toBe('regular');
  });

  it('a first-time host (no role, no past events) publishes as a regular host', () => {
    expect(publishTier({ kind: 'refused', reason: 'not-a-host' })).toBe(
      'regular',
    );
    expect(publishTier({ kind: 'refused', reason: 'not-linked' })).toBe(
      'regular',
    );
  });

  it('a linked member who is not a host publishes as a regular host', () => {
    expect(
      publishTier({
        kind: 'member',
        meetupMemberId: MEETUP,
        discordUserId: DISCORD,
      }),
    ).toBe('regular');
  });

  it('a blacklisted member is refused', () => {
    expect(
      publishTier({ kind: 'refused', reason: 'blacklisted', linked: true }),
    ).toBe('not-a-host');
    expect(publishTier({ kind: 'refused', reason: 'banned' })).toBe(
      'not-a-host',
    );
    expect(publishTier({ kind: 'refused', reason: 'banned' })).toBe(
      'not-a-host',
    );
  });
});
