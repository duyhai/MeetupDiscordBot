/**
 * The production wiring of the daily co-host post: only at Everyone, only in
 * a channel the bot can write in, and without pings.
 */
import {
  type Client,
  MessageFlags,
  PermissionFlagsBits,
  TextChannel,
} from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BOT_ALERTS_CHANNEL_ID } from '../../../src/constants.js';
import {
  FEATURES,
  FLAG_STAGES,
  FlagStage,
} from '../../../src/lib/features/flags.js';
import {
  DAILY_POST_LEASE_KEY,
  runDailyPost,
  startDailyPost,
} from '../../../src/lib/hostingPath/dailyPost.js';
import { PostgresCohostRepository } from '../../../src/lib/repositories/postgresCohostRepository.js';
import { PostgresFeatureFlagRepository } from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { productionDailyPostDeps } from '../../../src/web/host/dailyPostDeps.js';
import { FakeCache } from '../fakeCache.js';

const organizer = vi.hoisted(() => ({ getGroupEvents: vi.fn() }));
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

const CHANNEL = '1'.repeat(19);

let client: Client | undefined;
const production = () => productionDailyPostDeps(() => client, CHANNEL);

afterEach(() => {
  vi.restoreAllMocks();
  client = undefined;
});

describe('productionDailyPostDeps', () => {
  /** The stored stage of each flag; the rest are Off. */
  function stages(stored: Partial<Record<string, FlagStage>>) {
    const get = vi.fn(async (key: string) => ({
      stage: stored[key] ?? 'off',
      percent: 100,
    }));
    vi.spyOn(PostgresFeatureFlagRepository, 'instance').mockResolvedValue({
      get,
    } as never);
  }
  const PATH = 'hosting-path';
  const POST = 'cohost-daily-post';

  // Partial stages never post, also at 100%: Everyone is its own stage.
  it.each(
    FLAG_STAGES.flatMap((path) => FLAG_STAGES.map((post) => [path, post])),
  )(
    'with the hosting path at %s and the daily post at %s',
    async (path, post) => {
      stages({ [PATH]: path, [POST]: post });
      expect(await production().active()).toBe(path === 'on' && post === 'on');
    },
  );

  it.each([PATH, POST] as const)(
    'never runs while %s is not built, also at Everyone',
    async (key) => {
      stages({ [PATH]: 'on', [POST]: 'on' });
      const info = FEATURES[key] as { built: boolean };
      info.built = false;
      try {
        expect(await production().active()).toBe(false);
      } finally {
        info.built = true;
      }
    },
  );

  // The real repository: a flag nobody ever set has no row in the table.
  it.each([
    ['never set', []],
    ['set to Off', [{ key: POST, stage: 'off', percent: 0, version: 2 }]],
  ])(
    'touches neither the channel nor the store while its switch is %s, with the path at Everyone and a channel set',
    async (_name, rows) => {
      const on = [{ key: PATH, stage: 'on', percent: 100, version: 1 }];
      const query = vi.fn(async (_sql: string, [key]: string[]) => ({
        rows: key === PATH ? on : rows,
      }));
      vi.spyOn(PostgresFeatureFlagRepository, 'instance').mockResolvedValue(
        new PostgresFeatureFlagRepository({ query } as never),
      );
      const { send, fetch } = connect(true, BOTH);
      const store = vi.spyOn(PostgresCohostRepository, 'instance');
      const alert = vi.fn(async () => true);
      const posted = await runDailyPost({
        ...production(),
        // Noon Pacific: inside the hours the post may go out.
        now: () => new Date('2026-12-23T20:00:00Z'),
        cache: async () => new FakeCache(),
        alert,
      });
      expect(posted).toBe(0);
      expect(query.mock.calls.map(([, [key]]) => key)).toEqual([PATH, POST]);
      [send, fetch, store, alert].forEach((called) =>
        expect(called).not.toHaveBeenCalled(),
      );
    },
  );

  it('its switch says it is not about who sees it', () => {
    expect(FEATURES[POST].description).toContain('only Everyone starts it');
  });

  it('alerts in the alerts channel, pinging nobody, and says whether it arrived', async () => {
    const entry = { title: 'Sample title', description: 'Sample text' };
    expect(await production().alert(entry)).toBe(false);
    const send = vi.fn(async (_message: unknown) => undefined);
    const channel: unknown = Object.assign(
      Object.create(TextChannel.prototype) as object,
      { send },
    );
    const fetch = vi.fn(async (_id: string) => channel);
    client = { channels: { fetch } } as unknown as Client;
    expect(await production().alert(entry)).toBe(true);
    expect(fetch.mock.calls).toEqual([[BOT_ALERTS_CHANNEL_ID]]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ allowedMentions: { parse: [] } }),
    );
    expect(JSON.stringify(send.mock.calls)).toContain('Sample text');
    send.mockRejectedValue(new Error('discord down'));
    expect(await production().alert(entry)).toBe(false);
  });

  it('knows every stage there is', () => {
    expect(FLAG_STAGES).toHaveLength(5);
  });

  it('does not run when the flag cannot be read', async () => {
    vi.spyOn(PostgresFeatureFlagRepository, 'instance').mockRejectedValue(
      new Error('db down'),
    );
    await expect(production().active()).rejects.toThrow('db down');
  });

  const { ViewChannel, SendMessages, ReadMessageHistory } = PermissionFlagsBits;
  const BOTH = [ViewChannel, SendMessages];

  /** A channel where the bot holds these permissions. */
  function connect(sendable: boolean, held: bigint[]) {
    const send = vi.fn(async (_message: unknown) => undefined);
    const fetch = vi.fn(async (_id: string) => ({
      isSendable: () => sendable,
      permissionsFor: () => ({
        has: (asked: bigint[]) => asked.every((p) => held.includes(p)),
      }),
      send,
    }));
    client = {
      user: { id: '1' },
      channels: { fetch },
    } as unknown as Client;
    return { send, fetch };
  }

  it('posts in the channel it is given, pinging nobody', async () => {
    const { send, fetch } = connect(true, BOTH);
    await (
      await production().channel()
    )('hello', 'cohost-2026-12-23');
    expect(fetch).toHaveBeenCalledWith(CHANNEL);
    expect(send.mock.calls).toEqual([
      [
        {
          content: 'hello',
          nonce: 'cohost-2026-12-23',
          enforceNonce: true,
          allowedMentions: { parse: [] },
          flags: [MessageFlags.SuppressEmbeds],
        },
      ],
    ]);
  });

  it('says no before anything is claimed when the bot is offline or may not write there', async () => {
    const channel = () => production().channel();
    await expect(channel()).rejects.toThrow('not ready');
    connect(false, BOTH);
    await expect(channel()).rejects.toThrow('cannot be posted in');
    connect(true, [ViewChannel, ReadMessageHistory]);
    await expect(channel()).rejects.toThrow('cannot be posted in');
    connect(true, [SendMessages, ReadMessageHistory]);
    await expect(channel()).rejects.toThrow('cannot be posted in');
  });

  it('lists only the events asked about that are open now, soonest first', async () => {
    const node = (id: string, days: number) => ({
      node: {
        id,
        title: `Sample ${id}`,
        status: 'ACTIVE',
        dateTime: new Date(Date.now() + days * 86_400_000).toISOString(),
        eventHosts: [{ member: { id: '900', name: 'Sample Host' } }],
      },
    });
    organizer.getGroupEvents.mockResolvedValue({
      groupByUrlname: {
        events: {
          pageInfo: { hasNextPage: false, endCursor: null },
          totalCount: 4,
          edges: [node('1', 9), node('2', 5), node('3', 1), node('4', 6)],
        },
      },
    });
    const openings = vi.fn(
      async (ids: string[]) =>
        new Map(ids.map((id) => [id, { eventId: id, spots: 1, version: 1 }])),
    );
    vi.spyOn(PostgresCohostRepository, 'instance').mockResolvedValue({
      openings,
      forEvents: async () => [],
    } as never);
    // 3 is too soon to volunteer for; 4 was not asked about; 5 is gone.
    const open = await production().openAmong(['1', '2', '3', '5']);
    expect(open.map((e) => e.id)).toEqual(['2', '1']);
    // Published events only: a draft is never asked for.
    expect(JSON.stringify(organizer.getGroupEvents.mock.calls)).toMatch(
      /"status":\["ACTIVE"\]/,
    );
  });

  it('links to the co-host page', () => {
    expect(production().link).toMatch(/^https?:\/\/[^/]+\/host\/path\/cohost$/);
  });
});

describe('the hourly failure alert', () => {
  const PATH = 'hosting-path';
  const POST = 'cohost-daily-post';
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  /** The production deps on their real scheduler; what is broken can change between ticks. */
  async function start(
    stored: Partial<Record<string, FlagStage>>,
    unreadable = false,
  ) {
    const broken = { flags: unreadable, redis: false };
    // The real repository: a flag nobody ever set has no row.
    const query = vi.fn(async (_sql: string, [key]: string[]) => {
      if (broken.flags) {
        throw new Error('no table');
      }
      const stage: FlagStage | undefined = stored[key];
      return { rows: stage ? [{ key, stage, percent: 0, version: 1 }] : [] };
    });
    vi.spyOn(PostgresFeatureFlagRepository, 'instance').mockResolvedValue(
      new PostgresFeatureFlagRepository({ query } as never),
    );
    // Today is done: a healthy tick while On has nothing to post.
    vi.spyOn(PostgresCohostRepository, 'instance').mockResolvedValue({
      unsettledPosts: async () => [],
      lastPost: async () => ({ day: '2026-12-23', seenUntil: new Date(0) }),
    } as never);
    const send = vi.fn(async (_message: unknown) => undefined);
    const channel: unknown = Object.assign(
      Object.create(TextChannel.prototype) as object,
      { send },
    );
    const fetch = vi.fn(async (_id: string) => channel);
    client = { user: { id: '1' }, channels: { fetch } } as unknown as Client;
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const clock = { now: '2026-12-23T20:00:00Z' };
    const cache = new FakeCache();
    let again: () => void = () => undefined;
    const ticks = async (count: number) => {
      for (let i = 0; i < count; i += 1) {
        again();
        // eslint-disable-next-line no-await-in-loop -- one tick after another
        await settle();
      }
    };
    startDailyPost(
      client,
      CHANNEL,
      () => ({
        ...production(),
        now: () => new Date(clock.now),
        cache: async () => {
          if (broken.redis) {
            throw new Error('OOM command not allowed');
          }
          return cache;
        },
      }),
      {
        env: { DATABASE_URL: 'postgres://x' },
        log,
        setIntervalFn: ((fn: () => void) => {
          again = fn;
        }) as never,
      },
    );
    await settle();
    return { broken, stored, clock, cache, query, ticks, send, fetch, log };
  }

  describe.each(['flags', 'redis'] as const)('with %s failing', (what) => {
    it.each<[string, FlagStage | undefined]>([
      ['was never set', undefined],
      ['is Off', 'off'],
      ['is at Some members', 'percent'],
    ])(
      'six ticks only reach the log while the switch %s',
      async (_name, stage) => {
        const t = await start({ [PATH]: 'on', [POST]: stage });
        t.broken[what] = true;
        await t.ticks(6);
        expect(t.log.error).toHaveBeenCalledTimes(6);
        expect(t.fetch).not.toHaveBeenCalled();
      },
    );

    it('six ticks alert the staff once while the post is On', async () => {
      const t = await start({ [PATH]: 'on', [POST]: 'on' });
      t.broken[what] = true;
      await t.ticks(5);
      expect(t.send).not.toHaveBeenCalled();
      await t.ticks(1);
      expect(t.fetch.mock.calls).toEqual([[BOT_ALERTS_CHANNEL_ID]]);
      expect(JSON.stringify(t.send.mock.calls)).toContain(
        'The daily co-host post is not going out',
      );
    });

    it.each([PATH, POST])(
      'six ticks only reach the log once %s was On and is Off again',
      async (key) => {
        const t = await start({ [PATH]: 'on', [POST]: 'on' });
        t.stored[key] = 'off';
        await t.ticks(1);
        t.broken[what] = true;
        await t.ticks(6);
        expect(t.log.error).toHaveBeenCalledTimes(6);
        expect(t.fetch).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    [
      'at night',
      (t: { clock: { now: string } }) => {
        t.clock.now = '2026-12-24T05:00:00Z'; // 9 PM Pacific
      },
    ],
    [
      'while another process has the lease',
      (t: { cache: FakeCache }) => {
        t.cache.values.set(DAILY_POST_LEASE_KEY, 'someone-else');
      },
    ],
  ])(
    'knows about a switch that is set to Off %s, before the flags cannot be read',
    async (_when, quiet) => {
      const t = await start({ [PATH]: 'on', [POST]: 'on' });
      quiet(t);
      t.stored[POST] = 'off';
      await t.ticks(3);
      expect(t.log.error).not.toHaveBeenCalled();
      t.clock.now = '2026-12-24T18:00:00Z'; // 10 AM Pacific
      t.cache.values.clear();
      t.broken.flags = true;
      await t.ticks(6);
      expect(t.log.error).toHaveBeenCalledTimes(6);
      expect(t.fetch).not.toHaveBeenCalled();
    },
  );

  it('a daytime tick reads the switches once, not again at the end', async () => {
    const t = await start({ [PATH]: 'on', [POST]: 'on' });
    t.query.mockClear();
    await t.ticks(1);
    expect(t.query.mock.calls.map(([, [key]]) => key)).toEqual([PATH, POST]);
  });

  it('a night tick that cannot read the switches is no failure', async () => {
    const t = await start({ [PATH]: 'on', [POST]: 'on' });
    t.clock.now = '2026-12-24T05:00:00Z';
    t.broken.flags = true;
    await t.ticks(6);
    expect(t.log.error).not.toHaveBeenCalled();
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it('knows about a switch that changed while Redis was failing', async () => {
    const t = await start({ [PATH]: 'on', [POST]: 'on' });
    t.broken.redis = true;
    t.stored[POST] = 'off';
    await t.ticks(6);
    expect(t.fetch).not.toHaveBeenCalled();
    t.stored[POST] = 'on';
    await t.ticks(6);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it('is not sent when the flags could not be read since the start', async () => {
    const t = await start({ [PATH]: 'on', [POST]: 'on' }, true);
    await t.ticks(5);
    expect(t.log.error).toHaveBeenCalledTimes(6);
    expect(t.fetch).not.toHaveBeenCalled();
  });
});
