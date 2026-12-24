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
  ALL_HOSTS_PATH,
  LEADERBOARD_SCRIPT,
  standingCard,
  leaderboardMonth,
  registerLeaderboardPage,
  shortList,
} from '../../../src/web/host/leaderboardPage.js';
import { STYLE } from '../../../src/web/pages.js';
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
        // The medals in words and the marks under the name are not the name.
        .replace(/<span class="sr-only hw">[\s\S]*$/, '')
        .replace(/<span class="marks l2"[\s\S]*$/, '')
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
const squash = (text: string) => text.replace(/\s+/g, ' ');
/** The heading over the best streaks and the running one, as a reader hears it. */
const TH_STREAKS = '<th scope="col">Streaks running now</th>';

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
      '<strong class="who"><a href="/host/hosts/4242"><bdi>Ann</bdi></a></strong>',
    );
    // Every other host's name sits in the same box, which a phone row cuts.
    expect(res.text).toContain(
      '<span class="who"><a href="/host/hosts/1"><bdi>Bea</bdi></a></span>',
    );
    // The class a phone's rows wait for is set in the head: before the body
    // is drawn, and before any script file (the map library) is asked for.
    const head = res.text.slice(0, res.text.indexOf('</head>'));
    expect(head).toMatch(
      /<script nonce="[^"]+">\(function\(\)\{document\.documentElement\.classList\.add\('lb-js'\);/,
    );
    // The same head script opens a phone's rows: the arrow works before
    // the end of the page has arrived.
    expect(head).toContain("document.addEventListener('click'");
    // The streaks running now as marks (Hai's call, D48 C): the flame
    // (days) first, then the gem (weeks), each a reference to the page's one
    // sprite, and hidden from screen readers, which get the words beside
    // them. Ann hosted three days up to yesterday.
    const daily = res.text.indexOf(
      '<i><svg width="18" height="18"><use href="#fl"/></svg>3 days</i>',
    );
    const weekly = res.text.indexOf(
      '<i><svg width="18" height="18"><use href="#gm"/></svg>2 weeks</i>',
    );
    expect(daily).toBeGreaterThan(0);
    expect(weekly).toBeGreaterThan(daily);
    expect(res.text.match(/<symbol id="fl"/g)).toHaveLength(1);
    expect(res.text.match(/<symbol id="gm"/g)).toHaveLength(1);
    // No award boards on this page, so no trophy to send.
    expect(res.text).not.toContain('<symbol id="cup"');
    expect(res.text).toContain(
      '<td class="c-st"><span class="marks" aria-hidden="true"><i><svg width="18" height="18"><use href="#fl"/></svg>3 days</i>' +
        '<i><svg width="18" height="18"><use href="#gm"/></svg>2 weeks</i></span>' +
        '<span class="sr-only">3 days, 2 weeks in a row, running now. </span>' +
        '<span class="best">Best: 3 days in a row, 2 weeks in a row</span></td>',
    );
    expect(res.text).not.toContain('💎');
    expect(res.text).not.toContain('🔥');
    expect(res.text).not.toContain('Gold medal, November');
    // In words for a phone's opened row: running now, then the best ever.
    const flat = res.text.replace(/\s+/g, ' ');
    expect(flat).toContain(
      '<td class="c-detail" data-label="Running now">3 days, 2 weeks in a row</td>' +
        '<td class="c-detail" data-label="Best ever">3 days in a row, 2 weeks in a row</td>',
    );
    // No possessive: a name may end in s.
    expect(flat).toContain('Hosting page of <bdi>Bea</bdi></a>');
    expect(flat).not.toContain("</bdi>'s");
    // Every closed month was awarded on the way, October's medals stored.
    expect(store.months).toEqual(new Set(['2026-10']));
  });

  describe('the marks under a name, and "You are Nth"', () => {
    const flatOf = (text: string) => text.replace(/\s+/g, ' ');
    const standingOf = (text: string) =>
      flatOf(
        /<section class="standing"[\s\S]*?<\/section>/.exec(text)?.[0] ?? '',
      )
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    it('a row carries its marks under the name: medals with counts, then the days and weeks running now', async () => {
      const { req, sid } = await app(fakeStore(EVENTS, NAMES));
      const all = flatOf(
        (await req.get('/host/leaderboard?view=all').set('Cookie', sid)).text,
      );
      // Bea: gold in October, best 3 days in a row; she hosted yesterday,
      // so one day and one week are running.
      const bea = all.slice(
        all.indexOf('<bdi>Bea</bdi>', all.indexOf('<tbody>')),
      );
      const row = bea.slice(0, bea.indexOf('</tr>'));
      // Gold first with its count, then the flame, then the gem.
      expect(row).toContain(
        '<span class="marks l2" aria-hidden="true"><b><svg width="18" height="18"><use href="#md1"/></svg>1</b>' +
          '<i><svg width="18" height="18"><use href="#fl"/></svg>1</i>' +
          '<i><svg width="18" height="18"><use href="#gm"/></svg>1</i></span></td>',
      );
      // The medals in words for a screen reader on a computer, and in the
      // cells a phone's opened row shows.
      expect(row).toContain(
        '<span class="sr-only hw">, 1 gold, 0 silver, 0 bronze</span>',
      );
      expect(row).toContain(
        '<td class="c-detail" data-label="Medals">1 gold, 0 silver, 0 bronze</td>' +
          '<td class="c-detail" data-label="Running now">1 day, 1 week in a row</td>' +
          '<td class="c-detail" data-label="Best ever">3 days in a row, 1 week in a row</td>',
      );
      // Cy's streaks ended in October: a streak that ended earns no mark.
      const cy = all.slice(
        all.indexOf('<bdi>Cy</bdi>', all.indexOf('<tbody>')),
      );
      expect(cy.slice(0, cy.indexOf('</tr>'))).not.toMatch(/href="#(fl|gm)"/);
      expect(cy.slice(0, cy.indexOf('</tr>'))).toContain(
        '<td class="c-detail" data-label="Running now">No streak running</td>',
      );
      // Ann (no medals) is on a streak: the flame, then the gem, as numbers.
      const ann = all.slice(
        all.indexOf('<bdi>Ann</bdi>', all.indexOf('<tbody>')),
      );
      expect(ann.slice(0, ann.indexOf('</tr>'))).toContain(
        '<span class="marks l2" aria-hidden="true"><i><svg width="18" height="18"><use href="#fl"/></svg>3</i>' +
          '<i><svg width="18" height="18"><use href="#gm"/></svg>2</i></span></td>',
      );
      expect(ann.slice(0, ann.indexOf('</tr>'))).not.toContain(
        'class="sr-only hw"',
      );
      // The number on a medal keeps clear of the count beside it.
      expect(STYLE.value).toContain(
        '.marks>b,.marks>i{display:inline-flex;align-items:center;gap:3px;',
      );
      // Closer on a phone, so five marks stay on one line and rows keep
      // their height.
      expect(STYLE.value).toContain(
        'td.c-host .l2{display:flex;justify-self:start;gap:var(--s1) 6px;font-size:.75rem}',
      );
      expect(STYLE.value).toContain(
        '@media (max-width:414.98px){.lb-js table.leaderboard:not(.award-board) td.c-host .l2{column-gap:var(--s1)}}',
      );
      expect(STYLE.value).toContain(
        '\n.lb-js table.leaderboard:not(.award-board) td.c-host .l2>*{gap:2px}\n',
      );
      // A computer shows the medals under the name, not the streak numbers
      // (those have their own column); the phone-only cells are hidden.
      expect(STYLE.value).toContain(
        'table.leaderboard td.c-detail,table.leaderboard td.c-link{display:none}',
      );
      expect(STYLE.value).toContain(
        'table.leaderboard td.c-host .l2{display:flex;margin-top:3px}',
      );
      expect(STYLE.value).toContain(
        'table.leaderboard td.c-host .l2>i{display:none}',
      );
      // A phone has no streak column, and says the medals in its own lines.
      expect(STYLE.value).toContain(
        'table.leaderboard td.c-st,table.leaderboard td.c-host .hw,table.leaderboard td.c-host .l2{display:none}',
      );
      expect(STYLE.value).toContain(
        '.lb-js table.leaderboard:not(.award-board) td.c-st{display:none}',
      );
      // The opened row says the marks in words, so the line of them goes;
      // paper has the name as a link already.
      expect(STYLE.value).toContain(
        '.lb-js table.leaderboard:not(.award-board) tr.open td.c-host .l2{display:none}',
      );
      expect(STYLE.value).toContain(
        '@media print{table.leaderboard td.c-link{display:none!important}}',
      );
    });

    const card = (
      standings: { memberId: string; events: number; place: number }[],
      live = true,
      over: Record<string, unknown> = {},
    ) => {
      const data = {
        names: new Map([
          ['1', 'Bea'],
          ['3', 'Cy'],
          ['7', 'Dee'],
        ]),
        medals: [{ month: '2026-10', memberId: '7', place: 2, events: 2 }],
        streaks: new Map([
          [
            '7',
            { daily: { current: 0, best: 3 }, weekly: { current: 2, best: 4 } },
          ],
        ]),
        ...over,
      };
      const out = standingCard(data as never, standings, '7', {
        among: live ? '' : ' in October 2026',
        live,
        monthOnly: over.monthOnly === true,
      });
      const text = out === '' ? '' : out.value;
      return {
        text,
        said: text
          .replace(/<[^>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
      };
    };
    const BOARD = [
      { memberId: '1', events: 9, place: 1 },
      { memberId: '3', events: 7, place: 2 },
      { memberId: '7', events: 6, place: 3 },
    ];

    it('says the place, events, medals, best streaks, and how far the next host up is', () => {
      const { text, said } = card(BOARD);
      expect(said).toContain('You are 3rd of 3 hosts');
      expect(said).toContain('6 events');
      expect(text).toContain(
        '<span class="marks" aria-hidden="true"><b><svg width="18" height="18"><use href="#md2"/></svg>1</b></span',
      );
      expect(said).toContain('0 gold, 1 silver, 0 bronze');
      // As in the rows (D58 A): the mark is the streak running now (2
      // weeks), never the best (4); no flame, since no day streak runs.
      expect(text.replace(/\s+/g, ' ')).toContain(
        '<span class="marks" aria-hidden="true" ><i><svg width="18" height="18"><use href="#gm"/></svg>2 weeks</i></span >' +
          '<span class="sr-only">2 weeks in a row, running now. </span>',
      );
      expect(text).not.toContain('href="#fl"');
      expect(said).not.toContain('4 weeks best');
      expect(said).not.toContain('No streak running');
      // The best, in words.
      expect(said).toContain('Best: 3 days in a row, 4 weeks in a row');
      // The whole board's own numbers: nothing to label.
      expect(said).not.toContain('All-time');
      // 7 - 6 + 1: one more ties, two pass.
      expect(said).toContain('2 more events to pass Cy in 2nd');
      // The stats line says what is running: the bottom line does not repeat it.
      expect(said).not.toContain('running now ·');
      expect(said).not.toMatch(/· \d+ (weeks?|days?) running/);
      // Nobody below: the bar runs from 0 to the 8 that passes Cy.
      expect(text.replace(/\s+/g, ' ')).toContain(
        '<progress class="standing-bar" max="8" value="6" aria-hidden="true"',
      );
    });

    it('the bar runs from the host below to the count that passes the host above', () => {
      // 150 of 153 would look full from zero; from the 148 below it is 2 of 5.
      const { text, said } = card([
        { memberId: '1', events: 152, place: 1 },
        { memberId: '7', events: 150, place: 2 },
        { memberId: '3', events: 148, place: 3 },
      ]);
      expect(said).toContain('3 more events to pass Bea in 1st');
      expect(text.replace(/\s+/g, ' ')).toContain(
        '<progress class="standing-bar" max="5" value="2" aria-hidden="true"',
      );
    });

    it.each([
      [1, '1st'],
      [2, '2nd'],
      [3, '3rd'],
      [4, '4th'],
      [11, '11th'],
      [12, '12th'],
      [13, '13th'],
      [21, '21st'],
      [22, '22nd'],
      [23, '23rd'],
      [101, '101st'],
      [111, '111th'],
      [112, '112th'],
    ])('place %i reads "%s"', (place, word) => {
      const { said } = card([
        { memberId: '1', events: 9, place: 1 },
        { memberId: '7', events: 6, place },
      ]);
      expect(said).toContain(`You are ${word} of 2 hosts`);
    });

    it('a tie below the lead is said too', () => {
      const { said } = card([
        { memberId: '9', events: 8, place: 1 },
        { memberId: '3', events: 6, place: 2 },
        { memberId: '7', events: 6, place: 2 },
        { memberId: '1', events: 6, place: 2 },
      ]);
      expect(said).toContain(
        '3 more events to pass the host in 1st · Tied with 2 others',
      );
      // A month that is over still says the tie, and nothing to pass.
      const past = card(
        [
          { memberId: '9', events: 8, place: 1 },
          { memberId: '3', events: 6, place: 2 },
          { memberId: '7', events: 6, place: 2 },
        ],
        false,
      );
      // "1 other", whole: never "1 others" or "1 other host" below the lead.
      expect(past.said).toMatch(/Tied with 1 other(?![a-z ]*host|s)(\W|$)/);
      expect(past.said).not.toContain('to pass');
    });

    it('a month view says the medals and streaks beside its events are all-time', () => {
      const { said } = card(BOARD, true, { monthOnly: true });
      // (The 1 is the disc's count, for the eye.)
      expect(said).toContain('6 events All-time: 1 0 gold, 1 silver, 0 bronze');
      // Nothing all-time to show: no label.
      const bare = card(BOARD, true, {
        monthOnly: true,
        medals: [],
        streaks: new Map(),
        medalsUnavailable: true,
      });
      expect(bare.said).not.toContain('All-time');
    });

    it('medals that could not be read are not "no medals yet"', () => {
      const { said, text } = card(BOARD, true, {
        medals: [],
        medalsUnavailable: true,
      });
      expect(said).not.toContain('no medals');
      expect(said).not.toContain('gold');
      expect(text).not.toContain('<b class=');
      expect(said).toContain('Best: 3 days in a row, 4 weeks in a row');
    });

    it('passes over hosts tied with the viewer, and names no one it cannot', () => {
      const { said } = card(
        [
          { memberId: '9', events: 8, place: 1 },
          { memberId: '3', events: 6, place: 2 },
          { memberId: '7', events: 6, place: 2 },
        ],
        true,
      );
      expect(said).toContain('You are 2nd of 3 hosts');
      expect(said).toContain('3 more events to pass the host in 1st');
    });

    it('the leader is told so, alone or tied, with no bar', () => {
      const alone = card([
        { memberId: '7', events: 6, place: 1 },
        { memberId: '3', events: 2, place: 2 },
      ]);
      expect(alone.said).toContain('You are 1st of 2 hosts');
      expect(alone.said).toContain('You are in the lead');
      expect(alone.said).not.toContain('Tied');
      expect(alone.text).not.toContain('<progress');
      const tied = card([
        { memberId: '3', events: 6, place: 1 },
        { memberId: '7', events: 6, place: 1 },
      ]);
      expect(tied.said).toContain('Tied for the lead with 1 other host');
      // One or the other: sharing the lead is not being in the lead alone.
      expect(tied.said).not.toContain('You are in the lead');
    });

    it('a month that is over says "were", with no bar and nothing to pass', () => {
      const { text, said } = card(BOARD, false);
      expect(said).toContain('You were 3rd of 3 hosts in October 2026');
      expect(text).not.toContain('<progress');
      expect(said).not.toContain('to pass');
      // No bottom line at all; what is running is said once, by the mark.
      expect(text).not.toContain('standing-next');
      expect(said.match(/running now/g)).toHaveLength(1);
    });

    it('no medals and no streaks: says "no medals yet" and leaves the streaks out', () => {
      const { said } = card(BOARD, true, { medals: [], streaks: new Map() });
      expect(said).toContain('no medals yet');
      expect(said).not.toContain('best');
      expect(said).not.toContain('Best');
      expect(said).not.toContain('No streak running');
    });

    it('a best streak but none running: grey words, no mark, the best after them', () => {
      const { text, said } = card(BOARD, true, {
        streaks: new Map([
          [
            '7',
            { daily: { current: 0, best: 2 }, weekly: { current: 0, best: 5 } },
          ],
        ]),
      });
      expect(text).toContain('<span class="muted">No streak running</span>');
      expect(text).not.toContain('href="#gm"');
      expect(text).not.toContain('href="#fl"');
      expect(said).not.toContain('running now');
      expect(said).toContain(
        'No streak running Best: 2 days in a row, 5 weeks in a row',
      );
    });

    it('a day streak running: the flame, then the gem, each from what runs now', () => {
      const { text, said } = card(BOARD, true, {
        streaks: new Map([
          [
            '7',
            {
              daily: { current: 3, best: 6 },
              weekly: { current: 17, best: 20 },
            },
          ],
        ]),
      });
      const marks = text.replace(/\s+/g, ' ');
      expect(marks).toContain('<use href="#fl"/></svg>3 days</i>');
      expect(marks).toContain('<use href="#gm"/></svg>17 weeks</i>');
      expect(marks.indexOf('#fl')).toBeLessThan(marks.indexOf('#gm'));
      expect(said).toContain('3 days, 17 weeks in a row, running now.');
      expect(said).toContain('Best: 6 days in a row, 20 weeks in a row');
      expect(marks).not.toContain('6 days</i>');
      expect(marks).not.toContain('20 weeks</i>');
    });

    it('the marks are what runs now, never the best: weeks only, best longer', async () => {
      // Dee: four weeks in a row in September, then the last two weeks,
      // not on days in a row and not yesterday. 2 weeks run; the best is 4.
      const more = [
        ...EVENTS,
        ...['09-01', '09-08', '09-15', '09-22', '11-05', '11-11'].map((d) =>
          ev(`2026-${d}`, ['5']),
        ),
      ];
      const { req, sid } = await app(fakeStore(more, { ...NAMES, '5': 'Dee' }));
      const hall = flatOf(
        (await req.get('/host/leaderboard?view=all').set('Cookie', sid)).text,
      );
      const dee = hall.slice(
        hall.indexOf('<bdi>Dee</bdi>', hall.indexOf('<tbody>')),
      );
      const row = dee.slice(0, dee.indexOf('</tr>'));
      const GEM = '<i><svg width="18" height="18"><use href="#gm"/></svg>';
      // Under the name and in the streak column: the gem with 2, no flame.
      expect(row).toContain(
        // (Her gold is September's.)
        `<span class="marks l2" aria-hidden="true"><b><svg width="18" height="18"><use href="#md1"/></svg>1</b>${GEM}2</i></span>`,
      );
      expect(row).toContain(`${GEM}2 weeks</i>`);
      expect(row).not.toContain('href="#fl"');
      expect(row).not.toContain(`${GEM}4`);
      // A weeks-only streak is a streak running.
      expect(row).not.toContain('No streak running');
      expect(row).toContain(
        '<span class="sr-only">2 weeks in a row, running now. </span>',
      );
      expect(row).toContain(
        '<span class="best">Best: 1 day in a row, 4 weeks in a row</span>',
      );
      // The legend says what the marks count.
      const legend = squash(
        hall.slice(hall.indexOf('<p class="marks-legend">')).split('</p>')[0],
      ).replace(/<[^>]*>/g, ' ');
      expect(squash(legend)).toContain('days in a row, running now');
      expect(squash(legend)).toContain('weeks in a row, running now');
      expect(legend).not.toContain('best');
    });

    it('a computer shows the streaks running now, with the best ever under them', async () => {
      const { req, sid } = await app(fakeStore(EVENTS, NAMES));
      const hall = (
        await req.get('/host/leaderboard?view=all').set('Cookie', sid)
      ).text;
      // Four columns: place, host, the streaks, and the count at the end.
      expect(squash(hall)).toContain(
        `<th scope="col">Place</th> <th scope="col" class="c-host">Host</th> ${TH_STREAKS} <th scope="col" class="c-events">Events</th>`,
      );
      // Ann (the viewer) hosted three days up to yesterday: still running.
      // The reader hears "running now", as the heading says.
      expect(hall).toContain(
        '<span class="sr-only">3 days, 2 weeks in a row, running now. </span>',
      );
      // Cy last hosted in October: nothing running, said in quiet words.
      const cy = hall.slice(
        hall.indexOf('<bdi>Cy</bdi>', hall.indexOf('<tbody>')),
      );
      expect(cy.slice(0, cy.indexOf('</tr>'))).toContain(
        '<td class="c-st"><span class="none">No streak running</span><span class="best">Best: ',
      );
      // Every row has the cell, so the columns line up, and each in order:
      // place, host, streaks, events.
      const body = /<tbody>[\s\S]*?<\/tbody>/.exec(hall)?.[0] ?? '';
      expect(body.match(/<td class="c-st">/g)).toHaveLength(
        rowsOf(hall).length,
      );
      expect(body).toMatch(
        /<td class="c-place"[^>]*>\d+<\/td><td class="event c-host"[\s\S]*?<\/td><td class="c-st">[\s\S]*?<\/td><td class="c-events"/,
      );
      // The best ever is under the marks, small and quiet; on one line where
      // there is room, wrapping on a tablet.
      expect(STYLE.value).toContain(
        'table.leaderboard td.c-st .best{display:block;margin-top:3px;font-size:var(--t-sm);color:var(--muted)}',
      );
      expect(STYLE.value).toContain(
        '@media (min-width:1024px){table.leaderboard td.c-st .best{white-space:nowrap}}',
      );
      // The count ends the row, bold, its digits in line.
      expect(STYLE.value).toContain(
        'table.leaderboard:not(.award-board) td.c-events{font-weight:700;font-variant-numeric:tabular-nums}',
      );
      expect(STYLE.value).toContain(
        'table.leaderboard td.c-st .marks{flex-wrap:nowrap}',
      );
      // One sprite for every flame and gem on the page, each with its own size.
      expect(hall.match(/class="marks-sprite"/g)).toHaveLength(1);
      expect(hall.match(/<symbol id="fl"/g)).toHaveLength(1);
      expect(hall.match(/<symbol id="gm"/g)).toHaveLength(1);
      const uses =
        hall.match(/(?<=<[bi]>)<svg[^>]*><use href="#(md[123]|fl|gm)"\/>/g) ??
        [];
      expect(uses.length).toBeGreaterThan(2);
      uses.forEach((use) => {
        expect(use).toContain('<svg width="18" height="18">');
      });
      // A phone on paper opens every row, which says the marks in words:
      // the line of them goes. A computer on paper keeps its medals.
      expect(STYLE.value).toContain(
        '.lb-js table.leaderboard:not(.award-board) td.c-detail::before{margin-right:.5em}\n' +
          '.lb-js table.leaderboard:not(.award-board) td.c-host .l2{display:none}\n',
      );
      expect(STYLE.value).not.toContain('.l2{display:none!important}');
      // A month view has it too.
      const month = (
        await req.get('/host/leaderboard?month=2026-10').set('Cookie', sid)
      ).text;
      expect(squash(month)).toContain(TH_STREAKS);
      expect(month).toMatch(/<td class="c-st">/);
      expect(month).toMatch(
        /<caption class="sr-only">\s*Hosts in October 2026, most events first\s*<\/caption>/,
      );
      // An awarded month has no Medal column: the disc is under the name.
      expect(month).not.toContain('<th>Medal</th>');
    });

    it('only a board that can still change says what it takes to pass the next host', async () => {
      // Bea leads the viewer (Ann, 4242) in October, in November and overall.
      const behind = [
        ev('2026-10-02', ['1']),
        ev('2026-10-03', ['1']),
        ev('2026-10-09', ['4242']),
        ev('2026-11-10', ['1']),
        ev('2026-11-11', ['1']),
        ev('2026-11-14', ['4242']),
      ];
      const { req, sid } = await app(fakeStore(behind, NAMES));
      const get = async (path: string) =>
        (await req.get(path).set('Cookie', sid)).text;
      const past = await get('/host/leaderboard?month=2026-10');
      expect(standingOf(past)).toContain('You were 2nd of 2 hosts');
      expect(standingOf(past)).not.toContain('to pass');
      expect(past).not.toContain('<progress');
      const now = await get('/host/leaderboard');
      expect(standingOf(now)).toContain('You are 2nd of 2 hosts this month');
      expect(standingOf(now)).toContain('2 more events to pass Bea in 1st');
      expect(now).toContain('<progress');
      const hall = await get('/host/leaderboard?view=all');
      expect(standingOf(hall)).toContain('3 more events to pass Bea in 1st');
      // A month's card labels what is not that month's.
      expect(standingOf(now)).toContain('All-time:');
      expect(standingOf(hall)).not.toContain('All-time');
      // The viewer's own row is tinted in a month view too.
      [past, now, hall].forEach((page) => {
        const row =
          /<tr class="you-row[^"]*">(?:(?!<\/tr>)[\s\S])*<bdi>Ann<\/bdi>/.exec(
            page,
          );
        expect(row).not.toBeNull();
        expect(page.match(/<tr class="you-row/g)).toHaveLength(1);
      });
      expect(STYLE.value).toContain(
        'table.leaderboard tr.you-row,table.leaderboard tr.you-row td{background:var(--accent-soft)}',
      );
    });

    it('on the page: this month for the viewer, above the table and not in what the fold fetches', async () => {
      const { req, sid } = await app(fakeStore(EVENTS, NAMES));
      const month = (await req.get('/host/leaderboard').set('Cookie', sid))
        .text;
      expect(standingOf(month)).toContain('You are 1st of 2 hosts this month');
      expect(month.indexOf('class="standing"')).toBeLessThan(
        month.indexOf('<table class="stack leaderboard"'),
      );
      const hall = (
        await req.get('/host/leaderboard?view=all').set('Cookie', sid)
      ).text;
      expect(standingOf(hall)).toContain('of 4 hosts');
      const rowsOnly = (
        await req.get('/host/leaderboard/hosts').set('Cookie', sid)
      ).text;
      expect(rowsOnly).not.toContain('class="standing"');
      expect(
        rowsOnly.trim().startsWith('<table class="stack leaderboard"'),
      ).toBe(true);
    });

    it('a viewer who is not on the board has no card', async () => {
      const { req, sid } = await app(fakeStore(EVENTS, NAMES));
      const october = (
        await req.get('/host/leaderboard?month=2026-10').set('Cookie', sid)
      ).text;
      expect(october).not.toContain('class="standing"');
    });
  });

  it('a closed month shows final standings with shared places and stored medals, escaped', async () => {
    const store = fakeStore(EVENTS, NAMES);
    const { req, sid } = await app(store);
    const res = await req
      .get('/host/leaderboard?month=2026-10')
      .set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Final standings');
    // Two hosts share gold: each has the disc under its name, the words
    // for a screen reader there, and the word in a phone's opened row.
    const body = /<tbody>[\s\S]*?<\/tbody>/.exec(res.text)?.[0] ?? '';
    expect(
      body.match(/<b><svg[^>]*><use href="#md1"\/><\/svg><\/b>/g),
    ).toHaveLength(2);
    expect(
      body.match(/<span class="sr-only hw">, Gold medal<\/span>/g),
    ).toHaveLength(2);
    expect(body.match(/data-label="Medal">Gold<\/td>/g)).toHaveLength(2);
    expect(body.match(/data-label="Medal">Bronze<\/td>/g)).toHaveLength(1);
    expect(body).not.toContain('<b class="s">');
    expect(body).not.toContain('>Silver<');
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
    expect(res.text.match(/data-label="Medal">Gold<\/td>/g)).toHaveLength(1);
    // The others keep an empty cell: no bare "Medal" line in an opened row.
    expect(
      res.text.match(/<td class="c-detail" data-label="Medal"><\/td>/g),
    ).toHaveLength(rowsOf(res.text).length - 1);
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
    // The phone-row class is set before the map library's script tag.
    const ready = res.text.indexOf("classList.add('lb-js');");
    expect(ready).toBeGreaterThan(-1);
    expect(ready).toBeLessThan(res.text.indexOf('</head>'));
    const library = res.text.search(/<script nonce="[^"]+" src="/);
    expect(library).toBeGreaterThan(-1);
    expect(ready).toBeLessThan(library);
    expect(res.text).toContain(
      '<strong aria-current="page">Hall of fame</strong>',
    );
    expect(res.text).toContain('4 hosts, 9 events.');
    expect(res.text).toContain(
      '<span class="marks l2" aria-hidden="true"><b><svg width="18" height="18"><use href="#md1"/></svg>1</b></span>',
    );
    // A host with no medals: no line of marks, "None yet" in the opened row.
    expect(res.text).toContain(
      '<td class="c-detail" data-label="Medals">None yet</td>',
    );
    const flat = res.text.replace(/\s+/g, ' ');
    expect(flat).toContain(
      '<td class="c-detail" data-label="Medals">1 gold, 0 silver, 0 bronze</td>',
    );
    expect(flat).toContain(
      '<td class="c-detail" data-label="Best ever">3 days in a row, 2 weeks in a row</td>',
    );
    // The hostile name (2) and Ann tie on 3 lifetime events: one place.
    expect(rowsOf(res.text).map((r) => [r[0], r[2]])).toEqual([
      ['1', '4'],
      ['2', '3'],
      ['2', '3'],
      ['4', '1'],
    ]);
  });

  it('has two views only: ?view=year is the month page, with no first hosted dates anywhere', async () => {
    const { req, sid } = await app(fakeStore(EVENTS, NAMES));
    const get = async (query: string) =>
      (await req.get(`/host/leaderboard${query}`).set('Cookie', sid)).text;
    const plain = (text: string) =>
      text.replace(/nonce="[^"]*"/g, '').replace(/value="[^"]*"/g, '');
    const month = await get('');
    const year = await get('?view=year&year=2026&min=2&new=1');
    expect(plain(year)).toBe(plain(month));
    for (const text of [month, await get('?view=all')]) {
      expect(text).not.toContain('By year');
      expect(text).not.toContain('First hosted');
      expect(text).not.toContain('New host');
    }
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
    // Drawings with words. Longest ever is a trophy, so a flame or a gem
    // always means running now.
    const named = (label: string, id: string) =>
      `<span role="img" aria-label="${label}" title="${label}"><svg class="mark"\n` +
      `width="20" height="20" aria-hidden="true"><use href="#${id}"/></svg></span>`;
    expect(boards).toContain(
      `${named('Weekly streak', 'cup')} Longest weekly streak`,
    );
    expect(boards).toContain(
      `${named('Daily streak', 'cup')} Longest daily streak`,
    );
    expect(boards).toContain(`${named('Gold medal', 'md1')} Most gold medals`);
    expect(boards).not.toMatch(/href="#(fl|gm)"/);
    // The archive's medals, and the one sprite they all come from.
    expect(res.text).toContain(named('Gold medal, October 2026', 'md1'));
    expect(res.text.match(/class="marks-sprite"/g)).toHaveLength(1);
    expect(res.text).toContain('<symbol id="cup"');
    expect(res.text).not.toMatch(/[🥇🥈🥉🔥💎🏆]/u);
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
    expect(month.text.match(/data-label="Medal">Gold<\/td>/g)).toHaveLength(1);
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

  describe('the "All N hosts" fold and the one-line phone rows', () => {
    // 20 hosts with 20 down to 1 events; the viewer (4242) is 12th.
    const twenty = () => {
      const many: LeaderboardEvent[] = [];
      for (let h = 0; h < 20; h += 1) {
        const id = h === 11 ? '4242' : String(100 + h);
        for (let n = 0; n < 20 - h; n += 1) {
          many.push(ev(`2026-0${1 + (n % 9)}-1${n % 9}`, [id]));
        }
      }
      return many;
    };

    // 45 hosts: two full batches and one of five.
    const fortyFive = () => {
      const many: LeaderboardEvent[] = [];
      for (let h = 0; h < 45; h += 1) {
        const id = h === 30 ? '4242' : String(100 + h);
        for (let n = 0; n < 45 - h; n += 1) {
          many.push(ev(`2025-0${1 + (n % 9)}-1${n % 9}`, [id]));
        }
      }
      return many;
    };

    it('each table says what it lists, for a screen reader, and never "All hosts" for a part or for no one', async () => {
      const { req, sid } = await app(fakeStore(fortyFive(), NAMES));
      const get = async (path: string) =>
        (await req.get(path).set('Cookie', sid)).text;
      const caption = (text: string) =>
        Array.from(
          text.matchAll(/<caption class="sr-only">\s*([^<]*?)\s*<\/caption>/g),
        ).map((m) => m[1]);
      // The short list is the top of the board (and the viewer's place).
      expect(caption(await get('/host/leaderboard?view=all'))).toEqual([
        'Top hosts, most events first',
      ]);
      expect(
        caption(await get('/host/leaderboard?view=all&hosts=all')),
      ).toEqual(['All hosts, most events first']);
      // A batch is part of the whole list the fold is building.
      expect(caption(await get('/host/leaderboard/hosts?from=20'))).toEqual([
        'All hosts, most events first',
      ]);
      const empty = await app(fakeStore([], NAMES));
      const none = (
        await empty.req
          .get('/host/leaderboard?view=all')
          .set('Cookie', empty.sid)
      ).text;
      expect(none).not.toContain('All hosts, most events first');
      expect(none).not.toContain('Top hosts, most events first');
    });

    it("a batch row says whose it is, and the viewer's keeps its mark", async () => {
      const { req, sid } = await app(fakeStore(fortyFive(), NAMES));
      const second = (
        await req.get('/host/leaderboard/hosts?from=20').set('Cookie', sid)
      ).text;
      const ids = Array.from(
        second.matchAll(/<tr(?: class="you-row")? data-host="(\d+)">/g),
      ).map((m) => m[1]);
      expect(ids).toHaveLength(20);
      expect(new Set(ids).size).toBe(20);
      expect(second).toMatch(/<tr class="you-row" data-host="\d+">/);
      // The page's own tables are not batches: their rows carry no id.
      const page = (
        await req.get('/host/leaderboard?view=all&hosts=all').set('Cookie', sid)
      ).text;
      expect(page).not.toContain('data-host=');
    });

    it('serves a batch of twenty rows, alone, and says how many hosts there are', async () => {
      const { req, sid } = await app(fakeStore(fortyFive(), NAMES));
      const get = async (query: string) =>
        req.get(`/host/leaderboard/hosts${query}`).set('Cookie', sid);
      const first = await get('');
      expect(first.status).toBe(200);
      expect(
        first.text
          .trim()
          .startsWith(
            '<table class="stack leaderboard" data-total="45" data-shown="20">',
          ),
      ).toBe(true);
      expect(rowsOf(first.text).map((r) => r[0])).toEqual(
        Array.from({ length: 20 }, (_x, i) => String(i + 1)),
      );
      // Asked for by name, the first batch is the same.
      expect((await get('?from=0')).text).toBe(first.text);
      const second = await get('?from=20');
      expect(second.text).toContain('data-total="45" data-shown="40"');
      expect(rowsOf(second.text).map((r) => r[0])).toEqual(
        Array.from({ length: 20 }, (_x, i) => String(i + 21)),
      );
      // The viewer is 31st: their row is marked in the batch it falls in.
      expect(second.text).toContain('class="you-row"');
      expect(first.text).not.toContain('class="you-row"');
      const last = await get('?from=40');
      expect(last.text).toContain('data-total="45" data-shown="45"');
      expect(rowsOf(last.text)).toHaveLength(5);
      // No batch has a gap row or a row for one width only.
      [first, second, last].forEach((res) => {
        expect(res.type).toBe('text/html');
        expect(res.text.trim().endsWith('</table>')).toBe(true);
        expect(res.text).not.toContain('gap-row');
        expect(res.text).not.toContain('desktop-only');
        expect(res.text).not.toContain('phone-only');
      });
      // The full page, for where the script did not run, still lists all.
      const page = await req
        .get('/host/leaderboard?view=all&hosts=all')
        .set('Cookie', sid);
      expect(rowsOf(page.text)).toHaveLength(45);
      expect(page.text).not.toContain('data-total="');
    });

    it.each([
      ['past the end', '?from=60'],
      ['exactly the end', '?from=45'],
      ['not a whole batch', '?from=10'],
      ['negative', '?from=-20'],
      ['not a number', '?from=abc'],
      ['a number with more after it', '?from=20abc'],
      ['a decimal', '?from=20.0'],
      ['with a leading zero', '?from=020'],
      ['in another notation', '?from=2e1'],
      ['empty', '?from='],
      ['given twice', '?from=20&from=40'],
      ['far too long', '?from=20000000000000000000'],
    ])('refuses a start that is %s', async (_what, query) => {
      const store = fakeStore(fortyFive(), NAMES);
      const { req, sid } = await app(store);
      const res = await req
        .get(`/host/leaderboard/hosts${query}`)
        .set('Cookie', sid);
      expect(res.status).toBe(400);
      expect(res.text).toBe('Bad request');
      expect(res.text).not.toContain('<table');
    });

    it('refuses a start at the very end of a board of whole batches', async () => {
      const events = fortyFive();
      const forty = new Set(
        [...new Set(events.flatMap((e) => e.hostIds))].slice(0, 40),
      );
      const { req, sid } = await app(
        fakeStore(
          events.filter((e) => e.hostIds.every((id) => forty.has(id))),
          NAMES,
        ),
      );
      const get = async (from: number) =>
        req.get(`/host/leaderboard/hosts?from=${from}`).set('Cookie', sid);
      const last = await get(20);
      expect(last.status).toBe(200);
      expect(last.text).toContain('data-total="40" data-shown="40"');
      expect((await get(40)).status).toBe(400);
    });

    it('a start is checked before anything is read, and never without signing in', async () => {
      const store = fakeStore(fortyFive(), NAMES);
      const { req, sid } = await app(store);
      const reads = store.mocks.hostedEvents.mock.calls.length;
      await req.get('/host/leaderboard/hosts?from=abc').set('Cookie', sid);
      expect(store.mocks.hostedEvents.mock.calls.length).toBe(reads);
      const out = await req.get('/host/leaderboard/hosts?from=20');
      expect(out.status).toBe(302);
      expect(out.text).not.toContain('<table');
      const outBad = await req.get('/host/leaderboard/hosts?from=abc');
      expect(outBad.status).toBe(302);
    });

    it('serves every row alone at the address the script fetches', async () => {
      const { req, sid } = await app(
        fakeStore(twenty(), { ...NAMES, '100': HOSTILE }),
      );
      const res = await req.get('/host/leaderboard/hosts').set('Cookie', sid);
      expect(res.status).toBe(200);
      expect(res.type).toBe('text/html');
      // The table and nothing else: the script checks this very start.
      expect(
        res.text
          .trim()
          .startsWith(
            '<table class="stack leaderboard" data-total="20" data-shown="20">',
          ),
      ).toBe(true);
      expect(res.text.trim().endsWith('</table>')).toBe(true);
      expect(res.text).not.toContain('<html');
      expect(rowsOf(res.text)).toHaveLength(20);
      expect(res.text).not.toContain('gap-row');
      expect(res.text).toContain('class="you-row"');
      expect(res.text).not.toContain('<script>alert(1)');
      expect(LEADERBOARD_SCRIPT.value).toContain(
        `fetch('/host${ALL_HOSTS_PATH}'`,
      );
      expect(LEADERBOARD_SCRIPT.value).toContain(
        `indexOf('<table class="stack leaderboard"')!==0`,
      );
    });

    it('is not for the signed-out, and an outage is a plain 503', async () => {
      const { req, sid } = await app(fakeStore(twenty(), NAMES));
      const out = await req.get('/host/leaderboard/hosts');
      expect(out.status).toBe(302);
      const broken = fakeStore(twenty(), NAMES);
      broken.hostedEvents = vi.fn().mockRejectedValue(new Error('pg down'));
      const down = await app(broken);
      const res = await down.req
        .get('/host/leaderboard/hosts')
        .set('Cookie', down.sid);
      expect(res.status).toBe(503);
      expect(res.text).toBe('Unavailable');
      const early = await app(fakeStore(twenty(), NAMES), {
        snapshot: async () => ({
          hasFinishedFull: async () => false,
          lastFinishedRun: async () => undefined,
          lastCompleteListing: async () => undefined,
        }),
      });
      const notYet = await early.req
        .get('/host/leaderboard/hosts')
        .set('Cookie', early.sid);
      expect(notYet.status).toBe(503);
      expect(sid).toBeTruthy();
    });

    it('both views carry the script, and the link it turns into the fold', async () => {
      const { req, sid } = await app(fakeStore(twenty(), NAMES));
      const all = await req
        .get('/host/leaderboard?view=all')
        .set('Cookie', sid);
      const month = await req.get('/host/leaderboard').set('Cookie', sid);
      expect(all.text).toContain(LEADERBOARD_SCRIPT.value);
      expect(month.text).toContain(LEADERBOARD_SCRIPT.value);
      // The script finds the link by this ending and the fold's words by
      // dropping "Show": without scripting the link works as before.
      expect(all.text).toMatch(/hosts=all"\s*>Show all 20 hosts</);
      expect(LEADERBOARD_SCRIPT.value).toContain('a[href$="hosts=all"]');
    });

    it.each(['/host/leaderboard?view=all', '/host/leaderboard?month=2026-10'])(
      'each row of %s has a button for its details, named for the host',
      async (path) => {
        const { req, sid } = await app(
          fakeStore(EVENTS, { ...NAMES, '1': HOSTILE }),
        );
        const res = await req.get(path).set('Cookie', sid);
        const rows = /<tbody>([\s\S]*?)<\/tbody>/.exec(res.text)?.[1] ?? '';
        const buttons = rows.match(
          /<button type="button" class="row-more" aria-expanded="false" aria-label="Medals and streaks for [^"]+"><\/button>/g,
        );
        expect(buttons).toHaveLength(rowsOf(res.text).length);
        expect(rows).toContain('aria-label="Medals and streaks for Cy"');
        expect(rows).not.toContain('<script>alert(1)');
        // What a phone folds away: medals and streaks, never the three it shows.
        expect(rows).toMatch(/<td class="c-detail" data-label="Running now">/);
        expect(rows).toMatch(/<td class="c-detail" data-label="Best ever">/);
        expect(rows).toMatch(/<td class="c-place" data-label="Place">/);
        expect(rows).toMatch(/<td class="c-events" data-label="Events">/);
      },
    );

    const phoneBlock = () => {
      const css = STYLE.value;
      const start = css.indexOf(
        '@media (max-width:639.98px){\n:root.lb-js table.leaderboard',
      );
      const end = css.indexOf('/* A short fade between pages', start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return css.slice(start, end);
    };

    it('the styles: one line only on a phone where the script ran; the button hidden elsewhere', () => {
      const css = STYLE.value;
      expect(css).toContain(
        'table.leaderboard .c-more,details.all-hosts.phone-only{display:none}',
      );
      const phone = phoneBlock();
      expect(phone).toContain(
        '.lb-js table.leaderboard:not(.award-board) td.c-detail{display:none',
      );
      expect(phone).toContain(
        '.lb-js table.leaderboard:not(.award-board) tr.open td.c-detail{display:flex;gap:var(--s2)}',
      );
      expect(phone).toContain(
        '.lb-js table.leaderboard:not(.award-board) td.c-more{display:block}',
      );
      expect(phone).toContain(
        '.row-more{display:grid;place-items:center;width:var(--tap);height:var(--tap)',
      );
      // The script sets the class these rules wait for; not the browser's
      // "scripting" media feature, which is true even when a script failed.
      expect(LEADERBOARD_SCRIPT.value).toContain(
        "document.documentElement.classList.add('lb-js')",
      );
      expect(css).not.toContain('scripting:enabled){\n:root');
    });

    it('the award boards keep their labelled cards: every one-line rule leaves them out', () => {
      const rules = phoneBlock()
        .split('}')
        .map((rule) => rule.split('{')[0])
        .flatMap((selectors) => selectors.split(','))
        .filter((selector) => selector.includes('table.leaderboard'));
      expect(rules.length).toBeGreaterThan(15);
      rules.forEach((selector) => {
        expect(selector).toContain(
          '.lb-js table.leaderboard:not(.award-board)',
        );
      });
    });

    it("on a phone the computer's fold is hidden and the phone's shown", () => {
      const block =
        /@media \(max-width:639\.98px\)\{table\.leaderboard tr\.phone-only\{display:block\}([\s\S]*?)\}\}/.exec(
          STYLE.value,
        )?.[1] ?? '';
      expect(block).toContain('details.all-hosts.desktop-only{display:none}');
      expect(block).toContain('details.all-hosts.phone-only{display:block}');
    });

    it('the row arrow stays a plain arrow after a tap, and under the pointer', () => {
      expect(phoneBlock()).toContain(
        ':root:root button.row-more:hover,:root:root button.row-more:active{background:transparent;color:var(--muted);border:0}',
      );
    });

    it('a long name wraps on its own line and is never cut; the "You" badge stays whole; an empty medal line is left out', async () => {
      const phone = phoneBlock();
      // What is cut is the name's own <bdi>, which takes the name's
      // direction: a right-to-left name keeps its start. The box around it
      // and the link are not clipped, so the link's focus ring is whole.
      expect(phone).toContain('td.c-host .who{min-width:0}');
      expect(phone).toContain(
        'td.c-host .who bdi{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      );
      expect(phone).not.toContain('.who{min-width:0;overflow:hidden');
      expect(phone).not.toContain('outline-offset:-2px');
      // With the marks on their own line the name has the row to itself:
      // every name wraps and none is cut.
      expect(phone).toContain(
        'td.c-host .l1 .who bdi{overflow:visible;white-space:normal;overflow-wrap:break-word}',
      );
      // On the narrowest phones the viewer's badge drops under their name.
      expect(phone).toContain(
        '@media (max-width:359.98px){.lb-js table.leaderboard:not(.award-board) tr.you-row td.c-host .l1{flex-wrap:wrap}',
      );
      expect(phone).toContain('td.c-host .badge{flex:none}');
      // On paper no arrow; under a pointer the arrow darkens.
      expect(phone).toMatch(/@media print\{[^@]*td\.c-more\{display:none\}/);
      expect(phone).toContain(
        '@media (hover:hover){:root:root button.row-more:hover{color:var(--fg)}}',
      );
      expect(phone).toContain('tr.open td.c-detail:empty{display:none}');
      expect(phone).not.toContain('td.c-detail:last-of-type');
      // On paper every row shows its details and no arrow.
      expect(phone).toMatch(
        /@media print\{\.lb-js table\.leaderboard:not\(\.award-board\) td\.c-detail\{display:block\}/,
      );
    });

    it('a medalist name wider than the card is cut, not pushed off the page', () => {
      const css = STYLE.value;
      expect(css).toContain(
        '.archive-medalist{display:inline-flex;align-items:baseline;gap:.3em;max-width:100%;',
      );
      // Only the name is cut, by its own direction; the medal, the "You"
      // badge and the count beside it stay whole.
      expect(css).toContain('.archive-medalist>*{flex:none}');
      expect(css).toContain(
        '.archive-medalist>.who{flex:0 1 auto;min-width:0}',
      );
      expect(css).toContain(
        '.archive-medalist>.who bdi{overflow:hidden;text-overflow:ellipsis}',
      );
      expect(css).not.toMatch(/\.archive-medalist\{[^}]*overflow:hidden/);
    });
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
    // A gap row spans the four columns a computer shows.
    const gaps = table.match(/<tr class="gap-row[^>]*>\s*<td[^>]*>/g) ?? [];
    expect(gaps.length).toBeGreaterThan(0);
    gaps.forEach((gap) => {
      expect(gap).toContain('<td colspan="4" class="gap-cell">');
    });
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

/** The stylesheet's rules that apply at a width, in order, from `min-width` and `max-width` blocks. */
function rulesAt(css: string, width: number): string {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let out = '';
  let at = 0;
  while (at < plain.length) {
    const start = plain.indexOf('@media', at);
    if (start < 0) {
      return out + plain.slice(at);
    }
    out += plain.slice(at, start);
    const open = plain.indexOf('{', start);
    let end = open + 1;
    for (let depth = 1; depth > 0 && end < plain.length; end += 1) {
      depth += { '{': 1, '}': -1 }[plain[end]] ?? 0;
    }
    const query = plain.slice(start + '@media'.length, open).trim();
    const widths = /^(?:\((?:min|max)-width:[\d.]+px\)(?: and )?)+$/.test(
      query,
    );
    const fits = [...query.matchAll(/\((min|max)-width:([\d.]+)px\)/g)].every(
      ([, side, px]) => {
        const edge = Number(px);
        return side === 'min' ? width >= edge : width <= edge;
      },
    );
    if (widths && fits) {
      out += plain.slice(open + 1, end - 1);
    }
    at = end;
  }
  return out;
}

describe('the hosts table by width', () => {
  /** What the last rule for exactly this selector says at a width. */
  const last = (width: number, selector: string, property: string) =>
    [...rulesAt(STYLE.value, width).matchAll(/([^{}]*)\{([^{}]*)\}/g)]
      .filter(([, selectors]) =>
        selectors.split(',').some((one) => one.trim() === selector),
      )
      .flatMap(([, , body]) => body.split(';'))
      .map((line) => line.split(':'))
      .filter(([name]) => name.trim() === property)
      .pop()?.[1];
  const TABLE = 'table.leaderboard:not(.award-board)';
  /** The set columns (place, streaks, events) in px, at a root text size. */
  const columns = (width: number, text: number) =>
    [1, 3, 4].map((n) => {
      const value = last(width, `${TABLE} th:nth-child(${n})`, 'width');
      const m = /^(?:min\()?([\d.]+)rem(?:,([\d.]+)vw(?: - (\d+)px)?\))?$/.exec(
        value ?? '',
      );
      return Math.min(
        Number(m?.[1]) * text,
        m?.[2] ? (Number(m[2]) * width) / 100 - Number(m[3] ?? 0) : Infinity,
      );
    });

  it.each([
    [640, '86px'],
    [768, '86px'],
    [1023, '86px'],
    [1024, '65px'],
    [1280, '65px'],
  ])(
    'at %ipx a grey row is as tall as a host row there: %s',
    (width, height) => {
      expect(last(width, 'table.leaderboard tr.ph', 'height')).toBe(height);
    },
  );

  it.each([640, 768, 1023])(
    'at %ipx the columns keep set widths, so a long name wraps in its own cell',
    (width) => {
      expect(last(width, TABLE, 'table-layout')).toBe('fixed');
      expect(last(width, TABLE, 'width')).toBe('100%');
      // At the normal text size: 4rem, 12rem and 5rem.
      expect(columns(width, 16)).toEqual([64, 192, 80]);
      expect(last(width, `${TABLE} td.c-host`, 'overflow-wrap')).toBe(
        'anywhere',
      );
    },
  );

  it.each([
    [640, [90, 190, 110]],
    [768, [110, 240, 130]],
    [834, [120, 270, 145]],
    [1023, [125, 350, 155]],
  ])(
    'at %ipx with text twice as large, the name keeps room beside the other columns, and they keep theirs',
    (width, atLeast) => {
      columns(width, 32).forEach((px, i) => {
        expect(px).toBeGreaterThanOrEqual(atLeast[i]);
      });
      const others = columns(width, 32).reduce((sum, px) => sum + px, 0);
      // The page and its card take up to 98px; two letters are some 40px.
      expect(width - 98 - others).toBeGreaterThan(130);
      // What no longer fits its narrower column wraps inside it.
      expect(last(width, `${TABLE} th:nth-child(3)`, 'white-space')).toBe(
        'normal',
      );
      expect(last(width, `${TABLE} td.c-st .marks`, 'flex-wrap')).toBe('wrap');
      // Both may use the cell's own padding first, so at the normal text size
      // they stay on one line (Potluck's letters are the widest).
      expect(last(width, `${TABLE} th:nth-child(3)`, 'padding-right')).toBe(
        'var(--s1)',
      );
      expect(last(width, `${TABLE} td.c-st .marks`, 'margin-right')).toBe(
        'calc(-1*var(--s3))',
      );
    },
  );

  it.each([390, 639, 1024, 1280])(
    'at %ipx the columns are not fixed',
    (width) => {
      expect(last(width, TABLE, 'table-layout')).toBeUndefined();
    },
  );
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
