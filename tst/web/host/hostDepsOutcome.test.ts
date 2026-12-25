/**
 * The production wiring of the outcome tick: whom the flag includes, who is
 * barred, how a message goes out and where its links lead. The tick's own
 * test passes these in.
 */
import type { Client } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GUILD_ID, SERVER_ROLES } from '../../../src/constants.js';
import { productionFeatures } from '../../../src/lib/features/service.js';
import { PostgresBanRepository } from '../../../src/lib/repositories/postgresBanRepository.js';
import { PostgresCheckinReminderRepository } from '../../../src/lib/repositories/postgresCheckinReminderRepository.js';
import { InMemoryMemberRepository } from '../../../src/lib/repositories/inMemoryMemberRepository.js';
import { PostgresSuspensionRepository } from '../../../src/lib/repositories/postgresSuspensionRepository.js';
import { productionCohostMessages } from '../../../src/web/host/hostServices.js';
import {
  productionOutcomeTickDeps,
  setHostClient,
} from '../../../src/web/host/hostDeps.js';

afterEach(() => {
  vi.restoreAllMocks();
  setHostClient(undefined);
});

const flagFor = (allowed: (leadership: boolean, id: string) => boolean) =>
  vi
    .spyOn(productionFeatures(), 'enabled')
    .mockImplementation(async (_key, who) =>
      allowed(who.leadership, who.meetupMemberId),
    );

const withRoles = (roles: Record<string, string>) => {
  const fetch = vi.fn(async ({ user }: { user: string }) => ({
    roles: { cache: new Map(user in roles ? [[roles[user], {}]] : []) },
  }));
  const guild = vi.fn(async (_id: string) => ({ members: { fetch } }));
  setHostClient({ guilds: { fetch: guild } } as unknown as Client);
  return { fetch, guild };
};

describe('productionOutcomeTickDeps', () => {
  it('runs at any stage but Off: it asks the flag as leadership', async () => {
    const enabled = flagFor(() => false);
    expect(await productionOutcomeTickDeps().active()).toBe(false);
    expect(enabled.mock.calls).toEqual([
      ['hosting-path', { meetupMemberId: '', leadership: true }],
    ]);
  });

  it('at the Leaders stage includes real leaders and nobody else', async () => {
    flagFor((leadership) => leadership);
    const { guild } = withRoles({ 'd-leader': SERVER_ROLES.leadership });
    const { included } = productionOutcomeTickDeps();
    expect(await included('900', 'd-leader')).toBe(true);
    expect(await included('5001', 'd-member')).toBe(false);
    expect(guild).toHaveBeenCalledWith(GUILD_ID);
  });

  it('asks no role of someone the flag includes anyway', async () => {
    flagFor((_leadership, id) => id === '5001');
    const { fetch } = withRoles({});
    expect(await productionOutcomeTickDeps().included('5001', 'd1')).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('knows a ban by either account, and a suspension', async () => {
    const isBanned = vi.fn(async () => true);
    vi.spyOn(PostgresBanRepository, 'instance').mockResolvedValue({
      isBanned,
    } as never);
    const listByMemberId = vi.fn(async () => []);
    vi.spyOn(PostgresSuspensionRepository, 'instance').mockResolvedValue({
      listByMemberId,
    } as never);
    const { standing } = productionOutcomeTickDeps();
    expect(await standing('5001', 'd1')).toEqual({
      banned: true,
      suspended: false,
    });
    expect(isBanned).toHaveBeenCalledWith({
      meetupIds: ['5001'],
      discordIds: ['d1'],
    });
    listByMemberId.mockRejectedValue(new Error('down'));
    await expect(standing('5001', 'd1')).rejects.toThrow('down');
  });

  it('sends one private message that pings nobody, with links into the site', async () => {
    const send = vi.fn(async (_to: string, _message: unknown) => undefined);
    setHostClient({ users: { send } } as unknown as Client);
    const deps = productionOutcomeTickDeps();
    await deps.send('d1', 'Sample text');
    expect(send.mock.calls).toEqual([
      ['d1', { content: 'Sample text', allowedMentions: { parse: [] } }],
    ]);
    const { links } = deps;
    const path = (link: string) => link.replace(/^https?:\/\/[^/]+/, '');
    expect(path(links.newEvent)).toBe('/host/create');
    expect(path(links.openEvents)).toBe('/host/path/cohost');
    expect(path(links.ownEvent('3'))).toBe('/host/requests/3');
    expect(path(links.ownCohost('7'))).toBe('/host/path/cohost/request?id=7');
  });

  it('answers about requests still reach a host who stopped the check-in reminders', async () => {
    const stopped = vi.fn(async () => true);
    const choices = vi
      .spyOn(PostgresCheckinReminderRepository, 'instance')
      .mockResolvedValue({ stopped } as never);
    // Without DATABASE_URL, as in these tests, the links are kept in memory.
    vi.spyOn(InMemoryMemberRepository, 'instance').mockReturnValue({
      findByMeetupId: async () => ({ discordUserId: 'd1' }),
    } as never);
    const send = vi.fn(async (_to: string, _message: unknown) => undefined);
    const client = { users: { send } } as unknown as Client;
    setHostClient(client);
    // The answer to a request, and every message about a co-host request.
    await productionOutcomeTickDeps().send('d1', 'Your request was approved');
    const cohost = productionCohostMessages(() => client);
    const to = await cohost.discordIdFor('5001');
    await cohost.send(to ?? '', 'You are a co-host now');
    expect(send.mock.calls.map(([who]) => who)).toEqual(['d1', 'd1']);
    // Their check-in choice is not even asked.
    expect(choices).not.toHaveBeenCalled();
  });
});
