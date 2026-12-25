import { describe, expect, it, vi } from 'vitest';

import {
  ALERT_AFTER_MS,
  DAILY_POST_LEASE_KEY,
  DailyPostDeps,
  dailyPostContent,
  runDailyPost,
  startDailyPost,
} from '../../../src/lib/hostingPath/dailyPost.js';
import { LEASE_WAIT_MS } from '../../../src/lib/hostingPath/tickCache.js';
import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import { event } from '../../web/host/cohostFakes.js';
import { FakeCache } from '../../web/fakeCache.js';

const HOUR = 60 * 60 * 1000;
const LINK = 'https://example.org/host/path/cohost';
// Wednesday 2026-12-23, noon Pacific.
const NOON = new Date('2026-12-23T20:00:00Z');
const START = '2027-01-10T03:00:00.000Z'; // Saturday Jan 9, 7 PM Pacific
const sample = (over: Partial<HostEvent> = {}) =>
  event({ title: 'Sample noodle night', dateTime: START, ...over });

function setup(
  opened: { id: string; hoursAgo: number }[],
  over: Partial<DailyPostDeps> = {},
) {
  let now = NOON;
  const rows = opened.map((o) => ({
    id: o.id,
    at: new Date(NOON.getTime() - o.hoursAgo * HOUR),
  }));
  const days: {
    day: string;
    seenUntil: Date;
    at: Date;
    settled: boolean;
  }[] = [];
  const posted = new Set<string>();
  const sent: string[] = [];
  const nonces: string[] = [];
  const cache = new FakeCache();
  const store = {
    lastPost: vi.fn(async () => days.at(-1)),
    openedBetween: vi.fn(async (after: Date, until: Date) =>
      rows
        .filter((r) => r.at > after && r.at <= until && !posted.has(r.id))
        .map((r) => r.id),
    ),
    claimPost: vi.fn(async (day: string, seenUntil: Date, ids: string[]) => {
      if (days.some((d) => d.day === day)) {
        return [];
      }
      const fresh = ids.filter((id) => !posted.has(id));
      days.push({ day, seenUntil, at: now, settled: fresh.length === 0 });
      fresh.forEach((id) => posted.add(id));
      return fresh;
    }),
    startLooking: vi.fn(async (day: string, seenUntil: Date) => {
      if (days.length === 0) {
        days.push({ day, seenUntil, at: now, settled: true });
      }
    }),
    unsettledPosts: vi.fn(async (before: Date) =>
      days.filter((d) => !d.settled && d.at <= before).map((d) => d.day),
    ),
    settlePost: vi.fn(async (day: string) => {
      days
        .filter((d) => d.day === day)
        .forEach((d) => {
          d.settled = true;
        });
    }),
  };
  const alert = vi.fn(async (_entry: LogEntry): Promise<unknown> => true);
  const deps: DailyPostDeps = {
    now: () => now,
    cache: async () => cache,
    active: async () => true,
    store: async () => store,
    openAmong: async (ids) =>
      ids.map((id) => sample({ id, title: `Sample ${id}` })),
    channel: async () => async (content, nonce) => {
      sent.push(content);
      nonces.push(nonce);
    },
    alert,
    link: LINK,
    ...over,
  };
  return {
    rows,
    days,
    posted,
    sent,
    nonces,
    cache,
    store,
    alert,
    tick: () => runDailyPost(deps),
    later: (hours: number) => {
      now = new Date(now.getTime() + hours * HOUR);
    },
  };
}

describe('dailyPostContent', () => {
  it('has each event, its Pacific date and the link, and no names', () => {
    const text = dailyPostContent(
      [sample(), sample({ id: '2', title: 'Sample hike' })],
      LINK,
    );
    expect(text).toBe(
      [
        'New events are looking for a co-host:',
        '• **Sample noodle night**, Sat, Jan 9',
        '• **Sample hike**, Sat, Jan 9',
        `See what is open and volunteer: <${LINK}>`,
      ].join('\n'),
    );
    expect(text).not.toContain('Sample Host');
    expect(dailyPostContent([sample()], LINK)).toMatch(/^A new event is/);
  });

  it('escapes Markdown and mentions, and keeps each title on one line', () => {
    const text = dailyPostContent(
      [sample({ title: '**Free**\n# [x](http://e) @everyone <@&12345>' })],
      LINK,
    );
    expect(text).toContain('\\*\\*Free\\*\\*');
    expect(text).toContain('\\[x]');
    expect(text).not.toMatch(/@everyone|<@&\d/);
    expect(text.split('\n')).toHaveLength(3);
  });

  const lineOf = (title: string) =>
    dailyPostContent([sample({ title })], LINK).split('\n')[1];

  it.each([
    ['a link', 'Free at https://example.org/x', /:\/\//],
    ['a link in capitals', 'HTTPS://example.org', /:\/\//],
    ['a masked link', '[Free](http://example.org)', /:\/\//],
    ['an invite as a link', 'https://discord.gg/abc', /:\/\/|\.gg/],
    ['two links', 'http://a.example https://b.example', /:\/\//],
    ['a link in angle brackets', '<https://example.org>', /<(?!\u200b)/],
    ['a channel', 'In <#123456789012345678>', /<(?!\u200b)/],
    ['a time', 'At <t:1700000000:R>', /<(?!\u200b)/],
    ['an emoji code', '<:sample:123456789012345678>', /<(?!\u200b)/],
    ['an invite', 'Join discord.gg/abc', /\.gg/],
    ['an invite in capitals', 'Join DISCORD.GG/abc', /\.GG/],
    ['the long invite', 'discord.com/invite/abc', /\.com/],
  ])('makes %s in a title plain text', (_, title, live) => {
    expect(title).toMatch(live);
    expect(lineOf(title)).not.toMatch(live);
  });

  it('keeps an ordinary title as it is, and its own link working', () => {
    const title = 'Sample tea vs. coffee, 6.30 p.m. and/or later: 1.5 hours';
    expect(lineOf(title)).toBe(`• **${title}**, Sat, Jan 9`);
    expect(dailyPostContent([sample()], LINK)).toContain(`<${LINK}>`);
  });

  it('cuts a title at 100 characters, never inside an emoji', () => {
    const x = (n: number) => 'x'.repeat(n);
    expect(lineOf(x(101))).toBe(`• **${x(100)}**, Sat, Jan 9`);
    expect(lineOf(`${x(98)}🍜y`)).toContain(`${x(98)}🍜**`);
    expect(lineOf(`${x(99)}🍜`)).toContain(`${x(99)}**`);
    // One family emoji is several joined ones.
    expect(lineOf(`${x(95)}👨\u200d👩\u200d👧`)).toContain(`${x(95)}**`);
  });

  it('cuts a long list with the number left out', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => sample({ id: String(i) }));
    expect(dailyPostContent(many(10), LINK)).not.toContain('more');
    expect(dailyPostContent(many(13), LINK)).toContain('\nand 3 more\n');
  });

  it('fits in one Discord message whatever the titles are, and counts what it cut', () => {
    const text = dailyPostContent(
      Array.from({ length: 30 }, () => sample({ title: '*@_'.repeat(100) })),
      LINK,
    );
    expect(text.length).toBeLessThanOrEqual(2000);
    const shown = text.split('\n').filter((l) => l.startsWith('•')).length;
    expect(shown).toBeGreaterThan(0);
    expect(text).toContain(`and ${30 - shown} more`);
  });
});

describe('runDailyPost', () => {
  it('posts once a day, and each event once ever', async () => {
    const t = setup([{ id: '1', hoursAgo: 3 }]);
    expect(await t.tick()).toBe(1);
    expect(t.sent).toHaveLength(1);
    // Opened after today's post: tomorrow's.
    t.rows.push({ id: '2', at: new Date(NOON.getTime() + HOUR) });
    t.later(2);
    expect(await t.tick()).toBe(0);
    t.later(22);
    expect(await t.tick()).toBe(1);
    expect(t.sent[1]).toContain('Sample 2');
    expect(t.sent[1]).not.toContain('Sample 1');
    expect(t.cache.values.size).toBe(0);
  });

  it('one Pacific day has one post, also when the UTC day changes in between', async () => {
    const t = setup([{ id: '1', hoursAgo: 3 }]);
    t.later(3); // 3 PM Pacific, 23:00 UTC
    expect(await t.tick()).toBe(1);
    t.rows.push({ id: '2', at: new Date(NOON.getTime() + 4 * HOUR) });
    t.later(3); // 6 PM Pacific, 02:00 UTC the next day
    expect(await t.tick()).toBe(0);
    expect(t.sent).toHaveLength(1);
    t.later(16); // 10 AM Pacific the next morning
    expect(await t.tick()).toBe(1);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]).toContain('Sample 2');
    expect(t.nonces).toEqual(['cohost-2026-12-23', 'cohost-2026-12-24']);
  });

  it.each(['openAmong', 'channel'] as const)(
    'claims and posts nothing when it is switched Off during %s',
    async (during) => {
      let on = true;
      const send = vi.fn(async () => undefined);
      const t = setup([{ id: '1', hoursAgo: 3 }], {
        active: async () => on,
        openAmong: async () => {
          on = during !== 'openAmong';
          return [sample()];
        },
        channel: async () => {
          on = false;
          return send;
        },
      });
      expect(await t.tick()).toBe(0);
      expect(t.store.claimPost).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(t.cache.values.size).toBe(0);
    },
  );

  it('claims nothing when the switch cannot be read the second time', async () => {
    const active = vi.fn(async () => true);
    active.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('db'));
    const t = setup([{ id: '1', hoursAgo: 3 }], { active });
    await expect(t.tick()).rejects.toThrow('db');
    expect(t.store.claimPost).not.toHaveBeenCalled();
    expect(t.sent).toEqual([]);
  });

  it('a Redis that never answers is a failed tick', async () => {
    vi.useFakeTimers();
    try {
      const t = setup([{ id: '1', hoursAgo: 3 }]);
      vi.spyOn(t.cache, 'exclusive_set').mockReturnValue(
        new Promise(() => undefined),
      );
      const failed = expect(t.tick()).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(LEASE_WAIT_MS);
      await failed;
      expect(t.sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names each post for its Pacific day, so Discord drops a repeated send', async () => {
    const t = setup([{ id: '1', hoursAgo: 3 }]);
    await t.tick();
    expect(t.nonces).toEqual(['cohost-2026-12-23']);
    // Discord's limit.
    expect(t.nonces[0].length).toBeLessThanOrEqual(25);
  });

  it('posts nothing on a day without new events, and looks once', async () => {
    const t = setup([]);
    expect(await t.tick()).toBe(0);
    expect(await t.tick()).toBe(0);
    expect(t.sent).toEqual([]);
    expect(t.store.openedBetween).toHaveBeenCalledTimes(1);
  });

  it('the first time, looks at most 24 hours back', async () => {
    const t = setup([
      { id: '1', hoursAgo: 23.9 },
      { id: '2', hoursAgo: 24 },
      { id: '3', hoursAgo: 24 * 30 },
    ]);
    expect(await t.tick()).toBe(1);
    expect(t.sent[0]).toContain('Sample 1');
  });

  it('after a weekend without the bot, posts what opened since the last post', async () => {
    const t = setup([{ id: '1', hoursAgo: 50 }]);
    const seenUntil = new Date(NOON.getTime() - 71 * HOUR);
    t.days.push({
      day: '2026-12-20',
      seenUntil,
      at: seenUntil,
      settled: true,
    });
    expect(await t.tick()).toBe(1);
  });

  it('after weeks away, looks at most 3 days back', async () => {
    const t = setup([
      { id: '1', hoursAgo: 71 },
      { id: '2', hoursAgo: 73 },
    ]);
    t.days.push({
      day: '2026-11-20',
      seenUntil: new Date(0),
      at: new Date(0),
      settled: true,
    });
    expect(await t.tick()).toBe(1);
    expect(t.sent[0]).toContain('Sample 1');
  });

  it('at first launch, keeps its starting point while the channel cannot be used', async () => {
    let usable = false;
    const sent: string[] = [];
    const t = setup([{ id: '1', hoursAgo: 3 }], {
      channel: async () => {
        if (!usable) {
          throw new Error('no access');
        }
        return async (content) => sent.push(content);
      },
    });
    await expect(t.tick()).rejects.toThrow('no access');
    // The next day the event is more than 24 hours old, and still found.
    t.later(22);
    await expect(t.tick()).rejects.toThrow('no access');
    t.later(24);
    usable = true;
    expect(await t.tick()).toBe(1);
    expect(sent[0]).toContain('Sample 1');
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('on a quiet day a channel it cannot use is no failure', async () => {
    const channel = vi.fn(async () => {
      throw new Error('no access');
    });
    const t = setup([], { channel });
    expect(await t.tick()).toBe(0);
    expect(channel).not.toHaveBeenCalled();
    expect(t.days.at(-1)?.day).toBe('2026-12-23');
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('leaves an event opened minutes ago for the next post, and does not lose it', async () => {
    const t = setup([{ id: '1', hoursAgo: 0.1 }]);
    expect(await t.tick()).toBe(0);
    t.later(24);
    expect(await t.tick()).toBe(1);
  });

  it('leaves out events that are not open any more', async () => {
    const t = setup([{ id: '1', hoursAgo: 3 }], { openAmong: async () => [] });
    expect(await t.tick()).toBe(0);
    expect(t.sent).toEqual([]);
    expect(t.posted.size).toBe(0);
  });

  it('a restart between the claim and the send never posts twice', async () => {
    const t = setup([{ id: '1', hoursAgo: 3 }]);
    // What the process that died left behind.
    await t.store.claimPost('2026-12-23', NOON, ['1']);
    expect(await t.tick()).toBe(0);
    expect(t.alert).not.toHaveBeenCalled();
    t.later(24);
    expect(await t.tick()).toBe(0);
    expect(t.sent).toEqual([]);
  });

  it('posts nothing when another process claims the day first', async () => {
    const t = setup([{ id: '1', hoursAgo: 3 }]);
    t.store.claimPost.mockResolvedValue([]);
    expect(await t.tick()).toBe(0);
    expect(t.sent).toEqual([]);
  });

  it('a send that fails is alerted and not tried again', async () => {
    const send = vi.fn(async () => {
      throw new Error('secret detail');
    });
    const t = setup([{ id: '1', hoursAgo: 3 }], { channel: async () => send });
    await t.tick();
    await t.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.alert.mock.calls)).not.toContain('secret');
    // Also true when the message arrived and only Discord's answer was lost.
    expect(JSON.stringify(t.alert.mock.calls)).toContain(
      'The bot has no confirmation of the post in #cohost-finder. Please check the channel',
    );
    // Settled: the next ticks say nothing more.
    t.later(1);
    await t.tick();
    expect(t.alert).toHaveBeenCalledTimes(1);
  });

  const down = async () => async () => {
    throw new Error('discord down');
  };
  const GRACE_HOURS = ALERT_AFTER_MS / HOUR;

  it.each([
    ['is not delivered', async () => false],
    ['answers nothing', async () => undefined],
    [
      'fails',
      async () => {
        throw new Error('alerts down');
      },
    ],
  ])(
    'an alert that %s is sent again until it arrives, the post never',
    async (_how, broken) => {
      const send = vi.fn(await down());
      const t = setup([{ id: '1', hoursAgo: 3 }], {
        channel: async () => send,
      });
      t.alert.mockImplementation(broken);
      expect(await t.tick()).toBe(1);
      expect(t.alert).toHaveBeenCalledTimes(1);
      t.later(GRACE_HOURS);
      await t.tick();
      expect(t.alert).toHaveBeenCalledTimes(2);
      t.alert.mockResolvedValue(true);
      await t.tick();
      expect(t.alert).toHaveBeenCalledTimes(3);
      await t.tick();
      t.later(24);
      await t.tick();
      expect(t.alert).toHaveBeenCalledTimes(3);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('alerts about a day whose process died after the claim, once, naming the day', async () => {
    const t = setup([]);
    await t.store.claimPost('2026-12-23', NOON, ['1']);
    // It may still be sending.
    t.later(GRACE_HOURS - 0.01);
    await t.tick();
    expect(t.alert).not.toHaveBeenCalled();
    t.later(0.01);
    await t.tick();
    await t.tick();
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.alert.mock.calls[0][0].title).toBe(
      'The co-host post of Wed, Dec 23 may not have gone out',
    );
    expect(t.sent).toEqual([]);
  });

  it('alerts the next day too, and still posts what is new', async () => {
    const t = setup([{ id: '2', hoursAgo: -5 }]);
    await t.store.claimPost('2026-12-23', NOON, ['1']);
    t.later(24);
    expect(await t.tick()).toBe(1);
    expect(t.alert.mock.calls.map(([entry]) => entry.title)).toEqual([
      'The co-host post of Wed, Dec 23 may not have gone out',
    ]);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('Sample 2');
  });

  it('alerts when the claim was saved but its answer was lost', async () => {
    const t = setup([{ id: '1', hoursAgo: 3 }]);
    const claim = t.store.claimPost.getMockImplementation();
    t.store.claimPost.mockImplementationOnce(async (...args) => {
      await claim?.(...args);
      throw new Error('connection lost');
    });
    await expect(t.tick()).rejects.toThrow('connection lost');
    t.later(GRACE_HOURS);
    expect(await t.tick()).toBe(0);
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.sent).toEqual([]);
  });

  it('two processes at once send one alert', async () => {
    const t = setup([]);
    await t.store.claimPost('2026-12-23', NOON, ['1']);
    t.later(1);
    await Promise.all([t.tick(), t.tick()]);
    expect(t.alert).toHaveBeenCalledTimes(1);
  });

  it('a slow send that arrives is no reason to alert', async () => {
    let arrive: () => void = () => undefined;
    const t = setup([{ id: '1', hoursAgo: 3 }], {
      channel: async () => () =>
        new Promise<void>((resolve) => {
          arrive = resolve;
        }),
    });
    const slow = t.tick();
    await vi.waitFor(() => expect(t.days.at(-1)?.day).toBe('2026-12-23'));
    await vi.waitFor(() => expect(t.posted.size).toBe(1));
    // Its lease has run out, and another process looks.
    t.cache.values.clear();
    t.later(0.1);
    await t.tick();
    arrive();
    expect(await slow).toBe(1);
    t.later(24);
    await t.tick();
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('a post that arrived counts, also when that could not be saved', async () => {
    const t = setup([{ id: '1', hoursAgo: 3 }]);
    t.store.settlePost.mockRejectedValueOnce(new Error('db down'));
    expect(await t.tick()).toBe(1);
    expect(t.sent).toHaveLength(1);
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('an alert that fails too does not fail the tick', async () => {
    const alert = vi.fn(async () => {
      throw new Error('alerts down');
    });
    const t = setup([{ id: '1', hoursAgo: 3 }], {
      channel: async () => async () => {
        throw new Error('discord down');
      },
      alert,
    });
    expect(await t.tick()).toBe(1);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the channel cannot be used', 'channel'],
    ['the events cannot be read', 'openAmong'],
  ] as const)('claims nothing when %s, so it tries again', async (_, dep) => {
    const t = setup([{ id: '1', hoursAgo: 3 }], {
      [dep]: async () => {
        throw new Error('down');
      },
    });
    await expect(t.tick()).rejects.toThrow('down');
    expect(t.store.claimPost).not.toHaveBeenCalled();
    expect(t.days.map((d) => d.day)).not.toContain('2026-12-23');
    expect(t.cache.values.size).toBe(0);
  });

  it('does nothing before 10 AM, without the flag, or without the lease', async () => {
    const opened = [{ id: '1', hoursAgo: 3 }];
    const early = setup(opened, {
      now: () => new Date('2026-12-23T17:59:00Z'),
    });
    const off = setup(opened, { active: async () => false });
    const leased = setup(opened);
    await leased.cache.set(DAILY_POST_LEASE_KEY, 'someone-else');
    for (const t of [early, off, leased]) {
      // eslint-disable-next-line no-await-in-loop -- three separate setups
      expect(await t.tick()).toBe(0);
      expect(t.sent).toEqual([]);
      // No day is recorded, so none of this counts as a post.
      expect(t.days).toEqual([]);
    }
  });
});

describe('startDailyPost', () => {
  const options = () => ({
    env: { DATABASE_URL: 'postgres://x' },
    setIntervalFn: vi.fn() as never,
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
  });

  it('never starts without a channel', () => {
    const makeDeps = vi.fn();
    const given = options();
    startDailyPost({} as never, undefined, makeDeps, given);
    expect(makeDeps).not.toHaveBeenCalled();
    expect(given.setIntervalFn).not.toHaveBeenCalled();
  });

  it('starts with one, for that channel', () => {
    const makeDeps = vi.fn((_id: string): DailyPostDeps => {
      throw new Error('no deps');
    });
    startDailyPost({} as never, '1'.repeat(19), makeDeps, options());
    expect(makeDeps).toHaveBeenCalledWith('1'.repeat(19));
  });
});
