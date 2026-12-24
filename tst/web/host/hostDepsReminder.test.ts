/**
 * The production wiring of the reminder tick: which flag question it asks,
 * whom it tells, and in which words. The tick's own test passes these in.
 */
import type { Client } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { productionFeatures } from '../../../src/lib/features/service.js';
import { PostgresCohostRepository } from '../../../src/lib/repositories/postgresCohostRepository.js';
import { PostgresSnapshotRepository } from '../../../src/lib/repositories/postgresSnapshotRepository.js';
import * as memberRepository from '../../../src/util/memberRepository.js';
import {
  productionReminderTickDeps,
  setHostClient,
} from '../../../src/web/host/hostDeps.js';
import { cohostRequest, event } from './cohostFakes.js';

vi.mock('../../../src/util/memberRepository.js', () => ({
  ApplicationMemberRepository: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  setHostClient(undefined);
});

describe('productionReminderTickDeps', () => {
  it('runs at any stage but Off: it asks the flag as leadership', async () => {
    const enabled = vi
      .spyOn(productionFeatures(), 'enabled')
      .mockResolvedValue(false);
    expect(await productionReminderTickDeps().active()).toBe(false);
    expect(enabled.mock.calls).toEqual([
      ['hosting-path', { meetupMemberId: '', leadership: true }],
    ]);
  });

  it('sends each host the event and a link to the request, pinging nobody', async () => {
    vi.mocked(memberRepository.ApplicationMemberRepository).mockResolvedValue({
      findByMeetupId: async (id: string) => ({ discordUserId: `d${id}` }),
    } as never);
    const send = vi.fn(async (_to: string, _message: unknown) => undefined);
    setHostClient({ users: { send } } as unknown as Client);
    await productionReminderTickDeps().tell(event(), '7', ['900', '901']);
    expect(send.mock.calls.map(([to]) => to)).toEqual(['d900', 'd901']);
    expect(send.mock.calls[0][1]).toEqual({
      content: expect.stringMatching(
        /^Someone is still waiting .* co-host "Sample dinner"\. .*: https?:\/\/[^/]+\/host\/path\/cohost\/request\?id=7$/,
      ) as string,
      allowedMentions: { parse: [] },
    });
  });

  it('leaves out a first-time co-host added here, who cannot answer', async () => {
    vi.spyOn(PostgresCohostRepository, 'instance').mockResolvedValue({
      forEvents: async () => [
        cohostRequest({ status: 'accepted', meetupMemberId: '5001' }),
      ],
    } as never);
    vi.spyOn(PostgresSnapshotRepository, 'instance').mockResolvedValue({
      isReady: async () => true,
      hostedTitles: async () => [],
    } as never);
    const hosts = [
      { id: '900', name: 'Sample Host' },
      { id: '5001', name: 'Sample Ann' },
    ];
    expect(
      await productionReminderTickDeps().hostsToTell(event({ hosts })),
    ).toEqual(['900']);
  });
});
