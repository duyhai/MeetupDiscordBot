import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DashboardPageDeps } from '../../../src/web/routes/dashboardPages.js';
import { headlines, percent } from '../../../src/lib/retention/retention.js';
import { renderHomeReports } from '../../../src/web/routes/home.js';
import { closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  eventRequestRow,
  fakeEventRequests,
  fakeIdentity,
  fakePageDeps,
  fakePromotedHosts,
  fakeSnapshots,
  fakeSuspensions,
  fakeWorkspace,
  hofPayload,
  noShowPayload,
  retentionView,
  seedRow,
  workspaceRow,
} from './pageFakes.js';

afterEach(closeServers);

const NOW = new Date('2026-12-23T20:00:00Z');
const NOV = { year: 2026, month: 11 };
const DEC = { year: 2026, month: 12 };
const MOD = {
  userId: '123456789012345678',
  username: 'sample.staff',
  csrfToken: 'sample-token',
  staffRoles: ['moderator' as const],
};
const LEAD = {
  userId: '123456789012345678',
  username: 'sample.staff',
  csrfToken: 'sample-token',
  staffRoles: ['leadership' as const],
};
const setUp = (period: typeof DEC) => ({
  period,
  snapshotId: 1,
  snapshotBuiltAt: NOW,
  syncedAt: NOW,
});
const builtAt = new Date('2026-12-23T16:03:00Z');
const reports = () => [
  seedRow('hall_of_fame', DEC, hofPayload(), {
    summary: { events: 12, hosts: 7, newHosts: 1 },
    builtAt,
  }),
  seedRow('no_show', DEC, noShowPayload(), { builtAt }),
  seedRow('hall_of_fame', NOV, hofPayload()),
  seedRow('no_show', NOV, noShowPayload()),
];
const no = (id: number, period: typeof DEC, status: 'new' | 'on_hold') =>
  workspaceRow({ id, period, memberId: String(id), status });

/** The approved pictures' numbers, all made up. */
function busy(over: Partial<DashboardPageDeps> = {}) {
  const suspensions = fakeSuspensions();
  suspensions.countEndingBy.mockResolvedValue({
    count: 1,
    first: '2026-12-26',
  });
  const identity = fakeIdentity();
  identity.countChangesSince.mockResolvedValue(3);
  const pending = ['Sample board game night', 'Sample hike', 'Sample tea'].map(
    (title, i) =>
      eventRequestRow({
        id: String(i + 1),
        title,
        createdAt: new Date(NOW.getTime() - (2 - i) * 86_400_000),
      }),
  );
  return fakePageDeps({
    now: () => NOW,
    snapshots: async () => fakeSnapshots(reports()),
    workspace: async () =>
      fakeWorkspace({
        rows: [
          ...[1, 2, 3, 4].map((id) => no(id, DEC, 'new')),
          no(5, DEC, 'on_hold'),
          no(6, NOV, 'new'),
        ],
        months: [setUp(NOV), setUp(DEC)],
        events: [],
      }),
    suspensions: async () => suspensions,
    identity: async () => identity,
    eventRequests: async () => fakeEventRequests(pending),
    promotedHosts: async () => fakePromotedHosts(),
    promotionReady: () => ({
      candidates: [
        { meetupMemberId: '1' } as never,
        { meetupMemberId: '2' } as never,
      ],
      seen: new Map(),
      uncounted: 0,
    }),
    retentionReady: () => retentionView(),
    ...over,
  });
}

const quiet = () =>
  busy({
    workspace: async () =>
      fakeWorkspace({
        rows: [],
        months: [setUp(NOV), setUp(DEC)],
        events: [],
      }),
    suspensions: async () => fakeSuspensions(),
    identity: async () => fakeIdentity(),
    eventRequests: async () => fakeEventRequests([]),
    promotionReady: () => ({ candidates: [], seen: new Map(), uncounted: 0 }),
  });

async function home(
  deps: DashboardPageDeps,
  viewer: Parameters<typeof renderHomeReports>[1],
) {
  const made = await renderHomeReports(deps, viewer);
  const out = (made?.cards.value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/> </g, '><');
  /** Each row as "title / about / button", first with a filled button. */
  const rows = [
    ...out.matchAll(
      /<strong>([^<]*)<\/strong><span class="muted">(.*?)<\/span><\/div><a class="(button[^"]*)" href="([^"]*)" ?>([^<]*)</g,
    ),
  ].map(
    (m) =>
      `${m[1]} / ${m[2].replace(/<[^>]*>/g, '').trim()} / ${m[5]} / ${m[4]}${m[3] === 'button' ? ' *' : ''}`,
  );
  return { out, rows, note: made?.note, counts: made?.counts };
}

describe('Home, what needs a moderator', () => {
  it('lists the four approved rows, the first with the filled button', async () => {
    const { rows, note } = await home(busy(), MOD);
    expect(rows).toEqual([
      '4 no-shows to review / December so far · 1 more on hold / Open workspace / /dashboard/no-shows/2026-12 *',
      '1 no-show left from November / The month closed 22 days ago / Finish November / /dashboard/no-shows/2026-11',
      '1 suspension ends this week / Ends Sat, Dec 26 / View / /dashboard/suspensions',
      '3 name or photo changes since yesterday / Nothing to do unless one looks wrong / Look / /dashboard/identity',
    ]);
    expect(note).toBe('4 things need you');
  });

  it('has none of the leadership parts', async () => {
    const { out } = await home(busy(), MOD);
    expect(out).not.toContain('The group this month');
    expect(out).not.toContain('ready for promotion');
    // The waiting requests are still here, folded.
    expect(out).toContain('3 waiting');
  });
});

describe('Home, what needs leadership', () => {
  it('lists the three approved rows', async () => {
    const { rows, note } = await home(busy(), LEAD);
    expect(rows).toEqual([
      '3 event requests waiting / Oldest asked 2 days ago · Sample board game night / Review requests / /dashboard/hosts/requests *',
      '2 hosts ready for promotion / Both hosted 20 or more events in 18 months / Review / /dashboard/hosts/promotion',
      // The menu's number, and how much of it is last month's.
      '5 no-shows to review / 4 in December so far, 1 left from November' +
        ' · moderators are on it / Open workspace / /dashboard/no-shows/2026-12',
    ]);
    expect(note).toBe('3 things need you');
  });

  it('someone who is both gets the leadership version', async () => {
    const { rows } = await home(busy(), {
      ...LEAD,
      staffRoles: ['moderator', 'leadership'],
    });
    expect(rows[0]).toContain('event requests waiting');
  });

  it('someone who is both is a moderator too: the no-shows are theirs', async () => {
    const both = {
      ...LEAD,
      staffRoles: ['moderator' as const, 'leadership' as const],
    };
    const { out, rows } = await home(busy(), both);
    expect(out).not.toContain('moderators are on it');
    expect(rows[2]).toBe(
      '5 no-shows to review / 4 in December so far, 1 left from November · 1 more on hold / Open workspace / /dashboard/no-shows/2026-12',
    );
  });

  it('with nothing left from last month, one month is enough to say', async () => {
    const { rows, counts } = await home(
      busy({
        workspace: async () =>
          fakeWorkspace({
            rows: [no(1, DEC, 'new')],
            months: [setUp(NOV), setUp(DEC)],
            events: [],
          }),
      }),
      LEAD,
    );
    expect(rows[2]).toBe(
      '1 no-show to review / December so far · moderators are on it / Open workspace / /dashboard/no-shows/2026-12',
    );
    expect(counts?.workspace).toBe(1);
  });

  it('with nothing to do this month, says what last month left', async () => {
    const { rows } = await home(
      busy({
        workspace: async () =>
          fakeWorkspace({
            rows: [no(6, NOV, 'new')],
            months: [setUp(NOV), setUp(DEC)],
            events: [],
          }),
      }),
      LEAD,
    );
    expect(rows[2]).toBe(
      '1 no-show left from November / The month closed 22 days ago / Finish November / /dashboard/no-shows/2026-11',
    );
  });

  it('came back is the second event within 90 days', async () => {
    const { out } = await home(busy(), LEAD);
    const { second90, third90 } = headlines(retentionView());
    expect(percent(second90.rate)).not.toBe(percent(third90.rate));
    expect(out).toContain(
      `<dt>came back</dt><dd>${percent(second90.rate)}%</dd>`,
    );
  });

  it("shows the group's three numbers and says what they mean", async () => {
    const { out } = await home(busy(), LEAD);
    expect(out).toContain('<dt>events</dt><dd>12</dd>');
    expect(out).toContain('<dt>hosts, 1 new</dt><dd>7</dd>');
    expect(out).toMatch(/<dt>came back<\/dt><dd>\d+%<\/dd>/);
    expect(out).toContain('within 90 days of their first');
  });

  it('a number that is not there says so, never 0', async () => {
    const promotionCandidates = vi.fn();
    const retention = vi.fn();
    const { out } = await home(
      busy({
        snapshots: async () => fakeSnapshots([]),
        retentionReady: () => undefined,
        promotionReady: () => undefined,
        promotionCandidates,
        retention,
      }),
      LEAD,
    );
    expect(out).toContain('<dt>events, not built yet</dt><dd>–</dd>');
    expect(out).toContain('open Retention</a></dt><dd>–</dd>');
    expect(out).not.toMatch(
      /<dd>0%?<\/dd><\/div><\/dl><\/div><div class="card home-folds"/,
    );
    // The slow reads are never started from here: a plain link instead.
    expect(out).toContain('See who is ready for promotion</a>');
    expect(promotionCandidates).not.toHaveBeenCalled();
    expect(retention).not.toHaveBeenCalled();
  });
});

describe('Home, both roles', () => {
  it('50 of anything reads 50+, as in the menu', async () => {
    const suspensions = fakeSuspensions();
    suspensions.countEndingBy.mockResolvedValue({
      count: 50,
      first: '2026-12-26',
    });
    const identity = fakeIdentity();
    identity.countChangesSince.mockResolvedValue(50);
    const many = Array.from({ length: 50 }, (_, i) => i + 1);
    const deps = busy({
      suspensions: async () => suspensions,
      identity: async () => identity,
      workspace: async () =>
        fakeWorkspace({
          rows: many.flatMap((id) => [
            no(id, DEC, 'new'),
            no(id + 100, NOV, 'new'),
          ]),
          months: [setUp(NOV), setUp(DEC)],
          events: [],
        }),
      eventRequests: async () =>
        fakeEventRequests(many.map((id) => eventRequestRow({ id: `${id}` }))),
      promotionReady: () => ({
        candidates: many.map((id) => ({ meetupMemberId: `${id}` }) as never),
        seen: new Map(),
        uncounted: 0,
      }),
    });
    const titles = async (viewer: typeof MOD | typeof LEAD) =>
      (await home(deps, viewer)).rows.map((r) => r.split(' / ')[0]);
    expect(await titles(MOD)).toEqual([
      '50+ no-shows to review',
      '50+ no-shows left from November',
      '50+ suspensions end this week',
      '50+ name or photo changes since yesterday',
    ]);
    expect(await titles(LEAD)).toEqual([
      '50+ event requests waiting',
      '50+ hosts ready for promotion',
      '50+ no-shows to review',
    ]);
  });

  it("asks for this week's days and for changes since yesterday began", async () => {
    const suspensions = fakeSuspensions();
    const identity = fakeIdentity();
    await home(
      busy({
        suspensions: async () => suspensions,
        identity: async () => identity,
      }),
      MOD,
    );
    expect(suspensions.countEndingBy.mock.calls[0].slice(0, 2)).toEqual([
      '2026-12-23',
      '2026-12-29',
    ]);
    // Midnight Pacific on December 22.
    expect(identity.countChangesSince.mock.calls[0][0]).toEqual(
      new Date('2026-12-22T08:00:00Z'),
    );
  });

  it('a former Community Host can be ready again', async () => {
    const promoted = fakePromotedHosts();
    vi.spyOn(promoted, 'list').mockResolvedValue([
      { meetupMemberId: '1', active: true },
      { meetupMemberId: '2', active: false },
    ] as never);
    const { rows } = await home(
      busy({ promotedHosts: async () => promoted }),
      LEAD,
    );
    expect(rows[1]).toContain('1 host ready for promotion / Hosted 20 or more');
  });

  it('name changes that cannot be counted say so, and are unknown in the menu', async () => {
    const identity = fakeIdentity();
    identity.countChangesSince.mockRejectedValue(new Error('down'));
    const { out, counts } = await home(
      busy({ identity: async () => identity }),
      MOD,
    );
    expect(out).toContain("Name and photo changes can't be counted right now.");
    expect(counts?.identity).toBe('unknown');
  });

  it('the promotion link is for leadership only', async () => {
    const { out } = await home(busy({ promotionReady: () => undefined }), MOD);
    expect(out).not.toContain('See who is ready for promotion');
  });

  it('waits 0.8 s at most for the new counts', async () => {
    vi.useFakeTimers();
    try {
      const never = () => new Promise<never>(() => undefined);
      const suspensions = fakeSuspensions();
      suspensions.countEndingBy.mockImplementation(never);
      const identity = fakeIdentity();
      identity.countChangesSince.mockImplementation(never);
      const promoted = fakePromotedHosts();
      vi.spyOn(promoted, 'list').mockImplementation(never);
      const done = vi.fn();
      const seen = home(
        busy({
          suspensions: async () => suspensions,
          identity: async () => identity,
          promotedHosts: async () => promoted,
        }),
        MOD,
      );
      void seen.then(done);
      await vi.advanceTimersByTimeAsync(799);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledTimes(1);
      expect((await seen).counts).toEqual({
        workspace: 5,
        suspensions: 'unknown',
        identity: 'unknown',
        hostRequests: 3,
        hostPromotion: 'unknown',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a moderator', MOD],
    ['leadership', LEAD],
  ])('nothing waiting says so, for %s', async (_who, viewer) => {
    const { out, note, rows } = await home(quiet(), viewer);
    expect(out).toContain('Nothing needs you right now');
    expect(out).not.toContain('Needs you');
    expect(rows).toEqual([]);
    expect(note).toBe('');
  });

  it('the counts for the menu are the rows’ own numbers', async () => {
    const expected = {
      workspace: 5,
      suspensions: 1,
      identity: 3,
      hostRequests: 3,
      hostPromotion: 2,
    };
    expect((await home(busy(), MOD)).counts).toEqual(expected);
    expect((await home(busy(), LEAD)).counts).toEqual(expected);
  });

  it('a count that failed says so, is not a thing that needs you, and is unknown in the menu', async () => {
    const down = async () => {
      throw new Error('db down: secret');
    };
    const mod = await home(busy({ suspensions: down }), MOD);
    expect(mod.out).toContain(
      "Suspensions ending this week can't be counted right now.",
    );
    expect(mod.note).toBe('3 things need you · 1 could not be checked');
    expect(mod.counts?.suspensions).toBe('unknown');
    expect(mod.out).not.toContain('secret');
    const lead = await home(
      busy({ eventRequests: down, workspace: down, promotedHosts: down }),
      LEAD,
    );
    expect(lead.rows).toEqual([]);
    expect(lead.note).toBe('3 could not be checked');
    expect(lead.out).not.toContain('Nothing needs you');
    expect(lead.counts).toMatchObject({
      workspace: 'unknown',
      hostRequests: 'unknown',
      hostPromotion: 'unknown',
    });
  });

  it('the months are folded, named as in the picture', async () => {
    const { out } = await home(busy(), MOD);
    expect(out).toContain(
      '<details class="ui-collapsible"><summary>' +
        '<span class="ui-collapsible-title">December reports</span>' +
        '<span class="ui-collapsible-meta">built today 8:03 AM</span>',
    );
    expect(out).toContain(
      '<details class="ui-collapsible"><summary>' +
        '<span class="ui-collapsible-title">November</span>' +
        '<span class="ui-collapsible-meta">1 to do</span>',
    );
    expect(out).not.toMatch(/<details[^>]* open/);
  });

  it('reads what it read before, plus one query for each new count', async () => {
    const snapshots = fakeSnapshots(reports());
    const identity = fakeIdentity();
    const suspensions = fakeSuspensions();
    const requests = fakeEventRequests([]);
    const workspace = fakeWorkspace();
    const promoted = fakePromotedHosts();
    const list = vi.spyOn(promoted, 'list');
    await home(
      busy({
        snapshots: async () => snapshots,
        identity: async () => identity,
        suspensions: async () => suspensions,
        eventRequests: async () => requests,
        workspace: async () => workspace,
        promotedHosts: async () => promoted,
      }),
      LEAD,
    );
    // As before.
    expect(snapshots.getCurrentMeta).toHaveBeenCalledTimes(4);
    expect(workspace.statusCounts).toHaveBeenCalledTimes(1);
    expect(workspace.monthState).toHaveBeenCalledTimes(2);
    expect(requests.listByStatus).toHaveBeenCalledTimes(1);
    expect(identity.listChangesPage).toHaveBeenCalledTimes(1);
    // New: three counts.
    expect(suspensions.countEndingBy).toHaveBeenCalledTimes(1);
    expect(identity.countChangesSince).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(requests.countByStatus).not.toHaveBeenCalled();
    expect(suspensions.countByState).not.toHaveBeenCalled();
  });

  it('through the router: the greeting, the note, and the menu counts', async () => {
    const { req } = await makeApp({
      staffRoles: async () => ['moderator'],
      homeReports: (viewer) => renderHomeReports(busy(), viewer),
    });
    const cookie = await signIn(req);
    const res = await req.get('/dashboard/').set('Cookie', cookie);
    expect(res.text).toMatch(/<h1>Hi, <bdi>[^<]+<\/bdi><\/h1>/);
    expect(res.text).toContain('4 things need you');
    expect(res.text).toContain('5 to review, this month and last');
    expect(res.text).toContain('Organizer login and the Wrapped jobs');
  });
});

describe('Home, no-show marks to decide', () => {
  const marks = (over: Record<string, unknown> = {}) => ({
    on: vi.fn(async () => true),
    live: vi.fn(),
    decide: vi.fn(),
    forgive: vi.fn(),
    waiting: vi.fn(async () => ({ count: 2, oldest: NOV })),
    ...over,
  });
  const at = (noShowMarks: unknown, over: Partial<DashboardPageDeps> = {}) =>
    busy({
      noShowMarks: noShowMarks as DashboardPageDeps['noShowMarks'],
      isLeadership: async () => true,
      ...over,
    });
  const line = (rows: string[]) => rows.filter((r) => r.includes('to decide'));

  it('leadership has one line more, to the oldest month; the menu number stays', async () => {
    const before = await home(busy(), LEAD);
    const { rows, counts, note, out } = await home(at(marks()), LEAD);
    // Nothing is lost by waiting a day: not the red dot.
    expect(out).toMatch(/dot soon[^>]*>(?:(?!needs-row).)*2 no-show marks/);
    expect(line(rows)).toEqual([
      '2 no-show marks to decide / Our site and Meetup say different things / Decide / /dashboard/no-shows/2026-11#marks',
    ]);
    expect(rows).toHaveLength(before.rows.length + 1);
    expect(counts).toEqual(before.counts);
    expect(note).not.toBe(before.note);
  });

  it('one', async () => {
    const { rows } = await home(
      at(marks({ waiting: async () => ({ count: 1, oldest: DEC }) })),
      LEAD,
    );
    expect(line(rows)[0]).toContain('1 no-show mark to decide');
  });

  it.each([
    ['a moderator', marks(), MOD, {}],
    ['no longer a leader', marks(), LEAD, { isLeadership: async () => false }],
    ['the switch off', marks({ on: vi.fn(async () => false) }), LEAD, {}],
  ])('nothing, and nothing counted: %s', async (_n, m, viewer, over) => {
    const { out } = await home(at(m, over), viewer);
    expect(out).not.toContain('to decide');
    expect(m.waiting).not.toHaveBeenCalled();
  });

  it('none waiting: no line; a failed count says so and is never 0', async () => {
    const none = await home(
      at(marks({ waiting: async () => ({ count: 0 }) })),
      LEAD,
    );
    expect(none.out).not.toContain('to decide');
    const failed = await home(
      at(
        marks({
          waiting: async () => {
            throw new Error('down');
          },
        }),
      ),
      LEAD,
    );
    expect(failed.out).toContain(
      'No-show marks to decide can&#39;t be counted right now.'.replace(
        '&#39;',
        "'",
      ),
    );
    expect(line(failed.rows)).toEqual([]);
  });
});
