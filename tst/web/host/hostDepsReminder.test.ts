/**
 * The production wiring of the reminder tick: which flag question it asks,
 * whom it tells, and in which words. The tick's own test passes these in.
 */
import type { Client } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SERVER_ROLES } from '../../../src/constants.js';
import { productionFeatures } from '../../../src/lib/features/service.js';
import { countHostedEvents } from '../../../src/lib/helpers/countHostedEvents.js';
import { withOrganizerMeetup } from '../../../src/lib/reports/organizerMeetup.js';
import { PostgresBanRepository } from '../../../src/lib/repositories/postgresBanRepository.js';
import { PostgresMemberRepository } from '../../../src/lib/repositories/postgresMemberRepository.js';
import { PostgresPromotedHostRepository } from '../../../src/lib/repositories/postgresPromotedHostRepository.js';
import * as memberRepository from '../../../src/util/memberRepository.js';
import {
  productionFinishTickDeps,
  productionReminderTickDeps,
  setHostClient,
} from '../../../src/web/host/hostDeps.js';
import { cohostRequest, event } from './cohostFakes.js';

vi.mock('../../../src/util/memberRepository.js', () => ({
  ApplicationMemberRepository: vi.fn(),
}));

vi.mock('../../../src/lib/helpers/countHostedEvents.js', () => ({
  countHostedEvents: vi.fn(),
}));
vi.mock('../../../src/lib/reports/organizerMeetup.js', async (original) => ({
  ...(await original<object>()),
  withOrganizerMeetup: vi.fn(),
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

  it('tells the hosts who can answer: a past event or the Guest Host role', async () => {
    const discordOf: Record<string, string> = {
      '901': 'd-guest-host',
      '5001': 'd-first-timer',
    };
    vi.spyOn(PostgresMemberRepository, 'instance').mockResolvedValue({
      findByMeetupId: async (id: string) => ({ discordUserId: discordOf[id] }),
    } as never);
    const isBanned = vi.fn(async () => false);
    vi.spyOn(PostgresBanRepository, 'instance').mockResolvedValue({
      isBanned,
    } as never);
    vi.spyOn(PostgresPromotedHostRepository, 'instance').mockResolvedValue({
      isPromoted: async () => false,
    } as never);
    vi.mocked(countHostedEvents).mockImplementation(async (_meetup, id) =>
      Number(id === '900'),
    );
    vi.mocked(withOrganizerMeetup).mockImplementation(async (_client, run) =>
      run({} as never),
    );
    const fetch = async ({ user: id }: { user: string }) => ({
      roles: {
        cache: new Map(
          id === 'd-guest-host' ? [[SERVER_ROLES.guest_host, {}]] : [],
        ),
      },
    });
    setHostClient({
      guilds: { fetch: async () => ({ members: { fetch } }) },
    } as unknown as Client);
    // 5001 was made a co-host on Meetup; 5002 has no linked Discord either.
    const hosts = ['900', '901', '5001', '5002'].map((id) => ({
      id,
      name: `Sample ${id}`,
    }));
    expect(
      await productionReminderTickDeps().hostsToTell(event({ hosts })),
    ).toEqual(['900', '901']);
    expect(isBanned).toHaveBeenCalledWith({
      meetupIds: ['901'],
      discordIds: ['d-guest-host'],
    });
    // The host site is closed to someone banned, so no link is sent.
    isBanned.mockResolvedValue(true);
    expect(
      await productionReminderTickDeps().hostsToTell(event({ hosts })),
    ).toEqual([]);
  });

  it('asks COHOST_WRITE_EVENTS whether a host could accept', () => {
    const { canAccept } = productionReminderTickDeps();
    vi.stubEnv('COHOST_WRITE_EVENTS', '2');
    expect([canAccept('1'), canAccept('2')]).toEqual([false, true]);
    vi.stubEnv('COHOST_WRITE_EVENTS', 'all');
    expect(canAccept('1')).toBe(true);
    vi.unstubAllEnvs();
  });
});

describe('productionFinishTickDeps', () => {
  it('runs at any stage but Off: it asks the flag as leadership', async () => {
    const enabled = vi
      .spyOn(productionFeatures(), 'enabled')
      .mockResolvedValue(false);
    expect(await productionFinishTickDeps().active()).toBe(false);
    expect(enabled.mock.calls).toEqual([
      ['hosting-path', { meetupMemberId: '', leadership: true }],
    ]);
  });

  it('tells the volunteer and the other hosts, each once, pinging nobody', async () => {
    vi.mocked(memberRepository.ApplicationMemberRepository).mockResolvedValue({
      findByMeetupId: async (id: string) => ({ discordUserId: `d${id}` }),
    } as never);
    // Who counts as a host here cannot be read: they are told all the same.
    vi.mocked(withOrganizerMeetup).mockRejectedValue(new Error('down'));
    vi.spyOn(PostgresMemberRepository, 'instance').mockRejectedValue(
      new Error('down'),
    );
    vi.spyOn(PostgresPromotedHostRepository, 'instance').mockRejectedValue(
      new Error('down'),
    );
    const send = vi.fn(async (_to: string, _message: unknown) => undefined);
    setHostClient({ users: { send } } as unknown as Client);
    const hosts = ['900', '901', '5001'].map((id) => ({
      id,
      name: `Sample ${id}`,
    }));
    productionFinishTickDeps().announce(cohostRequest(), event({ hosts }));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    const sent = new Map(send.mock.calls);
    expect([...sent.keys()].sort()).toEqual(['d5001', 'd900', 'd901']);
    expect(sent.get('d5001')).toEqual({
      content: expect.stringMatching(
        /^You are now a co-host of "Sample dinner"\. See your request: \S+\?id=7$/,
      ) as string,
      allowedMentions: { parse: [] },
    });
    expect(sent.get('d900')).toEqual({
      content: expect.stringMatching(
        /^Meetup now lists the new co-host of "Sample dinner", so their request is done\. See the request: \S+\?id=7$/,
      ) as string,
      allowedMentions: { parse: [] },
    });
  });
});
