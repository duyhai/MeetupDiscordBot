import { afterEach, describe, expect, it, vi } from 'vitest';

import { BAN_READ_DEADLINE_MS, staffBanCheck } from '../../src/web/staffBan.js';

const DISCORD = '333333333333333333';

afterEach(() => {
  vi.useRealTimers();
});

describe('staffBanCheck', () => {
  it('asks the shared look-up once, with the Discord id and the linked Meetup id', async () => {
    const isBanned = vi.fn().mockResolvedValue(true);
    const meetupIdForDiscord = vi.fn().mockResolvedValue('1044');
    const check = staffBanCheck({ isBanned, meetupIdForDiscord });
    expect(await check(DISCORD)).toBe(true);
    expect(meetupIdForDiscord).toHaveBeenCalledWith(DISCORD);
    expect(isBanned.mock.calls).toEqual([
      [{ meetupIds: ['1044'], discordIds: [DISCORD] }],
    ]);
  });

  it('asks with the Discord id alone when no Meetup account is linked', async () => {
    const isBanned = vi.fn().mockResolvedValue(false);
    const check = staffBanCheck({
      isBanned,
      meetupIdForDiscord: async () => undefined,
    });
    expect(await check(DISCORD)).toBe(false);
    expect(isBanned).toHaveBeenCalledWith({
      meetupIds: [],
      discordIds: [DISCORD],
    });
  });

  it('rejects when the link or the ban list cannot be read: never "not banned"', async () => {
    const down = async () => {
      throw new Error('down');
    };
    await expect(
      staffBanCheck({
        isBanned: async () => false,
        meetupIdForDiscord: down,
      })(DISCORD),
    ).rejects.toThrow('down');
    await expect(
      staffBanCheck({
        isBanned: down,
        meetupIdForDiscord: async () => undefined,
      })(DISCORD),
    ).rejects.toThrow('down');
  });

  it('gives up on a read that hangs', async () => {
    vi.useFakeTimers();
    const answer = staffBanCheck({
      isBanned: async () => false,
      meetupIdForDiscord: () => new Promise(() => {}),
    })(DISCORD);
    const refused = expect(answer).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(BAN_READ_DEADLINE_MS);
    await refused;
  });
});
