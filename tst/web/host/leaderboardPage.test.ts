import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { LeaderboardDeps } from '../../../src/lib/leaderboard/leaderboard.js';
import {
  LeaderboardEvent,
  Medal,
  Standing,
} from '../../../src/lib/leaderboard/standings.js';
import { LeaderboardStore } from '../../../src/lib/repositories/postgresLeaderboardRepository.js';
import { SnapshotRun } from '../../../src/lib/repositories/postgresSnapshotRepository.js';
import { createHostRouter } from '../../../src/web/host/hostRouter.js';
import {
  leaderboardMonth,
  registerLeaderboardPage,
  shortList,
} from '../../../src/web/host/leaderboardPage.js';
import {
  leaderboardMin,
  leaderboardYear,
} from '../../../src/web/host/leaderboardYear.js';
import { clientFor, listen } from '../../setup/loopbackServer.js';
import {
  DISCORD_USER,
  closeServers,
  makeHostDeps,
  signInWithMeetup,
} from './hostHarness.js';

afterEach(closeServers);

// Tuesday 2026-11-17, 10:00 Pacific.
const NOW = new Date('2026-11-17T18:00:00Z');
const HOSTILE = '<script>alert(1)</script>"><img src=x>';

let seq = 0;
/** An event on a Pacific day. */
const ev = (
  day: string,
  hostIds: string[],
  title = 'Games',
): LeaderboardEvent => {
  seq += 1;
  return { id: String(seq), title, status: 'PAST', hostIds, day };
};

/** The table's rows as [place, host, events], tags stripped. */
const rowsOf = (text: string): string[][] => {
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(text)?.[1] ?? '';
  return [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((row) =>
    ['Place', 'Host', 'Events'].map((label) =>
      (
        new RegExp(`data-label="${label}">([\\s\\S]*?)</td>`).exec(
          row[1],
        )?.[1] ?? ''
      )
        .replace(/<[^>]*>/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    ),
  );
};

const RUN: SnapshotRun = {
  id: 1,
  trigger: 'job',
  kind: 'incremental',
  startedAt: new Date('2026-11-17T08:00:00Z'),
  finishedAt: new Date('2026-11-17T09:00:00Z'),
  listedAt: new Date('2026-11-17T08:05:00Z'),
  eventsListed: 1,
  eventsFetched: 1,
  rsvpsStored: 1,
  failed: 0,
  requests: 1,
  lastError: undefined,
};

function fakeStore(
  events: LeaderboardEvent[],
  names: Record<string, string>,
): LeaderboardStore & {
  stored: Medal[];
  months: Set<string>;
  mocks: Record<'hostedEvents' | 'award', ReturnType<typeof vi.fn>>;
} {
  const stored: Medal[] = [];
  const months = new Set<string>();
  const mocks = {
    hostedEvents: vi.fn(async () => events),
    award: vi.fn(async (list: Parameters<LeaderboardStore['award']>[0]) => {
      list.forEach(({ month, medals }) => {
        if (!months.has(month)) {
          months.add(month);
          stored.push(...medals);
        }
      });
    }),
  };
  return {
    stored,
    months,
    mocks,
    hostedEvents: mocks.hostedEvents,
    hostNames: vi.fn(async () => new Map(Object.entries(names))),
    medals: vi.fn(async () => [...stored]),
    awardedMonths: vi.fn(async () => new Set(months)),
    award: mocks.award,
  };
}

async function app(
  store: LeaderboardStore,
  overrides: Partial<LeaderboardDeps> = {},
  resolve?: HostResolution,
) {
  const { deps } = makeHostDeps({
    ...(resolve ? { resolve: vi.fn().mockResolvedValue(resolve) } : {}),
    pages: (router) =>
      registerLeaderboardPage(router, {
        store: async () => store,
        snapshot: async () => ({
          hasFinishedFull: async () => true,
          lastFinishedRun: async () => RUN,
          lastCompleteListing: async () => RUN.listedAt,
        }),
        now: () => NOW,
        ...overrides,
      }),
  });
  const server = await listen(express().use('/host', createHostRouter(deps)));
  const req = clientFor(server);
  return { req, sid: await signInWithMeetup(req) };
}

const EVENTS = [
  // October: 1 hosts 3 (one co-hosted with 2), 2 hosts 3, 3 hosts 1.
  {
    ...ev('2026-10-02', ['1', '2']),
    place: { latE2: 4761, lonE2: -12233, city: 'Seattle' },
  },
  {
    ...ev('2026-10-03', ['1']),
    place: { latE2: 4761, lonE2: -12233, city: HOSTILE },
  },
  ev('2026-10-04', ['1']),
  ev('2026-10-09', ['2']),
  ev('2026-10-16', ['2']),
  ev('2026-10-20', ['3']),
  ev('2026-10-21', ['3'], 'Hike (cancelled)'),
  // November so far: 4242 (the signed-in host) on three days in a row.
  ev('2026-11-14', ['4242']),
  ev('2026-11-15', ['4242']),
  ev('2026-11-16', ['4242', '1']),
];
const NAMES = { '1': 'Bea', '2': HOSTILE, '3': 'Cy', '4242': 'Ann' };

describe('host leaderboard', () => {
  it('shows this month so far, with no medals, streaks with text alternatives, and the tab', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store);
    const res = await req.get('/host/leaderboard').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/host/leaderboard" aria-current="page"');
    expect(res.text).toContain('November 2026');
    expect(res.text).toContain('Standings so far');
    expect(res.text).toContain(
      '<strong><a href="/host/hosts/4242"><bdi>Ann</bdi></a></strong>',
    );
    expect(res.text).toContain('<a href="/host/hosts/1"><bdi>Bea</bdi></a>');
    // 💎 weekly first (the prestige streak), then 🔥 daily.
    const weekly = res.text.search(
      /aria-label="Weekly hosting streak: 2 weeks"[^>]*>\s*💎/,
    );
    const daily = res.text.search(
      /aria-label="Daily hosting streak: 3 days"[^>]*>\s*🔥/,
    );
    expect(weekly).toBeGreaterThan(0);
    expect(daily).toBeGreaterThan(weekly);
    expect(res.text).not.toContain('Gold medal, November');
    // The best streak shows in the month view too, not only on hover.
    expect(res.text).toContain('Best: 1 week in a row, 3 days in a row');
    // Every closed month was awarded on the way, October's medals stored.
    expect(store.months).toEqual(new Set(['2026-10']));
  });

  it('a closed month shows final standings with shared places and stored medals, escaped', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store);
    const res = await req
      .get('/host/leaderboard?month=2026-10')
      .set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Final standings');
    expect(res.text.match(/Gold medal, October 2026/g)).toHaveLength(4); // 2 × (aria-label + title)
    expect(res.text).toContain('Bronze medal, October 2026');
    expect(res.text).not.toContain('Silver medal, October 2026');
    expect(res.text).not.toContain('<script>alert');
    expect(res.text).toContain('&lt;script&gt;');
    expect(store.stored.map((m) => [m.memberId, m.place])).toEqual([
      ['1', 1],
      ['2', 1],
      ['3', 3],
    ]);
  });

  it('an awarded month shows the stored medalists as awarded, then the rest live', async () => {
    const store = fakeStore(EVENTS, NAMES);
    // Awarded off an earlier listing: Cy won with 9; corrections since.
    store.months.add('2026-10');
    store.stored.push({ month: '2026-10', memberId: '3', place: 1, events: 9 });
    const { req, sid } = await app(store);
    const res = await req
      .get('/host/leaderboard?month=2026-10')
      .set('Cookie', sid);
    expect(store.mocks.award).not.toHaveBeenCalled();
    expect(rowsOf(res.text)).toEqual([
      ['1', 'Cy', '9'],
      // Tied live on 3: listed by name ("<" sorts before "B").
      [
        '2',
        '&lt;script&gt;alert(1)&lt;/script&gt;&quot;&gt;&lt;img src=x&gt;',
        '3',
      ],
      ['2', 'Bea', '3'],
    ]);
    expect(res.text.match(/Gold medal, October 2026/g)).toHaveLength(2);
    expect(res.text).toContain('are kept');
  });

  it('a closed month not yet awarded says why, accurately', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store, {
      snapshot: async () => ({
        hasFinishedFull: async () => true,
        lastFinishedRun: async () => RUN,
        // The latest listing was short: nothing is awarded off it.
        lastCompleteListing: async () => undefined,
      }),
    });
    const res = await req
      .get('/host/leaderboard?month=2026-10')
      .set('Cookie', sid);
    expect(store.mocks.award).not.toHaveBeenCalled();
    expect(res.text).toContain('complete update from');
    expect(res.text).not.toContain('<th>Medal</th>');

    const failing = fakeStore(EVENTS, NAMES);
    failing.award = vi.fn().mockRejectedValue(new Error('lock timeout'));
    const two = await app(failing);
    const again = await two.req
      .get('/host/leaderboard?month=2026-10')
      .set('Cookie', two.sid);
    expect(again.text).toContain('could not be awarded just now');
  });

  it('ignores a garbage or repeated ?month= and needs a signed-in host', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store);
    for (const q of [
      'month=2026-10&month=2026-09',
      'month=%3Cx%3E',
      'month[a]=1',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req.get(`/host/leaderboard?${q}`).set('Cookie', sid);
      expect(res.status).toBe(200);
      expect(res.text).toContain('November 2026');
    }
    const anonymous = await req.get('/host/leaderboard');
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.location).toContain('/host/login');
  });

  it('the Hall of fame ranks lifetime events with medal tallies and best streaks', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store);
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain(
      '<strong aria-current="page">Hall of fame</strong>',
    );
    expect(res.text).toContain('4 hosts, 9 events.');
    expect(res.text).toContain('1 gold medal');
    expect(res.text).toContain('Best: 2 weeks in a row, 3 days in a row');
    // The hostile name (2) and Ann tie on 3 lifetime events: one place.
    expect(rowsOf(res.text).map((r) => [r[0], r[2]])).toEqual([
      ['1', '4'],
      ['2', '3'],
      ['2', '3'],
      ['4', '1'],
    ]);
  });

  it('an out-of-range month falls back to this month', () => {
    expect(leaderboardMonth('2026-12', '2026-01', '2026-11')).toBe('2026-11');
    expect(leaderboardMonth('2025-12', '2026-01', '2026-11')).toBe('2026-11');
    expect(leaderboardMonth('2026-13', '2026-01', '2026-11')).toBe('2026-11');
    expect(leaderboardMonth('2026-03', '2026-01', '2026-11')).toBe('2026-03');
  });

  it('says the leaderboard is being built before the first full pull, reading nothing else', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store, {
      snapshot: async () => ({
        hasFinishedFull: async () => false,
        lastFinishedRun: async () => undefined,
        lastCompleteListing: async () => undefined,
      }),
    });
    const res = await req.get('/host/leaderboard').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('still being built');
    expect(store.mocks.hostedEvents).not.toHaveBeenCalled();
  });

  it('a snapshot read failure is a 503 page; an award failure still shows the page', async () => {
    const broken = fakeStore(EVENTS, NAMES);
    broken.hostedEvents = vi.fn().mockRejectedValue(new Error('db down'));
    const one = await app(broken);
    const res = await one.req.get('/host/leaderboard').set('Cookie', one.sid);
    expect(res.status).toBe(503);

    const store = fakeStore(EVENTS, NAMES);
    store.award = vi.fn().mockRejectedValue(new Error('lock timeout'));
    const two = await app(store);
    const ok = await two.req
      .get('/host/leaderboard?month=2026-10')
      .set('Cookie', two.sid);
    expect(ok.status).toBe(200);
    expect(ok.text).not.toContain('Gold medal');
  });

  it('waits at most the award budget for a slow first backfill', async () => {
    const store = fakeStore(EVENTS, NAMES);
    let finish: () => void = () => {};
    store.award = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { req, sid } = await app(store, { awardBudgetMs: 20 });
    const res = await req.get('/host/leaderboard').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Standings so far');
    finish();
  });

  it('shows the standings without medals when medals cannot be read', async () => {
    for (const fail of ['awardedMonths', 'medals'] as const) {
      const store = fakeStore(EVENTS, NAMES);
      store[fail] = vi.fn().mockRejectedValue(new Error('db down'));
      // eslint-disable-next-line no-await-in-loop -- two cases in turn
      const { req, sid } = await app(store);
      // eslint-disable-next-line no-await-in-loop
      const res = await req
        .get('/host/leaderboard?month=2026-10')
        .set('Cookie', sid);
      expect(res.status).toBe(200);
      expect(res.text).toContain('Medals cannot be loaded right now');
      expect(res.text).toContain('<bdi>Bea</bdi>');
      expect(res.text).not.toContain('Gold medal');
    }
  });

  it('is not shown to a member who never hosted', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(
      store,
      {},
      {
        kind: 'member',
        meetupMemberId: '4242',
        discordUserId: DISCORD_USER.id,
      },
    );
    const home = await req.get('/host/wrapped').set('Cookie', sid);
    expect(home.text).not.toContain('href="/host/leaderboard"');
    const res = await req.get('/host/leaderboard').set('Cookie', sid);
    expect(res.status).toBe(403);
    expect(store.mocks.hostedEvents).not.toHaveBeenCalled();
  });

  it('the Hall of fame draws a map from our own Leaflet, with OSM tiles allowed on that page only', async () => {
    const seattle = { latE2: 4761, lonE2: -12233, city: HOSTILE };
    const events = [
      // 3 events from 3 hosts: drawn and named (escaped).
      { ...ev('2026-10-02', ['1']), place: seattle },
      { ...ev('2026-10-03', ['3']), place: seattle },
      { ...ev('2026-10-04', ['2']), place: seattle },
      // Before the venue fields: not collected yet.
      ev('2026-10-05', ['2']),
    ];
    const store = fakeStore(events, NAMES);
    const { req, sid } = await app(store);
    const all = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    expect(all.text).toContain(
      'data-map-cells="[[47.61,-122.33,1,&quot;up to 5 events&quot;]]"',
    );
    expect(all.text).toMatch(
      /<script nonce="[^"]+" src="\/host\/assets\/leaflet\.js\?v=1\.9\.4"><\/script>/,
    );
    expect(all.text).toMatch(
      /<link rel="stylesheet" href="\/host\/assets\/leaflet\.css\?v=1\.9\.4" nonce="[^"]+" \/>/,
    );
    // The city list says the same for no-JS and screen readers; escaped.
    expect(all.text).toContain(
      '<li><bdi>&lt;script&gt;alert(1)&lt;/script&gt;&quot;&gt;&lt;img src=x&gt;</bdi>: up to 5 events</li>',
    );
    expect(all.text).toContain(
      'Venue data for up to 5 events is still being collected.',
    );
    expect(all.text).toContain('role="region"');
    const csp = String(all.headers['content-security-policy']);
    // The host CSP (Meetup photos, same-origin fetch) plus the tile host.
    expect(csp).toContain(
      "img-src 'self' https://secure.meetupstatic.com https://tile.openstreetmap.org;",
    );
    expect(csp).toContain("connect-src 'self';");
    expect(csp).toMatch(/script-src 'nonce-[^']+';/);

    const month = await req.get('/host/leaderboard').set('Cookie', sid);
    expect(String(month.headers['content-security-policy'])).not.toContain(
      'tile.openstreetmap.org',
    );
    expect(month.text).not.toContain('leaflet.js');
  });

  it('Smallville: one host’s small home area is neither drawn nor named on the Hall of fame', async () => {
    const seattle = { latE2: 4761, lonE2: -12233, city: 'Seattle' };
    const smallville = { latE2: 4790, lonE2: -12250, city: 'Smallville' };
    const events = [
      { ...ev('2026-10-02', ['1']), place: seattle },
      { ...ev('2026-10-03', ['2']), place: seattle },
      { ...ev('2026-10-04', ['3']), place: seattle },
      // Host 9 hosts twice at home.
      { ...ev('2026-10-05', ['9']), place: smallville },
      { ...ev('2026-10-06', ['9']), place: smallville },
    ];
    const store = fakeStore(events, NAMES);
    const { req, sid } = await app(store);
    const all = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    expect(all.text).toContain(
      'data-map-cells="[[47.61,-122.33,1,&quot;up to 5 events&quot;]]"',
    );
    expect(all.text).not.toContain('47.9');
    expect(all.text).not.toContain('Smallville');
    expect(all.text).toContain(
      '<li>Elsewhere or unknown area: up to 5 events</li>',
    );
    expect(all.text).toContain(
      'Areas with fewer than 3 events, or mostly one host’s, are not drawn; their events are counted above.',
    );
  });

  it('serves Leaflet’s two files with their types, and nothing else under assets', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store);
    const js = await req
      .get('/host/assets/leaflet.js?v=1.9.4')
      .set('Cookie', sid)
      .set('Accept-Encoding', 'gzip');
    expect(js.status).toBe(200);
    expect(String(js.headers['content-type'])).toContain('text/javascript');
    expect(js.headers['content-encoding']).toBe('gzip');
    expect(String(js.headers['cache-control'])).toContain('immutable');
    expect(String(js.headers.vary)).toContain('Accept-Encoding');
    const plain = await req
      .get('/host/assets/leaflet.js')
      .set('Cookie', sid)
      .set('Accept-Encoding', 'identity');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.text).toContain('Leaflet');
    const css = await req.get('/host/assets/leaflet.css').set('Cookie', sid);
    expect(css.status).toBe(200);
    expect(String(css.headers['content-type'])).toContain('text/css');
    for (const name of ['leaflet.js.map', '..%2Fpackage.json', 'x.css']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req.get(`/host/assets/${name}`).set('Cookie', sid);
      expect(res.status).toBe(404);
    }
    const anonymous = await req.get('/host/assets/leaflet.js');
    expect(anonymous.status).toBe(302);
  });

  it('Layout 2: the lifetime table, then nine award boards, then the map, then the archive', async () => {
    const withAttendance = EVENTS.map((e, n) => ({ ...e, attendance: 5 + n }));
    const store = fakeStore(withAttendance, NAMES);
    const { req, sid } = await app(store);
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    expect(res.status).toBe(200);
    const at = (text: string) => res.text.indexOf(text);
    expect(at('Every host, by events hosted')).toBeGreaterThan(0);
    expect(at('<h2>All-time awards</h2>')).toBeGreaterThan(
      at('Every host, by events hosted'),
    );
    expect(at("<h2>Where we've hosted</h2>")).toBeGreaterThan(
      at('<h2>All-time awards</h2>'),
    );
    expect(at('<h2>Archive</h2>')).toBeGreaterThan(
      at("<h2>Where we've hosted</h2>"),
    );
    const boards = res.text.slice(
      at('<h2>All-time awards</h2>'),
      at("<h2>Where we've hosted</h2>"),
    );
    expect(boards.match(/<details class="ui-collapsible"/g)).toHaveLength(9);
    for (const title of [
      'Most attendees hosted',
      'Longest weekly streak',
      'Longest daily streak',
      'Most gold medals',
      'Most medals',
      'Most events in one month',
      'Biggest single event',
      'Widest variety',
      'Most months active',
    ]) {
      expect(boards).toContain(title);
    }
    // Emoji with words; names link to profiles; titles escaped.
    expect(boards).toContain('aria-label="Weekly streak"');
    expect(boards).toContain('aria-label="Daily streak"');
    expect(boards).toContain('href="/host/hosts/1"');
    expect(boards).not.toContain('<script>alert');
  });

  it('attendance boards leave out events without attendance data and say so', async () => {
    const events = [
      { ...ev('2026-10-02', ['1']), attendance: 12 },
      { ...ev('2026-10-03', ['2']), attendance: undefined },
    ];
    const store = fakeStore(events, NAMES);
    const { req, sid } = await app(store);
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    expect(res.text).toContain('1 event without attendance data is left out.');
    expect(res.text).toContain('12 attendees');
  });

  it('a mass tie stops at 25 rows: "and N more tied at 1st"', async () => {
    const events = Array.from({ length: 30 }, (_, n) => ({
      ...ev('2026-10-02', [String(1000 + n)]),
      attendance: 5,
    }));
    const store = fakeStore(events, NAMES);
    const { req, sid } = await app(store);
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    expect(res.text).toContain('and 5 more tied at 1st');
    expect(res.text).toContain('30 tied at 5 attendees');
  });

  it('the archive lists each closed month’s medalists exactly as its month page does', async () => {
    const store = fakeStore(EVENTS, NAMES);
    // Awarded off an earlier listing: Cy won with 9 (as the month page shows).
    store.months.add('2026-10');
    store.stored.push({ month: '2026-10', memberId: '3', place: 1, events: 9 });
    const { req, sid } = await app(store);
    const all = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    const archive = all.text.slice(all.text.indexOf('<h2>Archive</h2>'));
    const start = archive.indexOf('href="/host/leaderboard?month=2026-10"');
    const october = archive.slice(start, archive.indexOf('</li>', start));
    expect(october).toContain('href="/host/leaderboard?month=2026-10"');
    expect(october).toContain('Gold medal, October 2026');
    expect(october).toContain('<bdi>Cy</bdi>');
    expect(october).toContain('(9 events)');
    expect(october).not.toContain('Bea');
    const month = await req
      .get('/host/leaderboard?month=2026-10')
      .set('Cookie', sid);
    expect(month.text.match(/Gold medal, October 2026/g)).toHaveLength(2);
    expect(month.text).toContain('<bdi>Cy</bdi>');
  });

  it('the archive says when a closed month is not awarded yet', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store, {
      snapshot: async () => ({
        hasFinishedFull: async () => true,
        lastFinishedRun: async () => RUN,
        lastCompleteListing: async () => undefined,
      }),
    });
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    const archive = res.text.slice(res.text.indexOf('<h2>Archive</h2>'));
    expect(archive).toContain('October 2026');
    expect(archive).toContain('medals not awarded yet');
  });

  it('before any names are collected, the pages say when they will appear', async () => {
    const store = fakeStore(EVENTS, {});
    const { req, sid } = await app(store);
    for (const path of ['/host/leaderboard', '/host/leaderboard?view=all']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req.get(path).set('Cookie', sid);
      expect(res.text).toContain(
        'Missing host names appear after the next daily update from Meetup.',
      );
      expect(res.text).toContain('Unnamed host');
    }
    const named = await app(fakeStore(EVENTS, NAMES));
    const res = await named.req
      .get('/host/leaderboard?view=all')
      .set('Cookie', named.sid);
    expect(res.text).not.toContain('host names appear after');
  });

  it('the Hall of fame table: the short list, a gap row, the viewer marked, and Show all / back', async () => {
    // 20 hosts with 20 down to 1 events; the viewer (4242) is 12th.
    const many: LeaderboardEvent[] = [];
    for (let h = 0; h < 20; h += 1) {
      const id = h === 11 ? '4242' : String(100 + h);
      for (let n = 0; n < 20 - h; n += 1) {
        many.push(ev(`2026-0${1 + (n % 9)}-1${n % 9}`, [id]));
      }
    }
    const store = fakeStore(many, NAMES);
    const { req, sid } = await app(store);
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    const table = res.text.slice(
      res.text.indexOf('Every host, by events hosted'),
      res.text.indexOf('<h2>All-time awards</h2>'),
    );
    // Desktop and phone variants are both in the markup, each where its
    // width needs it; CSS shows one.
    expect(rowsOf(table).map((r) => r[0])).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '',
      '9',
      '10',
      '',
      '11',
      '12',
      '13',
      '14',
      '15',
      '',
      '',
    ]);
    expect(table).toMatch(
      /<tr class="gap-row desktop-only">[\s\S]*?3 hosts not shown \(places 6 to 8\)/,
    );
    // Each width closes with the hosts after its last row.
    expect(table).toMatch(
      /<tr class="gap-row desktop-only">[\s\S]*?and 5 more hosts\s*<\/td>/,
    );
    expect(table).toMatch(
      /<tr class="gap-row phone-only">[\s\S]*?and 7 more hosts\s*<\/td>/,
    );
    // Both widths leave hosts out: the link shows on both.
    expect(table).toContain('<p class="table-toggle">');
    expect(table).toMatch(
      /<tr class="gap-row phone-only">[\s\S]*?5 hosts not shown \(places 6 to 10\)/,
    );
    // 9th, 10th, 14th and 15th are desktop-only; 11th to 13th show on both.
    expect(table.match(/<tr class="desktop-only">/g)).toHaveLength(4);
    expect(table).toMatch(/<tr class="you-row">[\s\S]*?<bdi>Ann<\/bdi>/);
    expect(table).toContain('href="/host/leaderboard?view=all&amp;hosts=all"');
    expect(table).toContain('Show all 20 hosts');
    expect(table).toContain('20 hosts, 210 events.');

    const full = await req
      .get('/host/leaderboard?view=all&hosts=all')
      .set('Cookie', sid);
    const fullTable = full.text.slice(
      full.text.indexOf('Every host, by events hosted'),
      full.text.indexOf('<h2>All-time awards</h2>'),
    );
    expect(rowsOf(fullTable)).toHaveLength(20);
    expect(fullTable).not.toContain('not shown');
    expect(fullTable).toContain('Show the short list');
  });

  it('a viewer 10th: rows only the phone shows are marked phone-only', async () => {
    // 20 hosts with 20 down to 1 events; the viewer (4242) is 10th.
    const many = Array.from({ length: 20 }, (_, h) =>
      Array.from({ length: 20 - h }, () =>
        ev('2026-10-02', [h === 9 ? '4242' : String(100 + h)]),
      ),
    ).flat();
    const { req, sid } = await app(fakeStore(many, NAMES));
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    const table = res.text.slice(
      res.text.indexOf('Every host, by events hosted'),
      res.text.indexOf('<h2>All-time awards</h2>'),
    );
    // Desktop: the top 10. Phone: 1 to 5, a gap, 9th, you, 11th.
    const phoneOnly = [
      ...table.matchAll(/<tr class="phone-only">([\s\S]*?)<\/tr>/g),
    ];
    expect(phoneOnly).toHaveLength(1);
    expect(phoneOnly[0][1]).toMatch(/data-label="Place">11</);
    expect(table.match(/<tr class="desktop-only">/g)).toHaveLength(3);
    expect(table).toMatch(/<tr class="you-row">/);
  });

  it('6 to 10 hosts: only the phone hides anyone, so the link is phone-only', async () => {
    const eight = Array.from({ length: 8 }, (_, h) =>
      Array.from({ length: 8 - h }, () => ev('2026-10-02', [String(100 + h)])),
    ).flat();
    const { req, sid } = await app(fakeStore(eight, NAMES));
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    expect(res.text).toMatch(
      /<p class="table-toggle phone-only">\s*<a href="\/host\/leaderboard\?view=all&amp;hosts=all"\s*>Show all 8 hosts<\/a/,
    );
    expect(res.text).toMatch(
      /<tr class="gap-row phone-only">[\s\S]*?and 3 more hosts/,
    );
    expect(res.text.match(/<tr class="phone-only">/g)).toBeNull();
    const full = await req
      .get('/host/leaderboard?view=all&hosts=all')
      .set('Cookie', sid);
    expect(full.text).toContain('<p class="table-toggle phone-only">');
    expect(full.text).toContain('Show the short list');
  });

  it('a medalist with no counted events is named without a dead profile link', async () => {
    const store = fakeStore(EVENTS, { ...NAMES, '9': 'Dee' });
    // Host 9 won October off an earlier listing; those events were since
    // cancelled, so 9 has no counted events and no profile.
    store.months.add('2026-10');
    store.stored.push({ month: '2026-10', memberId: '9', place: 1, events: 9 });
    const { req, sid } = await app(store);
    const all = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    const boards = all.text.slice(
      all.text.indexOf('<h2>All-time awards</h2>'),
      all.text.indexOf("<h2>Where we've hosted</h2>"),
    );
    const archive = all.text.slice(all.text.indexOf('<h2>Archive</h2>'));
    for (const part of [boards, archive]) {
      expect(part).toContain('<bdi>Dee</bdi>');
      expect(part).not.toContain('href="/host/hosts/9"');
    }
    // Hosts with events still link.
    expect(boards).toContain('href="/host/hosts/1"');
    const month = await req
      .get('/host/leaderboard?month=2026-10')
      .set('Cookie', sid);
    expect(month.text).toContain('<bdi>Dee</bdi>');
    expect(month.text).not.toContain('href="/host/hosts/9"');
  });

  it('?hosts=: only "all" with view=all shows every host; anything else is the short list', async () => {
    // 20 hosts with 20 down to 1 events: distinct places.
    const many = Array.from({ length: 20 }, (_, h) =>
      Array.from({ length: 20 - h }, () => ev('2026-10-02', [String(100 + h)])),
    ).flat();
    const store = fakeStore(many, NAMES);
    const { req, sid } = await app(store);
    const rowsIn = (text: string) =>
      rowsOf(
        text.slice(
          text.indexOf('Every host, by events hosted'),
          text.indexOf('<h2>All-time awards</h2>'),
        ),
      ).length;
    for (const q of ['hosts=everyone', 'hosts=all&hosts=all', 'hosts[x]=all']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req
        .get(`/host/leaderboard?view=all&${q}`)
        .set('Cookie', sid);
      expect(res.status).toBe(200);
      expect(rowsIn(res.text)).toBeLessThan(20);
    }
    const all = await req
      .get('/host/leaderboard?view=all&hosts=all')
      .set('Cookie', sid);
    expect(rowsIn(all.text)).toBe(20);
    // Without view=all it is the month page, unaffected.
    const month = await req
      .get('/host/leaderboard?hosts=all')
      .set('Cookie', sid);
    expect(month.text).toContain('Standings so far');
    expect(month.text).not.toContain('Every host, by events hosted');
  });

  it('no Show all / Show the short list links when the short list already shows everyone', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store);
    const short = await req
      .get('/host/leaderboard?view=all')
      .set('Cookie', sid);
    expect(short.text).not.toContain('Show all');
    const full = await req
      .get('/host/leaderboard?view=all&hosts=all')
      .set('Cookie', sid);
    expect(full.text).not.toContain('Show the short list');
  });

  it('hostile event titles and host names on the boards are escaped', async () => {
    const events = [
      { ...ev('2026-10-02', ['2']), title: HOSTILE, attendance: 40 },
      { ...ev('2026-10-03', ['1']), attendance: 3 },
    ];
    const store = fakeStore(events, NAMES);
    const { req, sid } = await app(store);
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    const boards = res.text.slice(
      res.text.indexOf('<h2>All-time awards</h2>'),
      res.text.indexOf("<h2>Where we've hosted</h2>"),
    );
    expect(boards).not.toContain('<script>alert');
    expect(boards).not.toContain('<img src=x>');
    expect(boards).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    // The attendees board says how co-hosting counts.
    expect(boards).toContain(
      'A co-hosted event counts in full for each of its hosts.',
    );
  });

  it('when medals cannot be loaded, archive months make no per-month claim', async () => {
    const store = fakeStore(EVENTS, NAMES);
    store.awardedMonths = vi.fn().mockRejectedValue(new Error('db down'));
    const { req, sid } = await app(store);
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    const archive = res.text.slice(res.text.indexOf('<h2>Archive</h2>'));
    expect(archive).toContain('Medals cannot be loaded right now.');
    expect(archive).toContain('October 2026');
    expect(archive).not.toContain('medals not awarded yet');
  });

  it('the names note shows when only some hosts are unnamed', async () => {
    const store = fakeStore(EVENTS, { '1': 'Bea', '4242': 'Ann' });
    const { req, sid } = await app(store);
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    expect(res.text).toContain(
      'Missing host names appear after the next daily update from Meetup.',
    );
  });
});

describe('leaderboard by year', () => {
  // Years apart: 1 since 2024, 2 and 4242 new in 2025, 3 new in 2026.
  const YEARS = [
    ev('2024-12-31', ['1']),
    ev('2025-01-01', ['1', '2']),
    ev('2025-05-01', ['2'], 'Hike (cancelled)'),
    ev('2025-05-02', ['3'], '[Open House] Drop in'),
    ev('2025-06-01', ['1', '4242']),
    ev('2025-12-31', ['1', '4242']),
    ev('2026-03-04', ['3', '1']),
    ev('2026-04-05', ['4242']),
  ];
  const get = async (
    query: string,
    events: LeaderboardEvent[] = YEARS,
    overrides: Partial<LeaderboardDeps> = {},
  ) => {
    const { req, sid } = await app(fakeStore(events, NAMES), overrides);
    const res = await req
      .get(`/host/leaderboard?view=year${query}`)
      .set('Cookie', sid);
    expect(res.status).toBe(200);
    return res.text;
  };
  const plain = (text: string) =>
    text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
  const cell = (text: string, label: string) =>
    [
      ...text.matchAll(
        new RegExp(`data-label="${label}">([\\s\\S]*?)</td>`, 'g'),
      ),
    ].map((m) => plain(m[1]).trim());

  it('reads only whole years in range and whole minimums from 1 to 999', () => {
    expect(leaderboardYear('2025', '2024', '2026')).toBe('2025');
    expect(leaderboardYear('2024', '2024', '2026')).toBe('2024');
    [
      '2023',
      '2027',
      '25',
      '2025 ',
      '-2025',
      '2025x',
      ['2025'],
      undefined,
    ].forEach((bad) =>
      expect(leaderboardYear(bad, '2024', '2026')).toBe('2026'),
    );
    expect(leaderboardMin('1')).toBe(1);
    expect(leaderboardMin('999')).toBe(999);
    expect(leaderboardMin('010')).toBe(10);
    ['0', '000', '1000', '-5', '1.5', '1e2', '', 'x', ['5'], undefined].forEach(
      (bad) => expect(leaderboardMin(bad)).toBe(1),
    );
  });

  it('shows the current year by default: counts, first hosted dates and who is new', async () => {
    const text = await get('');
    expect(text).toContain('<strong aria-current="page">By year</strong>');
    expect(plain(text)).toContain('3 hosts with at least 1 event in 2026.');
    expect(cell(text, 'Place')).toEqual(['1', '1', '1']);
    expect(cell(text, 'Host')).toEqual(['Ann You', 'Bea', 'Cy New host']);
    expect(cell(text, 'Events')).toEqual(['1', '1', '1']);
    expect(cell(text, 'First hosted')).toEqual([
      'Jun 1, 2025',
      'Dec 31, 2024',
      'Mar 4, 2026',
    ]);
    expect(text).toMatch(/<tr class="you-row">[\s\S]*?<bdi>Ann<\/bdi>/);
    expect(plain(text)).toContain(
      'New host means their first counted event was in 2026.',
    );
  });

  it('a past year counts its own days only, and marks who was new then', async () => {
    const text = await get('&year=2025');
    expect(cell(text, 'Place')).toEqual(['1', '2', '3']);
    expect(cell(text, 'Events')).toEqual(['3', '2', '1']);
    const hosts = cell(text, 'Host');
    expect(hosts[0]).toBe('Bea');
    expect(hosts[1]).toBe('Ann You New host');
    expect(hosts[2]).toContain('New host');
    // The hostile name is escaped.
    expect(text).not.toContain('<script>alert');
    expect(text).toContain('&lt;script&gt;');
  });

  it('?min= narrows the list, and the count says so, singular and empty too', async () => {
    const two = await get('&year=2025&min=2');
    expect(plain(two)).toContain('2 hosts with at least 2 events in 2025.');
    const three = await get('&year=2025&min=3');
    expect(plain(three)).toContain('1 host with at least 3 events in 2025.');
    expect(cell(three, 'Host')).toEqual(['Bea']);
    const none = await get('&year=2025&min=4');
    expect(plain(none)).toContain('No hosts with at least 4 events in 2025.');
    expect(none).not.toContain('<table');
  });

  it('?new=1 lists first-time hosts, newest first, without places', async () => {
    const text = await get('&year=2025&new=1');
    expect(plain(text)).toContain(
      '2 first-time hosts with at least 1 event in 2025.',
    );
    expect(cell(text, 'First hosted')).toEqual(['Jun 1, 2025', 'Jan 1, 2025']);
    expect(text).not.toContain('<th>Place</th>');
    expect(cell(text, 'Place')).toEqual([]);
    const one = await get('&year=2025&new=1&min=2');
    expect(plain(one)).toContain(
      '1 first-time host with at least 2 events in 2025.',
    );
    const none = await get('&year=2025&new=1&min=3');
    expect(plain(none)).toContain(
      'No first-time hosts with at least 3 events in 2025.',
    );
    // Only "1" turns it on.
    expect(await get('&year=2025&new=yes')).toContain('<th>Place</th>');
  });

  it('every link and the form keep the other choices', async () => {
    const text = await get('&year=2025&min=2&new=1');
    const href = (q: string) =>
      `href="/host/leaderboard?view=year&amp;${q.replace(/&/g, '&amp;')}"`;
    // Year.
    expect(text).toContain(href('year=2024&min=2&new=1'));
    expect(text).toContain(href('year=2026&min=2&new=1'));
    // Minimum; 1 is the default and left out.
    expect(text).toContain(href('year=2025&new=1'));
    [5, 10, 20, 50, 100].forEach((n) =>
      expect(text).toContain(href(`year=2025&min=${n}&new=1`)),
    );
    // Off again.
    expect(text).toContain(href('year=2025&min=2'));
    const form = /<form[\s\S]*?<\/form>/.exec(
      text.slice(text.indexOf('aria-label="Minimum events"')),
    )?.[0];
    expect(form).toContain('method="get"');
    expect(form).toMatch(/name="view" value="year"/);
    expect(form).toMatch(/name="year" value="2025"/);
    expect(form).toMatch(/name="new" value="1"/);
    expect(form).toMatch(/name="min"[\s\S]*value="2"/);
    // And on, from the full list.
    const all = await get('&year=2025&min=2');
    expect(all).toContain(href('year=2025&min=2&new=1'));
    expect(all).not.toContain('name="new"');
  });

  it('stops at the first hosted year and the current one', async () => {
    const first = await get('&year=2024');
    expect(first).not.toContain('year=2023');
    expect(first).toContain('(no earlier events)');
    const last = await get('');
    expect(last).not.toContain('year=2027');
    expect(last).toContain('(not yet)');
  });

  it('bad values fall back and are never echoed', async () => {
    const text = await get(
      '&year=%3Cx%3E&min=%22%3E%3Cx%3E&new[a]=1&year=2025',
    );
    expect(plain(text)).toContain('3 hosts with at least 1 event in 2026.');
    expect(text).not.toContain('<x>');
    expect(text).not.toContain('&lt;x&gt;');
  });

  it('the year turns at Pacific midnight, and a new year with no events says so', async () => {
    const before = await get('', YEARS, {
      now: () => new Date('2027-01-01T07:59:00Z'),
    });
    expect(plain(before)).toContain('in 2026.');
    const after = await get('', YEARS, {
      now: () => new Date('2027-01-01T08:00:00Z'),
    });
    expect(plain(after)).toContain('No hosted events in 2027 yet.');
    expect(after).toContain('year=2026');
    expect(after).not.toContain('<table');
    const never = await get('', []);
    expect(plain(never)).toContain('No hosted events in 2026 yet.');
  });

  it('lists every matching host, with no cut-off', async () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      ev('2026-02-03', [String(500 + i)]),
    );
    expect(rowsOf(await get('', many))).toHaveLength(60);
  });

  it('the Hall of fame shows each host’s first hosted date under the name', async () => {
    const { req, sid } = await app(fakeStore(YEARS, NAMES));
    const res = await req.get('/host/leaderboard?view=all').set('Cookie', sid);
    expect(cell(res.text, 'Host').slice(0, 2)).toEqual([
      'Bea First hosted Dec 31, 2024',
      'Ann You First hosted Jun 1, 2025',
    ]);
    expect(res.text).toContain('href="/host/leaderboard?view=year"');
  });
});

describe('shortList (Hai: first 5, a gap, 3 either side of you; top 10 if you are in it)', () => {
  /** n hosts h0…, distinct counts unless `places` gives the places. */
  const board = (n: number, places?: number[]): Standing[] =>
    Array.from({ length: n }, (_, i) => ({
      memberId: `h${i}`,
      events: n - i,
      place: places?.[i] ?? i + 1,
    }));
  /** What one width shows: its rows, and its gap text where it has one. */
  function view(
    items: ReturnType<typeof shortList>,
    width: 'desktop' | 'phone',
  ): string[] {
    return items.flatMap((i) => {
      if (i.kind === 'gap') {
        const gap = i[width];
        return gap ? [`gap ${gap.count} (${gap.from ?? '-'}-${gap.to})`] : [];
      }
      if (i.kind === 'more') {
        const more = i[width];
        if (!more) {
          return [];
        }
        return [
          ...(more.tied
            ? [`more ${more.tied.count} at ${more.tied.place}`]
            : []),
          ...(more.rest > 0 ? [`rest ${more.rest}`] : []),
        ];
      }
      return i[width] ? [`${i.standing.place}${i.you ? '*' : ''}`] : [];
    });
  }
  const shape = (items: ReturnType<typeof shortList>) => view(items, 'desktop');
  const phone = (items: ReturnType<typeof shortList>) => view(items, 'phone');
  const top10 = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];

  it('viewer 1st or 10th: just the top 10', () => {
    expect(shape(shortList(board(50), 'h0'))).toEqual([
      '1*',
      ...top10.slice(1),
      'rest 40',
    ]);
    expect(shape(shortList(board(50), 'h9'))).toEqual([
      ...top10.slice(0, 9),
      '10*',
      'rest 40',
    ]);
  });

  it('viewer not on the board: the top 10', () => {
    expect(shape(shortList(board(50), 'staff'))).toEqual([...top10, 'rest 40']);
  });

  it('viewer 11th and 12th: the first 5, a gap, then 3 either side', () => {
    expect(shape(shortList(board(50), 'h10'))).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      'gap 2 (6-7)',
      '8',
      '9',
      '10',
      '11*',
      '12',
      '13',
      '14',
      'rest 36',
    ]);
    expect(shape(shortList(board(50), 'h11'))).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      'gap 3 (6-8)',
      '9',
      '10',
      '11',
      '12*',
      '13',
      '14',
      '15',
      'rest 35',
    ]);
  });

  it('mid-table and last', () => {
    expect(shape(shortList(board(50), 'h29'))).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      'gap 21 (6-26)',
      '27',
      '28',
      '29',
      '30*',
      '31',
      '32',
      '33',
      'rest 17',
    ]);
    expect(shape(shortList(board(50), 'h49'))).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      'gap 41 (6-46)',
      '47',
      '48',
      '49',
      '50*',
    ]);
  });

  it('a tie at the 5th/6th boundary: rows go by list order, places stay true, and the gap never repeats a shown place', () => {
    const places = [
      1, 2, 3, 4, 5, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    ];
    expect(shape(shortList(board(20, places), 'h15'))).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      'gap 7 (7-12)',
      '13',
      '14',
      '15',
      '16*',
      '17',
      '18',
      '19',
      'rest 1',
    ]);
  });

  it('a viewer tied for 10th further down the list still gets the top 10, ties included', () => {
    const places = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 10, 13];
    expect(shape(shortList(board(13, places), 'h11'))).toEqual([
      ...top10,
      '10',
      '10*',
      'rest 1',
    ]);
  });

  it('the full view shows every row', () => {
    expect(shortList(board(50), 'h29', true)).toHaveLength(50);
  });

  it('small boards: empty, one host, fewer than 5', () => {
    expect(shortList([], 'h0')).toEqual([]);
    expect(shape(shortList(board(1), 'h0'))).toEqual(['1*']);
    expect(phone(shortList(board(3), 'nobody'))).toEqual(['1', '2', '3']);
    expect(shape(shortList(board(4), 'h3'))).toEqual(['1', '2', '3', '4*']);
  });

  it('viewer 13th and second to last', () => {
    expect(shape(shortList(board(50), 'h12'))).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      'gap 4 (6-9)',
      '10',
      '11',
      '12',
      '13*',
      '14',
      '15',
      '16',
      'rest 34',
    ]);
    expect(shape(shortList(board(50), 'h48'))).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      'gap 40 (6-45)',
      '46',
      '47',
      '48',
      '49*',
      '50',
    ]);
  });

  it('a mass tie in the top places stops at 25 rows, keeps the viewer, and says how many more', () => {
    const tiedAll = board(
      30,
      Array.from({ length: 30 }, () => 1),
    );
    expect(shape(shortList(tiedAll, 'nobody'))).toEqual([
      ...Array.from({ length: 25 }, () => '1'),
      'more 5 at 1',
    ]);
    // The viewer, 29th in list order but tied for 1st, stays visible.
    expect(shape(shortList(tiedAll, 'h28'))).toEqual([
      ...Array.from({ length: 25 }, () => '1'),
      'gap 3 (--1)',
      '1*',
      'more 1 at 1',
    ]);
  });

  describe('on a phone (Hai: top 5 if you are in it, else 1 either side)', () => {
    const top5 = ['1', '2', '3', '4', '5'];
    it('viewer 1st or 5th, or not on the board: the top 5', () => {
      expect(phone(shortList(board(50), 'h0'))).toEqual([
        '1*',
        '2',
        '3',
        '4',
        '5',
        'rest 45',
      ]);
      expect(phone(shortList(board(50), 'h4'))).toEqual([
        '1',
        '2',
        '3',
        '4',
        '5*',
        'rest 45',
      ]);
      expect(phone(shortList(board(50), 'staff'))).toEqual([
        ...top5,
        'rest 45',
      ]);
    });

    it('viewer 6th or 7th: one continuous run', () => {
      expect(phone(shortList(board(50), 'h5'))).toEqual([
        ...top5,
        '6*',
        '7',
        'rest 43',
      ]);
      expect(phone(shortList(board(50), 'h6'))).toEqual([
        ...top5,
        '6',
        '7*',
        '8',
        'rest 42',
      ]);
    });

    it('viewer 9th or 10th: a phone-only gap where desktop shows the top 10', () => {
      const ninth = shortList(board(50), 'h8');
      expect(phone(ninth)).toEqual([
        ...top5,
        'gap 2 (6-7)',
        '8',
        '9*',
        '10',
        'rest 40',
      ]);
      expect(shape(ninth)).toEqual([
        '1',
        '2',
        '3',
        '4',
        '5',
        '6',
        '7',
        '8',
        '9*',
        '10',
        'rest 40',
      ]);
      const tenth = shortList(board(50), 'h9');
      expect(phone(tenth)).toEqual([
        ...top5,
        'gap 3 (6-8)',
        '9',
        '10*',
        '11',
        'rest 39',
      ]);
      // 11th is phone-only here: desktop shows the top 10.
      expect(
        tenth.find((i) => i.kind === 'row' && i.standing.place === 11),
      ).toMatchObject({ phone: true, desktop: false });
    });

    it('viewer 11th, mid-table and last', () => {
      expect(phone(shortList(board(50), 'h10'))).toEqual([
        ...top5,
        'gap 4 (6-9)',
        '10',
        '11*',
        '12',
        'rest 38',
      ]);
      expect(phone(shortList(board(50), 'h29'))).toEqual([
        ...top5,
        'gap 23 (6-28)',
        '29',
        '30*',
        '31',
        'rest 19',
      ]);
      expect(phone(shortList(board(50), 'h49'))).toEqual([
        ...top5,
        'gap 43 (6-48)',
        '49',
        '50*',
      ]);
    });

    it('ties at the 5th/6th boundary', () => {
      const places = [1, 2, 3, 4, 5, 5, 7, 8, 9, 10, 11, 12];
      // Tied for 5th at row 6: placed 5th, so every row placed 5th or better.
      expect(phone(shortList(board(12, places), 'h5'))).toEqual([
        '1',
        '2',
        '3',
        '4',
        '5',
        '5*',
        'rest 6',
      ]);
      // 7th, just after the tie: rows 1-5, then the tied 5th, you, 8th.
      expect(phone(shortList(board(12, places), 'h6'))).toEqual([
        '1',
        '2',
        '3',
        '4',
        '5',
        '5',
        '7*',
        '8',
        'rest 4',
      ]);
      // Far below: the hidden tied 5th is not a new place; the range starts at 7th.
      expect(phone(shortList(board(12, places), 'h10'))).toEqual([
        '1',
        '2',
        '3',
        '4',
        '5',
        'gap 4 (7-9)',
        '10',
        '11*',
        '12',
      ]);
    });

    it('a mass tie for 1st stops at 10 rows, keeps the viewer, and says how many more', () => {
      const tiedAll = board(
        30,
        Array.from({ length: 30 }, () => 1),
      );
      expect(phone(shortList(tiedAll, 'nobody'))).toEqual([
        ...Array.from({ length: 10 }, () => '1'),
        'more 20 at 1',
      ]);
      expect(phone(shortList(tiedAll, 'h28'))).toEqual([
        ...Array.from({ length: 10 }, () => '1'),
        'gap 18 (--1)',
        '1*',
        'more 1 at 1',
      ]);
      // Desktop keeps its own cap of 25.
      expect(shape(shortList(tiedAll, 'nobody'))).toHaveLength(26);
    });

    it('a tie capped at 10 rows, then the hosts below it', () => {
      // 12 tied for 1st, then 3 more hosts.
      const places = [...Array.from({ length: 12 }, () => 1), 13, 14, 15];
      expect(phone(shortList(board(15, places), 'nobody'))).toEqual([
        ...Array.from({ length: 10 }, () => '1'),
        'more 2 at 1',
        'rest 3',
      ]);
    });

    it('6 to 10 hosts: only the phone leaves anyone out', () => {
      const eight = shortList(board(8), 'nobody');
      expect(shape(eight)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
      expect(phone(eight)).toEqual([...top5, 'rest 3']);
    });

    it('the full view shows every row on both widths', () => {
      const all = shortList(board(50), 'h29', true);
      expect(phone(all)).toHaveLength(50);
      expect(shape(all)).toHaveLength(50);
    });
  });
});
