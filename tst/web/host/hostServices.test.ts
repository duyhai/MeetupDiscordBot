import { Client, TextChannel } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  hostResolveDeps,
  postRequestToChannel,
  productionAnnouncer,
  productionCohostMessages,
  productionDecisionDeps,
  productionDiscordRequestDeps,
  productionFeedbackTickDeps,
  productionHostChanges,
  productionPublishDeps,
  recreateCancelEnabled,
  cohostFinderChannelId,
  requestsChannelId,
} from '../../../src/web/host/hostServices.js';
import { BOT_ALERTS_CHANNEL_ID } from '../../../src/constants.js';
import { GqlMeetupClient } from '../../../src/lib/client/meetup/gqlClient.js';
import { InMemoryMemberRepository } from '../../../src/lib/repositories/inMemoryMemberRepository.js';
import { PostgresBanRepository } from '../../../src/lib/repositories/postgresBanRepository.js';
import { PostgresEventRequestRepository } from '../../../src/lib/repositories/postgresEventRequestRepository.js';
import { PostgresMemberRepository } from '../../../src/lib/repositories/postgresMemberRepository.js';
import { PostgresFeedbackRepository } from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import { PostgresSuspensionRepository } from '../../../src/lib/repositories/postgresSuspensionRepository.js';
import { PostgresCohostRepository } from '../../../src/lib/repositories/postgresCohostRepository.js';
import { PostgresSnapshotRepository } from '../../../src/lib/repositories/postgresSnapshotRepository.js';
import { PostgresEventAnnouncementRepository } from '../../../src/lib/repositories/postgresEventAnnouncementRepository.js';
import { createEventTemplate } from '../../../src/templates/createEventTemplate.js';
import { eventRequestRow } from '../../web/routes/pageFakes.js';

const organizer = vi.hoisted(() => ({
  getGroupEvents: vi.fn(),
  getEventForHosts: vi.fn(),
  getEventForAnnounce: vi.fn(),
  getEventRsvps: vi.fn(),
  getEventForCopy: vi.fn(),
}));
const token = vi.hoisted(() => vi.fn());
vi.mock(
  '../../../src/lib/helpers/organizerMeetupClient.js',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getOrganizerAccessToken: token,
  }),
);

// The organizer read: fn runs on a fake client, no token or Redis involved.
vi.mock(
  '../../../src/lib/reports/organizerMeetup.js',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    withOrganizerMeetup: (
      _client: unknown,
      fn: (meetup: typeof organizer) => Promise<unknown>,
    ) => fn(organizer),
  }),
);

describe('hostResolveDeps.pastHostedCount', () => {
  it('lists the member’s PAST events with the organizer credential and counts only what counts', async () => {
    organizer.getGroupEvents.mockResolvedValue({
      groupByUrlname: {
        id: 'g',
        events: {
          pageInfo: { hasNextPage: false, endCursor: null },
          totalCount: 3,
          edges: [
            { node: { id: '1', title: 'Hike', status: 'PAST', dateTime: 'x' } },
            {
              node: {
                id: '2',
                title: '[Open House] Pickleball',
                status: 'PAST',
                dateTime: 'x',
              },
            },
            {
              node: {
                id: '3',
                title: 'Boba',
                status: 'CANCELLED',
                dateTime: 'x',
              },
            },
          ],
        },
      },
    });
    const count = await hostResolveDeps(() => undefined).pastHostedCount(
      '4242',
    );
    expect(count).toBe(1);
    expect(organizer.getGroupEvents).toHaveBeenCalledWith(expect.anything(), {
      status: ['PAST'],
      hostId: '4242',
    });
  });
});

const CHANNEL = '1'.repeat(19);

describe('requestsChannelId', () => {
  it('is unset without the variable, with one warning', () => {
    const warn = vi.fn();
    expect(requestsChannelId({}, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('EVENT_REQUESTS_CHANNEL_ID');
  });

  it('returns a well-formed id and refuses anything else', () => {
    const warn = vi.fn();
    expect(
      requestsChannelId({ EVENT_REQUESTS_CHANNEL_ID: ` ${CHANNEL} ` }, warn),
    ).toBe(CHANNEL);
    expect(warn).not.toHaveBeenCalled();
    expect(
      requestsChannelId({ EVENT_REQUESTS_CHANNEL_ID: 'general' }, warn),
    ).toBeUndefined();
    expect(warn.mock.calls.at(-1)?.[0]).toContain('not a Discord channel id');
  });
});

describe('cohostFinderChannelId', () => {
  it('is unset without the variable, with one warning that names it', () => {
    const warn = vi.fn();
    expect(cohostFinderChannelId({}, warn)).toBeUndefined();
    expect(warn.mock.calls).toEqual([
      [
        'COHOST_FINDER_CHANNEL_ID is not set; the daily co-host post is not sent',
      ],
    ]);
  });

  it('returns a well-formed id, and refuses anything else without repeating it', () => {
    const warn = vi.fn();
    expect(
      cohostFinderChannelId({ COHOST_FINDER_CHANNEL_ID: ` ${CHANNEL} ` }, warn),
    ).toBe(CHANNEL);
    expect(warn).not.toHaveBeenCalled();
    expect(
      cohostFinderChannelId({ COHOST_FINDER_CHANNEL_ID: 'finder' }, warn),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).not.toContain('finder');
  });
});

describe('postRequestToChannel', () => {
  function fakes() {
    const send = vi.fn(async () => ({
      id: '9'.repeat(18),
      channelId: CHANNEL,
    }));
    const channel = { isTextBased: () => true, isSendable: () => true, send };
    const client = { channels: { fetch: vi.fn(async () => channel) } };
    const setDiscordPost = vi.fn(async () => eventRequestRow());
    const alert = vi.fn().mockResolvedValue(true);
    const post = postRequestToChannel(() => client as never, CHANNEL, {
      store: async () => ({ setDiscordPost }),
      pastHostedCount: async () => 2,
      alert,
      origin: 'https://meetup-discord-bot.herokuapp.com',
    });
    return { post, send, client, setDiscordPost, alert };
  }

  it('posts the request in the configured channel and records it', async () => {
    const { post, send, client, setDiscordPost } = fakes();
    await post(eventRequestRow({ id: '3' }));
    expect(client.channels.fetch).toHaveBeenCalledWith(CHANNEL);
    expect(send).toHaveBeenCalledTimes(1);
    expect(setDiscordPost).toHaveBeenCalledWith('3', CHANNEL, '9'.repeat(18));
  });

  it('alerts instead of throwing while the bot is offline', async () => {
    const { alert } = fakes();
    const post = postRequestToChannel(() => undefined, CHANNEL, {
      store: async () => ({ setDiscordPost: vi.fn() }),
      pastHostedCount: async () => 2,
      alert,
      origin: 'https://meetup-discord-bot.herokuapp.com',
    });
    await expect(post(eventRequestRow())).resolves.toBeUndefined();
    expect(JSON.stringify(alert.mock.calls[0][0])).toContain(
      'Could not post request #1',
    );
  });
});

describe('productionDecisionDeps', () => {
  it('is one instance per process, so the refusal audit is once a minute per actor', () => {
    const first = productionDecisionDeps(() => undefined);
    const second = productionDecisionDeps(() => undefined);
    expect(second).toBe(first);
    expect(first.refusals.take('223456789012345678')).toBe(true);
    expect(first.refusals.take('223456789012345678')).toBe(false);
    expect(first.refusals.take('323456789012345678')).toBe(true);
  });
});

describe('productionPublishDeps', () => {
  it('asks the ban list about both accounts on the request', async () => {
    const isBanned = vi.fn(async () => true);
    vi.spyOn(PostgresBanRepository, 'instance').mockResolvedValue({
      isBanned,
    } as never);
    vi.spyOn(PostgresMemberRepository, 'instance').mockResolvedValue({
      findByMeetupId: async () => undefined,
    } as never);
    try {
      expect(
        await productionPublishDeps(() => undefined).tierOf({
          meetupMemberId: '4242',
          discordUserId: '111111111111111111',
        }),
      ).toBe('not-a-host');
      expect(isBanned).toHaveBeenCalledWith({
        meetupIds: ['4242'],
        discordIds: ['111111111111111111'],
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('productionDiscordRequestDeps', () => {
  it("asks the decision's own Leadership check before the new host warning", () => {
    // The same function, so the warning can never go to another role.
    expect(productionDiscordRequestDeps(() => undefined).isLeadership).toBe(
      productionDecisionDeps(() => undefined).isLeadership,
    );
  });

  it('reads bans and suspensions for the warning, and rejects when it cannot', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-05T20:00:00Z') });
    try {
      const bans = vi
        .spyOn(PostgresBanRepository, 'instance')
        .mockResolvedValue({
          bannedAmong: async () => ({ meetupIds: ['3'], discordIds: [] }),
        } as never);
      vi.spyOn(PostgresSuspensionRepository, 'instance').mockResolvedValue({
        listByMemberIds: async () => [
          {
            memberId: '3',
            suspendedAt: new Date('2026-12-14T00:00:00Z'),
            durationDays: 30,
          },
        ],
      } as never);
      const { standing } = productionDiscordRequestDeps(() => undefined);
      const request = { meetupMemberId: '3', discordUserId: null };
      expect(await standing(request)).toEqual({
        banned: true,
        suspendedUntil: '2027-01-12',
      });
      bans.mockRejectedValue(new Error('down'));
      await expect(standing(request)).rejects.toThrow('down');
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('knows the presser by their linked Meetup account and the requests they sent', async () => {
    vi.spyOn(PostgresMemberRepository, 'instance').mockResolvedValue({
      findByDiscordId: async () => ({ meetupId: '9001' }),
    } as never);
    const sent = vi
      .spyOn(PostgresEventRequestRepository, 'instance')
      .mockResolvedValue({ meetupIdsOf: async () => ['4242'] } as never);
    try {
      const { viewerMeetupIds } = productionDiscordRequestDeps(() => undefined);
      expect(await viewerMeetupIds('123456789012345678')).toEqual({
        linked: '9001',
        all: new Set(['9001', '4242']),
      });
      sent.mockRejectedValue(new Error('down'));
      await expect(viewerMeetupIds('123456789012345678')).rejects.toThrow(
        'down',
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('recreateCancelEnabled', () => {
  it('is on only with ANNOUNCE_RECREATE_CANCEL=1', () => {
    expect(recreateCancelEnabled({})).toBe(false);
    expect(recreateCancelEnabled({ ANNOUNCE_RECREATE_CANCEL: '0' })).toBe(
      false,
    );
    expect(recreateCancelEnabled({ ANNOUNCE_RECREATE_CANCEL: 'true' })).toBe(
      false,
    );
    expect(recreateCancelEnabled({ ANNOUNCE_RECREATE_CANCEL: ' 1 ' })).toBe(
      true,
    );
  });
});

describe('productionHostChanges', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const changes = productionHostChanges(() => undefined);

  it('sends the event id and the full host list, once, and never again after a 401', async () => {
    token.mockResolvedValue('token');
    const editEvent = vi
      .spyOn(GqlMeetupClient.prototype, 'editEvent')
      .mockRejectedValue(new Error('401'));
    const send = await changes.writer();
    await expect(send('311111111', ['901', '900'])).rejects.toThrow();
    expect(editEvent.mock.calls).toEqual([
      [{ eventId: '311111111', eventHosts: [901, 900] }],
    ]);
  });

  it('without the organizer login there is nothing to send with', async () => {
    token.mockResolvedValue(undefined);
    await expect(changes.writer()).rejects.toThrow();
  });

  it('reads an event Meetup does not have as undefined', async () => {
    organizer.getEventForHosts.mockResolvedValue(null);
    expect(await changes.read('311111111')).toBeUndefined();
  });

  it('reads COHOST_WRITE_EVENTS on every change', () => {
    vi.stubEnv('COHOST_WRITE_EVENTS', '');
    expect(changes.writesAllowed('311111111')).toBe(false);
    vi.stubEnv('COHOST_WRITE_EVENTS', '311111111');
    expect(changes.writesAllowed('311111111')).toBe(true);
    expect(changes.writesAllowed('2')).toBe(false);
  });
});

describe('productionAnnouncer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recreating moves the co-host requests from the old event to the new one', async () => {
    const [oldId, newId, host] = ['311111111', '322222222', '4242'];
    const hosts = [{ member: { id: host } }, { member: { id: '5151' } }];
    const old = {
      id: oldId,
      title: 'Sample dinner',
      dateTime: '2026-12-12T03:00:00Z',
      eventUrl: `https://www.meetup.com/g/events/${oldId}/`,
      type: 'food' as const,
      counted: true,
      hosts: [{ id: host, name: 'Dee' }],
    };
    token.mockResolvedValue('token');
    organizer.getEventForAnnounce.mockResolvedValue({
      ...old,
      eventHosts: hosts,
    });
    organizer.getEventRsvps.mockResolvedValue({
      event: {
        rsvps: {
          pageInfo: { hasNextPage: false, endCursor: null },
          totalCount: 0,
          edges: [],
        },
      },
    });
    organizer.getEventForCopy.mockResolvedValue({
      ...old,
      group: { urlname: createEventTemplate.groupUrlname },
      description: 'Sample',
      duration: 'PT2H',
      eventHosts: hosts,
    });
    vi.spyOn(GqlMeetupClient.prototype, 'createEvent').mockResolvedValue({
      createEvent: {
        event: { id: newId, eventUrl: old.eventUrl.replace(oldId, newId) },
      },
    });
    vi.spyOn(PostgresEventAnnouncementRepository, 'instance').mockResolvedValue(
      {
        claimRecreation: async () => 'claimed',
        fillRecreation: async () => undefined,
        releaseRecreation: async () => undefined,
      } as never,
    );
    const moveEvent = vi.fn(async () => []);
    vi.spyOn(PostgresCohostRepository, 'instance').mockResolvedValue({
      moveEvent,
    } as never);
    const announcer = productionAnnouncer(() => undefined, {
      fetchGroupEvents: async () => [old],
      now: () => new Date('2026-12-01T18:00:00Z'),
    });
    // Announcing the copy is not wired here, so how it ends does not matter.
    await announcer
      .recreate({ meetupMemberId: host, name: 'Dee' }, oldId, undefined)
      .catch(() => undefined);
    expect(moveEvent.mock.calls).toEqual([
      [oldId, newId, host, [host, '5151'], expect.any(Date)],
    ]);
  });
});

describe('productionCohostMessages', () => {
  it('sends a direct message that can ping nobody, and fails without a client', async () => {
    const send = vi.fn(async () => undefined);
    const client = { users: { send } } as unknown as Client;
    await productionCohostMessages(() => client).send('42', 'Hello @everyone');
    expect(send.mock.calls).toEqual([
      ['42', { content: 'Hello @everyone', allowedMentions: { parse: [] } }],
    ]);
    await expect(
      productionCohostMessages(() => undefined).send('42', 'x'),
    ).rejects.toThrow();
  });

  it('allows one message per key for a while', async () => {
    const { firstInAWhile } = productionCohostMessages(() => undefined);
    const key = `test-${Math.random()}`;
    expect(await firstInAWhile(key)).toBe(true);
    expect(await firstInAWhile(key)).toBe(false);
  });
});

describe('productionFeedbackTickDeps', () => {
  const NOW = new Date('2026-12-23T20:00:00Z');
  const HOUR = 60 * 60 * 1000;
  const hostedWith = vi.fn(async () => [
    {
      eventId: '900',
      title: 'Sample noodle night',
      dateTime: '2026-12-22T03:00:00.000Z',
      hostIds: ['1', '3'],
    },
  ]);
  const snapshot = (listedAt: Date | undefined, ready = true) =>
    vi.spyOn(PostgresSnapshotRepository, 'instance').mockResolvedValue({
      isReady: async () => ready,
      hostedWith,
      lastCompleteListing: async () => listedAt,
      // The finish time of any run, also a short one: never what dates it.
      updatedAt: async () => NOW,
    } as never);

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads records from a complete listing at most 48 hours old, by the real clock', async () => {
    vi.useFakeTimers({ now: NOW });
    const deps = productionFeedbackTickDeps(() => undefined);
    expect(deps.now()).toEqual(NOW);
    snapshot(new Date(NOW.getTime() - 48 * HOUR));
    const records = await deps.records(['1', '3']);
    expect(records.get('3')).toMatchObject({ newHost: true });
    expect(hostedWith).toHaveBeenCalledWith(['1', '3']);
  });

  it.each([
    [
      'a listing 48 hours and a minute old',
      new Date(NOW.getTime() - 48 * HOUR - 60_000),
    ],
    ['no complete listing, though a run just finished', undefined],
  ])('reads no records from %s', async (_what, listedAt) => {
    vi.useFakeTimers({ now: NOW });
    snapshot(listedAt);
    await expect(
      productionFeedbackTickDeps(() => undefined).records(['1', '3']),
    ).rejects.toThrow('too old or incomplete');
  });

  it('welcomes by direct message, linking to Become a host and pinging nobody', async () => {
    const find = vi
      .spyOn(InMemoryMemberRepository.instance(), 'findByMeetupId')
      .mockResolvedValue({ discordUserId: '42' } as never);
    const send = vi.fn(async (_to: string, _message: unknown) => undefined);
    const client = { users: { send } } as unknown as Client;
    const deps = productionFeedbackTickDeps(() => client);
    expect(await deps.discordIdFor('3')).toBe('42');
    expect(find).toHaveBeenCalledWith('3');
    await deps.welcome(
      '42',
      { title: 'Sample hike', dateTime: '2026-12-23T03:00:00.000Z' },
      NOW,
    );
    expect(send.mock.calls).toEqual([
      [
        '42',
        {
          content: expect.stringMatching(
            /co-hosting Sample hike yesterday\..*\/host\/path\. If/,
          ) as string,
          allowedMentions: { parse: [] },
        },
      ],
    ]);
  });

  it('posts its alert to #meetup-bot-alerts, pings nobody, and says whether it was posted', async () => {
    const entry = { title: 'Sample alert', description: 'Sample words' };
    const send = vi.fn(async (_message: unknown) => undefined);
    const channel = Object.assign(
      Object.create(TextChannel.prototype) as object,
      { send },
    );
    const fetch = vi
      .fn(async (_id: string): Promise<unknown> => null)
      .mockResolvedValueOnce(channel);
    const client = { channels: { fetch } } as unknown as Client;
    const deps = productionFeedbackTickDeps(() => client);
    expect(await deps.alert(entry)).toBe(true);
    expect(fetch).toHaveBeenCalledWith(BOT_ALERTS_CHANNEL_ID);
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0][0];
    expect(message).toMatchObject({ allowedMentions: { parse: [] } });
    expect(JSON.stringify(message)).toContain('Sample words');
    // The channel cannot be read, or the bot is not logged in yet.
    expect(await deps.alert(entry)).toBe(false);
    expect(await productionFeedbackTickDeps(() => undefined).alert(entry)).toBe(
      false,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('deletes old feedback without starting the feature', async () => {
    const purge = vi.fn(
      async (
        _now: Date,
        _coHosts: (memberIds: string[]) => Promise<string[]>,
      ) => 7,
    );
    const instance = vi.spyOn(PostgresFeedbackRepository, 'instance');
    const withoutSchema = vi
      .spyOn(PostgresFeedbackRepository, 'withoutSchema')
      .mockResolvedValue({ purge } as never);
    expect(await productionFeedbackTickDeps(() => undefined).purge(NOW)).toBe(
      7,
    );
    expect(withoutSchema).toHaveBeenCalledTimes(1);
    expect(purge).toHaveBeenCalledTimes(1);
    const [now, coHosts] = purge.mock.calls[0];
    expect(now).toEqual(NOW);
    expect(instance).not.toHaveBeenCalled();
    // Who co-hosted comes from the event snapshot, and not before it is full.
    snapshot(NOW);
    expect(await coHosts(['3', '7'])).toEqual(['3']);
    expect(hostedWith).toHaveBeenLastCalledWith(['3', '7']);
    snapshot(NOW, false);
    await expect(coHosts(['3'])).rejects.toThrow('not ready');
  });

  it.each([
    ['nothing', [], [], false],
    ['an active ban', ['3'], [], true],
    ['an active suspension', [], ['2026-12-20'], true],
    ['a suspension that ended', [], ['2025-01-01'], false],
  ])('bars from a welcome with %s: %s', async (_what, banned, days, barred) => {
    vi.useFakeTimers({ now: NOW });
    vi.spyOn(PostgresBanRepository, 'instance').mockResolvedValue({
      isBanned: async () => banned.length > 0,
    } as never);
    const listByMemberId = vi.fn(async () =>
      days.map((suspendedAt) => ({
        memberId: '3',
        suspendedAt: new Date(`${suspendedAt}T12:00:00Z`),
        durationDays: 30,
      })),
    );
    vi.spyOn(PostgresSuspensionRepository, 'instance').mockResolvedValue({
      listByMemberId,
    } as never);
    const deps = productionFeedbackTickDeps(() => undefined);
    expect(await deps.barred('3')).toBe(barred);
    expect(listByMemberId).toHaveBeenCalledWith('3');
  });

  it('rejects when bans cannot be read, so nobody is welcomed on a guess', async () => {
    vi.spyOn(PostgresBanRepository, 'instance').mockRejectedValue(
      new Error('down'),
    );
    vi.spyOn(PostgresSuspensionRepository, 'instance').mockResolvedValue({
      listByMemberId: async () => [],
    } as never);
    await expect(
      productionFeedbackTickDeps(() => undefined).barred('3'),
    ).rejects.toThrow('down');
  });

  it('reads no records before the first full pull', async () => {
    vi.useFakeTimers({ now: NOW });
    snapshot(NOW, false);
    await expect(
      productionFeedbackTickDeps(() => undefined).records(['1']),
    ).rejects.toThrow('not ready');
  });
});
