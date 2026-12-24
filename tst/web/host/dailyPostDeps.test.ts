/**
 * The production wiring of the daily co-host post: only at Everyone, only in
 * a channel the bot can write in, and without pings.
 */
import { type Client, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FEATURES,
  FLAG_STAGES,
  FlagStage,
} from '../../../src/lib/features/flags.js';
import { PostgresCohostRepository } from '../../../src/lib/repositories/postgresCohostRepository.js';
import { PostgresFeatureFlagRepository } from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { productionDailyPostDeps } from '../../../src/web/host/dailyPostDeps.js';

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
  it.each<[FlagStage, boolean]>([
    ['off', false],
    ['leadership', false],
    ['beta', false],
    // Also at 100: Everyone is its own stage.
    ['percent', false],
    ['on', true],
  ])('with the flag at %s, runs: %s', async (stage, runs) => {
    const get = vi.fn(async () => ({ stage, percent: 100 }));
    vi.spyOn(PostgresFeatureFlagRepository, 'instance').mockResolvedValue({
      get,
    } as never);
    expect(await production().active()).toBe(runs);
    expect(get).toHaveBeenCalledWith('hosting-path');
  });

  it('never runs for a feature that is not built, also at Everyone', async () => {
    vi.spyOn(PostgresFeatureFlagRepository, 'instance').mockResolvedValue({
      get: async () => ({ stage: 'on', percent: 100 }),
    } as never);
    const info = FEATURES['hosting-path'] as { built: boolean };
    info.built = false;
    try {
      expect(await production().active()).toBe(false);
    } finally {
      info.built = true;
    }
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
