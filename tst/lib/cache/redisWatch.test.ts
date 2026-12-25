import { type Client, TextChannel } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BOT_ALERTS_CHANNEL_ID } from '../../../src/constants.js';
import {
  REDIS_BACK,
  REDIS_DOWN,
  REDIS_WATCH_MS,
  REDIS_WATCH_WAIT_MS,
  startRedisWatch,
} from '../../../src/lib/cache/redisWatch.js';
import { FakeCache } from '../../web/fakeCache.js';

const DOWN = REDIS_DOWN.title;
const BACK = REDIS_BACK.title;

interface Sent {
  embeds: { data: { title: string; description?: string } }[];
  content?: string;
  allowedMentions: unknown;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A Redis that can stop answering, and a Discord that can be slow or refuse. */
function setup(env: Record<string, string> = { REDISCLOUD_URL: 'redis://x' }) {
  const cache = new FakeCache();
  const redis: { mode: 'ok' | 'silent' | 'refused' | 'no-connection' } = {
    mode: 'ok',
  };
  const never = () => new Promise<never>(() => undefined);
  const read = vi.spyOn(cache, 'get').mockImplementation(async () => {
    if (redis.mode === 'silent') {
      return never();
    }
    if (redis.mode === 'refused') {
      throw new Error('SECRET address');
    }
    return undefined;
  });
  const getCache = vi.fn(async () => {
    if (redis.mode === 'no-connection') {
      return never();
    }
    return cache;
  });
  const sent: Sent[] = [];
  const discord: { send: () => Promise<void> } = {
    send: async () => undefined,
  };
  const channel: unknown = Object.assign(
    Object.create(TextChannel.prototype) as object,
    {
      send: async (message: Sent) => {
        await discord.send();
        sent.push(message);
      },
    },
  );
  const fetch = vi.fn(async (_id: string) => channel);
  const log = { warn: vi.fn() };
  const start = () =>
    startRedisWatch({ channels: { fetch } } as unknown as Client, getCache, {
      env,
      log,
    });
  return {
    cache,
    redis,
    read,
    getCache,
    discord,
    sent,
    fetch,
    log,
    start,
    titles: () => sent.map((m) => m.embeds[0].data.title),
    checks: async (count: number) => {
      await vi.advanceTimersByTimeAsync(count * REDIS_WATCH_MS);
    },
  };
}

describe('startRedisWatch', () => {
  it('only reads, and says nothing, while Redis answers', async () => {
    const t = setup();
    t.start();
    await t.checks(20);
    expect(t.read).toHaveBeenCalledTimes(21);
    expect(t.cache.values.size).toBe(0);
    expect(t.fetch).not.toHaveBeenCalled();
    expect(t.log.warn).not.toHaveBeenCalled();
  });

  it.each(['silent', 'refused', 'no-connection'] as const)(
    'alerts once after 3 failed checks in a row (%s), and says once that it works again',
    async (mode) => {
      const t = setup();
      t.redis.mode = mode;
      // Down from the very start.
      t.start();
      await t.checks(1);
      await vi.advanceTimersByTimeAsync(REDIS_WATCH_WAIT_MS);
      expect(t.titles()).toEqual([]);
      await t.checks(1);
      expect(t.titles()).toEqual([DOWN]);
      await t.checks(300);
      expect(t.titles()).toEqual([DOWN]);
      t.redis.mode = 'ok';
      await t.checks(20);
      expect(t.titles()).toEqual([DOWN, BACK]);
      t.redis.mode = mode;
      await t.checks(4);
      expect(t.titles()).toEqual([DOWN, BACK, DOWN]);
    },
  );

  it('a check that answers starts the count again', async () => {
    const t = setup();
    t.start();
    await t.checks(0);
    for (let i = 0; i < 4; i += 1) {
      t.redis.mode = 'refused';
      // eslint-disable-next-line no-await-in-loop -- one check after another
      await t.checks(2);
      t.redis.mode = 'ok';
      // eslint-disable-next-line no-await-in-loop
      await t.checks(1);
    }
    expect(t.log.warn).toHaveBeenCalledTimes(8);
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it('names the jobs that stand still, in the alerts channel, and pings nobody', async () => {
    const t = setup();
    t.redis.mode = 'refused';
    t.start();
    await t.checks(2);
    expect(t.fetch.mock.calls).toEqual([[BOT_ALERTS_CHANNEL_ID]]);
    const [message] = t.sent;
    expect(message.content).toBeUndefined();
    expect(message.allowedMentions).toEqual({ parse: [] });
    const text = message.embeds[0].data.description;
    [
      'event change',
      'identity digest',
      'ban check',
      'group snapshot',
      'Wrapped',
    ].forEach((job) => expect(text).toContain(job));
    expect(JSON.stringify([t.sent, t.log.warn.mock.calls])).not.toMatch(
      /SECRET|<@|—/,
    );
  });

  it('keeps checking while Discord is slow, and sends one message at a time', async () => {
    const t = setup();
    let arrive: () => void = () => undefined;
    t.discord.send = () =>
      new Promise((resolve) => {
        arrive = resolve;
      });
    t.redis.mode = 'silent';
    t.start();
    await t.checks(6);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.log.warn.mock.calls.length).toBeGreaterThanOrEqual(6);
    // Redis is back before the alert has arrived: both lines come, in order.
    t.redis.mode = 'ok';
    await t.checks(2);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.discord.send = async () => undefined;
    arrive();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.titles()).toEqual([DOWN, BACK]);
  });

  it('tries an alert that did not arrive again at the next check', async () => {
    const t = setup();
    t.discord.send = async () => {
      throw new Error('discord down');
    };
    t.redis.mode = 'refused';
    t.start();
    await t.checks(4);
    expect(t.titles()).toEqual([]);
    expect(t.fetch).toHaveBeenCalledTimes(3);
    t.discord.send = async () => undefined;
    await t.checks(3);
    expect(t.titles()).toEqual([DOWN]);
  });

  it('says nothing about an outage nobody could be told of, once it is over', async () => {
    const t = setup();
    t.discord.send = async () => {
      throw new Error('discord down');
    };
    t.redis.mode = 'refused';
    t.start();
    await t.checks(4);
    t.redis.mode = 'ok';
    t.discord.send = async () => undefined;
    await t.checks(3);
    expect(t.titles()).toEqual([]);
  });

  it('returns at once, and survives a cache that throws', async () => {
    const t = setup();
    t.getCache.mockImplementation(() => {
      throw new Error('bad address');
    });
    t.start();
    await t.checks(3);
    expect(t.titles()).toEqual([DOWN]);
  });

  it('never starts without Redis', async () => {
    const t = setup({});
    t.start();
    await t.checks(3);
    expect(t.getCache).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
