import { describe, expect, it, vi } from 'vitest';

import { SERVER_ROLES } from '../../src/constants.js';
import {
  StaffAccountDeps,
  staffAccountCheck,
} from '../../src/web/banStaffAccount.js';

const DISCORD = '333333333333333333';

function setup() {
  const deps = {
    roleIds: vi.fn(async (_id: string): Promise<string[]> => []),
    linkedDiscordId: vi.fn(
      async (_id: string): Promise<string | undefined> => undefined,
    ),
    meetupStatus: vi.fn(
      async (_id: string): Promise<string | undefined> => undefined,
    ),
  } satisfies StaffAccountDeps;
  return { deps, check: staffAccountCheck(deps) };
}

describe('staffAccountCheck', () => {
  it.each([
    SERVER_ROLES.leadership,
    SERVER_ROLES.moderator,
    SERVER_ROLES.organizer,
  ])('a Discord account holding staff role %s is staff', async (role) => {
    const { deps, check } = setup();
    deps.roleIds.mockResolvedValue([role]);
    expect(await check('discord', DISCORD)).toBe(true);
    expect(deps.meetupStatus).not.toHaveBeenCalled();
  });

  it('a member, or a guest host, is not', async () => {
    const { deps, check } = setup();
    deps.roleIds.mockResolvedValue([SERVER_ROLES.guest_host]);
    expect(await check('discord', DISCORD)).toBe(false);
  });

  it('a Meetup account is staff through its Discord link', async () => {
    const { deps, check } = setup();
    deps.linkedDiscordId.mockResolvedValue(DISCORD);
    deps.roleIds.mockResolvedValue([SERVER_ROLES.moderator]);
    expect(await check('meetup', '1044')).toBe(true);
    expect(deps.linkedDiscordId).toHaveBeenCalledWith('1044');
    expect(deps.roleIds).toHaveBeenCalledWith(DISCORD);
  });

  it('or as an organizer on Meetup, linked or not', async () => {
    const { deps, check } = setup();
    deps.meetupStatus.mockResolvedValue('LEADER');
    expect(await check('meetup', '1044')).toBe(true);
    deps.linkedDiscordId.mockResolvedValue(DISCORD);
    expect(await check('meetup', '1044')).toBe(true);
    deps.meetupStatus.mockResolvedValue('ACTIVE');
    expect(await check('meetup', '1044')).toBe(false);
  });

  it('rejects when a source it needs cannot answer', async () => {
    const { deps, check } = setup();
    deps.meetupStatus.mockRejectedValue(new Error('down'));
    await expect(check('meetup', '1044')).rejects.toThrow('down');
    deps.roleIds.mockRejectedValue(new Error('discord down'));
    await expect(check('discord', DISCORD)).rejects.toThrow('discord down');
  });
});
