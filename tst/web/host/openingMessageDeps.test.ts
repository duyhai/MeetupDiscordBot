/** The production wiring of the "check-in is open" message: whom, what, and how. */
import type { Client } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SERVER_ROLES } from '../../../src/constants.js';
import { productionFeatures } from '../../../src/lib/features/service.js';
import { countHostedEvents } from '../../../src/lib/helpers/countHostedEvents.js';
import { withOrganizerMeetup } from '../../../src/lib/reports/organizerMeetup.js';
import { PostgresBanRepository } from '../../../src/lib/repositories/postgresBanRepository.js';
import { PostgresCheckinReminderRepository } from '../../../src/lib/repositories/postgresCheckinReminderRepository.js';
import { PostgresMemberRepository } from '../../../src/lib/repositories/postgresMemberRepository.js';
import { productionOpeningTickDeps } from '../../../src/web/host/openingMessageDeps.js';

vi.mock('../../../src/lib/helpers/countHostedEvents.js', () => ({
  countHostedEvents: vi.fn(),
}));
vi.mock('../../../src/lib/reports/organizerMeetup.js', async (original) => ({
  ...(await original<object>()),
  withOrganizerMeetup: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

const client = (roles: string[], send = vi.fn(async () => undefined)) =>
  ({
    users: { send },
    guilds: {
      fetch: async () => ({
        members: {
          fetch: async () => ({
            roles: { cache: new Map(roles.map((role) => [role, {}])) },
          }),
        },
      }),
    },
  }) as unknown as Client;

function people(links: Record<string, string>, banned = false) {
  vi.spyOn(PostgresMemberRepository, 'instance').mockResolvedValue({
    findByMeetupId: async (id: string) =>
      links[id] && { discordUserId: links[id] },
  } as never);
  const isBanned = vi.fn(async () => banned);
  vi.spyOn(PostgresBanRepository, 'instance').mockResolvedValue({
    isBanned,
  } as never);
  return isBanned;
}

describe('productionOpeningTickDeps', () => {
  it('sends the words with the link and the Stop button, and pings nobody', async () => {
    const send = vi.fn(async (_to: string, _payload: unknown) => undefined);
    await productionOpeningTickDeps(() => client([], send as never)).send(
      'd1',
      {
        content: 'Hello',
        button: 'Open check-in',
        path: '/host/events/9/checkin',
      },
      { memberId: '5001', eventId: '9' },
    );
    const [to, payload] = send.mock.calls[0];
    expect(to).toBe('d1');
    expect(JSON.parse(JSON.stringify(payload))).toEqual({
      content: 'Hello',
      allowedMentions: { parse: [] },
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 5,
              label: 'Open check-in',
              url: expect.stringMatching(
                /^https?:\/\/[^/]+\/host\/events\/9\/checkin$/,
              ) as string,
            },
          ],
        },
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 2,
              label: 'Stop these reminders',
              custom_id: 'checkin-reminders:stop:5001:9',
            },
          ],
        },
      ],
    });
  });

  it('asks the saved choice of the member, and passes a failure on', async () => {
    const stopped = vi.fn(async (id: string) => id === '5001');
    const instance = vi
      .spyOn(PostgresCheckinReminderRepository, 'instance')
      .mockResolvedValue({ stopped } as never);
    const deps = productionOpeningTickDeps(() => undefined);
    expect(await deps.stopped('5001')).toBe(true);
    expect(await deps.stopped('5002')).toBe(false);
    instance.mockRejectedValue(new Error('Postgres is down'));
    await expect(deps.stopped('5001')).rejects.toThrow('down');
  });

  it('reaches a first-time host too, without a Meetup read about them', async () => {
    people({ '5001': 'd5001' });
    const { reach } = productionOpeningTickDeps(() => client([]));
    expect(await reach('5001')).toEqual({
      discordId: 'd5001',
      leadership: false,
    });
    expect(countHostedEvents).not.toHaveBeenCalled();
    expect(withOrganizerMeetup).not.toHaveBeenCalled();
  });

  it('carries the leadership badge to the switch, as the page does', async () => {
    people({ '5001': 'd5001' });
    const { reach } = productionOpeningTickDeps(() =>
      client([SERVER_ROLES.leadership]),
    );
    expect(await reach('5001')).toMatchObject({ leadership: true });
  });

  it('never reaches someone banned, or with no linked Discord', async () => {
    const isBanned = people({ '5001': 'd5001' }, true);
    const { reach } = productionOpeningTickDeps(() => client([]));
    expect(await reach('5001')).toBeUndefined();
    expect(isBanned).toHaveBeenCalledWith({
      meetupIds: ['5001'],
      discordIds: ['d5001'],
    });
    isBanned.mockResolvedValue(false);
    expect(await reach('5002')).toBeUndefined();
  });

  it('asks the check-in switch: at all as leadership, then for each person', async () => {
    const enabled = vi
      .spyOn(productionFeatures(), 'enabled')
      .mockResolvedValue(false);
    const decide = vi
      .spyOn(productionFeatures(), 'decide')
      .mockResolvedValue(true);
    const deps = productionOpeningTickDeps(() => undefined);
    expect(await deps.active()).toBe(false);
    expect(enabled).toHaveBeenCalledWith('check-in', {
      meetupMemberId: '',
      leadership: true,
    });
    const who = { meetupMemberId: '5001', leadership: false };
    expect(await deps.includes(who)).toBe(true);
    expect(decide).toHaveBeenCalledWith('check-in', who);
  });

  it('reads the list of events once in 5 minutes, and only near ones', async () => {
    const seen: unknown[] = [];
    vi.mocked(withOrganizerMeetup).mockImplementation(async (_client, run) =>
      run({
        getGroupEvents: async (_page: unknown, filter: unknown) => {
          seen.push(filter);
          return {
            groupByUrlname: {
              events: { edges: [], pageInfo: { hasNextPage: false } },
            },
          };
        },
      } as never),
    );
    const { upcoming } = productionOpeningTickDeps(() => undefined);
    await upcoming(new Date('2026-12-13T01:00:00Z'));
    await upcoming(new Date('2026-12-13T01:02:00Z'));
    expect(seen).toEqual([
      {
        status: ['ACTIVE'],
        afterDateTime: '2026-12-12T08:00:00.000Z',
        beforeDateTime: '2026-12-14T08:00:00.000Z',
      },
    ]);
  });
});
