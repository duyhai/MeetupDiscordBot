import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LeaderboardEvent } from '../../../src/lib/leaderboard/standings.js';
import {
  DashboardPageDeps,
  registerAllProtectedRoutes,
} from '../../../src/web/routes/dashboardPages.js';
import { parseMinimum, parseYear } from '../../../src/web/routes/topHosts.js';
import type { DashboardDeps } from '../../../src/web/dashboardRouter.js';
import { closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  fakeOrganizerDeps,
  fakePageDeps,
  leaderboardOf,
} from './pageFakes.js';

afterEach(closeServers);

const PAGE = '/dashboard/top-hosts';
const HOSTILE = '<script>alert(1)</script>"><img src=x>';
const NAMES = { '1': 'Bea', '2': HOSTILE, '3': 'Cy', '4': 'Ann' };

let seq = 0;
/** An event on a Pacific day (the store computes the day in SQL). */
const ev = (
  day: string,
  hostIds: string[],
  title = 'Games',
): LeaderboardEvent => {
  seq += 1;
  return { id: String(seq), title, status: 'PAST', hostIds, day };
};

// Host 1 since 2024, 2 and 4 new in 2025, 3 new in 2026.
const EVENTS = [
  ev('2024-12-31', ['1']),
  ev('2025-01-01', ['1', '2']),
  ev('2025-05-01', ['2'], 'Hike (cancelled)'),
  ev('2025-05-02', ['3'], '[Open House] Drop in'),
  ev('2025-06-01', ['1', '4']),
  ev('2025-12-31', ['1', '4']),
  ev('2026-03-04', ['3', '1']),
  ev('2026-04-05', ['4']),
];

async function setup(
  leaderboard: DashboardPageDeps['leaderboard'] = leaderboardOf(EVENTS, NAMES),
  over: Partial<DashboardDeps> = {},
) {
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({ leaderboard }),
      }),
    ...over,
  });
  return { req };
}

async function get(
  query = '',
  leaderboard?: DashboardPageDeps['leaderboard'],
): Promise<string> {
  const { req } = await setup(leaderboard);
  const res = await req.get(PAGE + query).set('Cookie', await signIn(req));
  expect(res.status).toBe(200);
  return res.text;
}

const words = (text: string) =>
  text
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** A column's cells, by its phone label. */
const cells = (text: string, label: string) =>
  [
    ...text.matchAll(
      new RegExp(`data-label="${label}">([\\s\\S]*?)</td>`, 'g'),
    ),
  ].map((m) => words(m[1]));

const href = (query: string) =>
  `href="${PAGE}?${query.replace(/&/g, '&amp;')}"`;

/** One row of box tabs, by its spoken name: [words, address], the one in use without an address. */
const tabs = (text: string, label: string) => {
  const nav =
    new RegExp(`<nav[^>]*aria-label="${label}"[^>]*>([\\s\\S]*?)</nav>`).exec(
      text,
    )?.[1] ?? '';
  return [
    ...nav.matchAll(
      /<(a|strong) (?:href="([^"]*)"|aria-current="true")\s*>([^<]*)</g,
    ),
  ].map(([, , to, label_]) => [
    label_.trim(),
    to === undefined
      ? 'in use'
      : to.replace(/&amp;/g, '&').replace(`${PAGE}?`, ''),
  ]);
};
const LEAST = 'At least this many events';
const formOf = (text: string) =>
  /<form[^>]*class="filters pick"[\s\S]*?<\/form>/.exec(text)?.[0];

describe('top hosts page', () => {
  it('reads only whole years in range, "all", and whole minimums from 1 to 999', () => {
    expect(parseYear('2025', '2024', '2026')).toBe('2025');
    expect(parseYear('2024', '2024', '2026')).toBe('2024');
    expect(parseYear('all', '2024', '2026')).toBe('all');
    const badYears = ['2023', '2027', '25', '2025 ', '-2025', 'ALL', ['2025']];
    [...badYears, undefined].forEach((bad) =>
      expect(parseYear(bad, '2024', '2026')).toBe('2026'),
    );
    expect(parseMinimum('1')).toBe(1);
    expect(parseMinimum('999')).toBe(999);
    expect(parseMinimum('010')).toBe(10);
    const badMinimums = ['0', '000', '1000', '-5', '1.5', '1e2', '', 'x'];
    [...badMinimums, ['5'], undefined].forEach((bad) =>
      expect(parseMinimum(bad)).toBe(1),
    );
  });

  it('signed out goes to sign-in, and someone without a staff role is refused; neither reads anything', async () => {
    const leaderboard = vi.fn(leaderboardOf(EVENTS, NAMES));
    const out = await (await setup(leaderboard)).req.get(PAGE);
    expect(out.status).toBe(302);
    expect(out.headers.location).toBe(
      '/dashboard/login?next=%2Fdashboard%2Ftop-hosts',
    );

    let staff = true;
    let clock = PAGE_NOW.getTime();
    const { req } = await setup(leaderboard, {
      now: () => clock,
      checkAccess: async () => staff,
    });
    const cookie = await signIn(req);
    staff = false;
    clock += 60 * 60_000;
    const refused = await req.get(PAGE).set('Cookie', cookie);
    expect(refused.status).toBe(403);
    expect(refused.text).not.toContain('Bea');
    expect(leaderboard).not.toHaveBeenCalled();
  });

  it('says the short version first and everything else under "How this works"', async () => {
    const text = await get();
    const fold =
      /<details class="ui-collapsible"><summary>\s*<span class="ui-collapsible-title">How this works[\s\S]*?<\/details>/.exec(
        text,
      )?.[0] ?? '';
    expect(words(text.replace(fold, ''))).toContain(
      'Past events, co-hosts included. Updated about once a day.',
    );
    expect(words(fold)).toBe(
      'How this works Counts past events, co-hosts included. Cancelled events and Open Houses are left out. ' +
        'Updated from Meetup about once a day, last on Oct 5, 2026 9:15 AM Pacific.',
    );
  });

  it('box tabs for the year, the hosts and the minimum, each one tap', async () => {
    const text = await get();
    expect(tabs(text, 'Year')).toEqual([
      ['2024', 'year=2024'],
      ['2025', 'year=2025'],
      ['2026', 'in use'],
      ['All time', 'year=all'],
    ]);
    expect(tabs(text, 'Hosts')).toEqual([
      ['All hosts', 'in use'],
      ['First-time hosts', 'year=2026&new=1'],
    ]);
    expect(tabs(text, LEAST)).toEqual([
      ['1', 'in use'],
      ['5', 'year=2026&min=5'],
      ['10', 'year=2026&min=10'],
      ['20', 'year=2026&min=20'],
      ['50', 'year=2026&min=50'],
      ['100', 'year=2026&min=100'],
      ['Other', 'year=2026&other=1'],
    ]);
    // The names in front are for the eye: each row says its own name already.
    ['Year', 'Hosts', 'At least'].forEach((name) =>
      expect(text).toContain(`<span aria-hidden="true">${name}</span>`),
    );
    // The number box waits behind Other.
    expect(formOf(text)).toBeUndefined();
  });

  it('Other opens the number box, says what to type, and keeps the list as it was', async () => {
    const text = await get('?year=2025&min=5&new=1&other=1');
    expect(tabs(text, LEAST).filter(([, to]) => to === 'in use')).toEqual([
      ['Other', 'in use'],
    ]);
    expect(tabs(text, LEAST)[1]).toEqual(['5', 'year=2025&min=5&new=1']);
    expect(words(text)).toContain('with at least 5 events in 2025.');
    const form = formOf(text) ?? '';
    expect(words(form)).toBe('At least this many events (1 to 999) Show');
    expect(form).toMatch(/name="min"[\s\S]*value="5"/);
    expect(form).toMatch(/min="1"\s+max="999"/);
    expect(form).not.toContain('name="other"');
    // The other rows close it again.
    expect(tabs(text, 'Year')[0]).toEqual(['2024', 'year=2024&min=5&new=1']);
    // Only "1" opens it.
    expect(formOf(await get('?other=yes'))).toBeUndefined();
  });

  it('the way to Other keeps the year, the minimum and first-time hosts', async () => {
    const text = await get('?year=2025&min=5&new=1');
    expect(tabs(text, LEAST).at(-1)).toEqual([
      'Other',
      'year=2025&min=5&new=1&other=1',
    ]);
  });

  it('an address with any other minimum shows Other in use with that number', async () => {
    const text = await get('?year=2025&min=2');
    expect(tabs(text, LEAST).filter(([, to]) => to === 'in use')).toEqual([
      ['Other', 'in use'],
    ]);
    expect(formOf(text)).toMatch(/name="min"[\s\S]*value="2"/);
  });

  it('shows the current year by default: counts, first hosted dates, who is new, and Meetup links', async () => {
    const text = await get();
    expect(words(text)).toContain('3 hosts with at least 1 event in 2026.');
    expect(cells(text, 'Place')).toEqual(['1', '1', '1']);
    expect(cells(text, 'Host')).toEqual(['Ann', 'Bea', 'Cy New host']);
    expect(cells(text, 'Events')).toEqual(['1', '1', '1']);
    expect(cells(text, 'First hosted')).toEqual([
      'Jun 1, 2025',
      'Dec 31, 2024',
      'Mar 4, 2026',
    ]);
    expect(words(text)).toContain(
      'New host means their first counted event was in 2026.',
    );
    expect(text).toContain('href="https://www.meetup.com/members/4/"');
  });

  it('a past year counts its own days only, marks who was new then, and escapes names', async () => {
    const text = await get('?year=2025');
    expect(cells(text, 'Place')).toEqual(['1', '2', '3']);
    expect(cells(text, 'Events')).toEqual(['3', '2', '1']);
    expect(cells(text, 'Host').slice(0, 2)).toEqual(['Bea', 'Ann New host']);
    expect(cells(text, 'Host')[2]).toContain('New host');
    expect(text).not.toContain('<script>alert');
    expect(text).toContain('&lt;script&gt;');
  });

  it('?min= narrows the list, and the count says so, singular and empty too', async () => {
    expect(words(await get('?year=2025&min=2'))).toContain(
      '2 hosts with at least 2 events in 2025.',
    );
    const three = await get('?year=2025&min=3');
    expect(words(three)).toContain('1 host with at least 3 events in 2025.');
    expect(cells(three, 'Host')).toEqual(['Bea']);
    const none = await get('?year=2025&min=4');
    expect(words(none)).toContain('No hosts with at least 4 events in 2025.');
    expect(none).not.toContain('<table');
  });

  it('?new=1 lists first-time hosts, newest first, without places', async () => {
    const text = await get('?year=2025&new=1');
    expect(words(text)).toContain(
      '2 first-time hosts with at least 1 event in 2025.',
    );
    expect(cells(text, 'First hosted')).toEqual(['Jun 1, 2025', 'Jan 1, 2025']);
    expect(text).not.toContain('<th>Place</th>');
    expect(cells(text, 'Place')).toEqual([]);
    expect(words(await get('?year=2025&new=1&min=2'))).toContain(
      '1 first-time host with at least 2 events in 2025.',
    );
    expect(words(await get('?year=2025&new=1&min=3'))).toContain(
      'No first-time hosts with at least 3 events in 2025.',
    );
    // Only "1" turns it on.
    expect(await get('?year=2025&new=yes')).toContain('<th>Place</th>');
  });

  it('?year=all counts every event, with the minimum, no New host badge and no first-time filter', async () => {
    const text = await get('?year=all&new=1');
    expect(words(text)).toContain('4 hosts with at least 1 event, all time.');
    expect(cells(text, 'Place')).toEqual(['1', '2', '3', '3']);
    expect(cells(text, 'Events')).toEqual(['5', '3', '1', '1']);
    expect(cells(text, 'First hosted')[0]).toBe('Dec 31, 2024');
    expect(text).not.toMatch(/New host(?!s)/);
    expect(text).not.toContain('class="badge info">New host<');
    expect(words(text)).not.toMatch(/first-time/i);
    expect(text).not.toContain('new=1');
    expect(text).not.toContain('name="new"');
    // The minimum is kept, and there is a way back to the years.
    const two = await get('?year=all&min=2');
    expect(words(two)).toContain('2 hosts with at least 2 events, all time.');
    expect(two).toContain(href('year=2026&min=2'));
    expect(two).toContain(href('year=all&min=10'));
    expect(two).toMatch(/name="year" value="all"/);
    expect(words(await get('?year=all&min=6'))).toContain(
      'No hosts with at least 6 events, all time.',
    );
  });

  it('every link and the form keep the other choices', async () => {
    const text = await get('?year=2025&min=2&new=1');
    expect(text).toContain(href('year=2024&min=2&new=1'));
    expect(text).toContain(href('year=2026&min=2&new=1'));
    expect(text).toContain(href('year=all&min=2'));
    // 1 is the default and left out.
    expect(text).toContain(href('year=2025&new=1'));
    [5, 10, 20, 50, 100].forEach((n) =>
      expect(text).toContain(href(`year=2025&min=${n}&new=1`)),
    );
    expect(text).toContain(href('year=2025&min=2'));
    const form = formOf(text);
    expect(form).toContain('method="get"');
    expect(form).toContain(`action="${PAGE}"`);
    expect(form).toMatch(/name="year" value="2025"/);
    expect(form).toMatch(/name="new" value="1"/);
    expect(form).toMatch(/name="min"[\s\S]*value="2"/);
    const all = await get('?year=2025&min=2');
    expect(all).toContain(href('year=2025&min=2&new=1'));
    expect(all).not.toContain('name="new"');
  });

  it('stops at the first hosted year and the current one, whichever is shown', async () => {
    const pages = await Promise.all(
      ['', '?year=2024', '?year=all'].map((query) => get(query)),
    );
    pages.forEach((text) =>
      expect(tabs(text, 'Year').map(([label]) => label)).toEqual([
        '2024',
        '2025',
        '2026',
        'All time',
      ]),
    );
  });

  it('bad values fall back and are never echoed', async () => {
    const text = await get(
      '?year=%3Cx%3E&year=2025&min=%22%3E%3Cx%3E&new[a]=1',
    );
    expect(words(text)).toContain('3 hosts with at least 1 event in 2026.');
    expect(text).not.toContain('<x>');
    expect(text).not.toContain('&lt;x&gt;');
  });

  it('the year turns at Pacific midnight, and a new year with no events says so', async () => {
    const at = (iso: string) =>
      leaderboardOf(EVENTS, NAMES, () => new Date(iso));
    expect(words(await get('', at('2027-01-01T07:59:00Z')))).toContain(
      'in 2026.',
    );
    const after = await get('', at('2027-01-01T08:00:00Z'));
    expect(words(after)).toContain('No hosted events in 2027 yet.');
    expect(after).toContain('year=2026');
    expect(after).not.toContain('<table');
  });

  it('with no events at all, both views say so', async () => {
    expect(words(await get('', leaderboardOf([])))).toContain(
      'No hosted events in 2026 yet.',
    );
    expect(words(await get('?year=all', leaderboardOf([])))).toContain(
      'No hosted events yet.',
    );
  });

  it('lists every matching host, with no cut-off, and says when names are missing', async () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      ev('2026-02-03', [String(500 + i)]),
    );
    const text = await get('', leaderboardOf(many));
    expect(cells(text, 'Host')).toHaveLength(60);
    expect(words(text)).toContain('Missing host names appear after');
  });

  it('before the first full snapshot: says so, with no table', async () => {
    const text = await get('', async () => ({ ready: false }));
    expect(words(text)).toContain(
      'Nothing to show yet. This page fills in once the first full copy of the group’s events has finished.',
    );
    expect(text).not.toContain('<table');
    expect(text).not.toContain('<form method="get"');
  });

  it('503 when the read fails, without the error text', async () => {
    const { req } = await setup(async () => {
      throw new Error('password authentication failed');
    });
    const res = await req.get(PAGE).set('Cookie', await signIn(req));
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('password');
  });
});
