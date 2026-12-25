import { Logger } from 'tslog';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  COUNT_FAILED_KEEP_MS,
  COUNT_GIVE_UP_MS,
  COUNT_KEEP_MS,
  COUNT_QUERY_TIMEOUT_MS,
  MENU_COUNTS_DEADLINE_MS,
  UNKNOWN_COUNTS,
  createMenuCounts,
  sideCounts,
  startOfYesterday,
} from '../../src/web/menuCounts.js';
import type { MenuCounts } from '../../src/web/menuCounts.js';
import { settingsPage } from '../../src/web/pages.js';
import { dashboardLocals } from '../../src/web/dashboardRouter.js';
import type { DashboardPageDeps } from '../../src/web/routes/dashboardPages.js';
import { closeServers, makeApp, signIn } from './dashboardHarness.js';
import {
  eventRequestRow,
  fakeEventRequests,
  fakeIdentity,
  fakePageDeps,
  fakePromotedHosts,
  fakeSuspensions,
  fakeWorkspace,
  workspaceRow,
} from './routes/pageFakes.js';

afterEach(closeServers);

const NOW = new Date('2026-10-05T18:00:00Z');
const OCT = { year: 2026, month: 10 };
const candidate = (meetupMemberId: string) =>
  ({ meetupMemberId, name: 'Sample Host' }) as never;

function setup(over: Partial<DashboardPageDeps> = {}) {
  const suspensions = fakeSuspensions();
  suspensions.countEndingBy.mockResolvedValue({
    count: 2,
    first: '2026-10-07',
  });
  const identity = fakeIdentity();
  identity.countChangesSince.mockResolvedValue(3);
  const workspace = fakeWorkspace({
    rows: [
      workspaceRow({ id: 1, period: OCT, memberId: '1', status: 'new' }),
      workspaceRow({ id: 2, period: OCT, memberId: '2', status: 'on_hold' }),
      workspaceRow({ id: 3, memberId: '3', status: 'new' }),
      workspaceRow({ id: 4, memberId: '4', status: 'new' }),
    ],
    months: [],
    events: [],
  });
  const requests = fakeEventRequests([eventRequestRow({})]);
  const deps = fakePageDeps({
    now: () => NOW,
    suspensions: async () => suspensions,
    identity: async () => identity,
    workspace: async () => workspace,
    eventRequests: async () => requests,
    ...over,
  });
  return { deps, suspensions, identity, workspace, requests };
}

describe('the menu counts', () => {
  it('each comes from one cheap read', async () => {
    const promoted = fakePromotedHosts();
    const made = setup({
      promotionReady: () => ({
        candidates: [candidate('1')],
        seen: new Map(),
        uncounted: 0,
      }),
      promotedHosts: async () => promoted,
    });
    expect(await createMenuCounts(made.deps).all()).toEqual({
      workspace: 3,
      suspensions: 2,
      identity: 3,
      hostRequests: 1,
      hostPromotion: 1,
    });
    // Each with the short limit: a slow one is ended by the database.
    expect(made.requests.countByStatus.mock.calls).toEqual([
      [{ timeoutMs: COUNT_QUERY_TIMEOUT_MS }],
    ]);
    expect(promoted.list.mock.calls).toEqual([
      [{ timeoutMs: COUNT_QUERY_TIMEOUT_MS }],
    ]);
    expect(made.workspace.statusCounts).toHaveBeenCalledTimes(1);
    expect(made.workspace.listRows).not.toHaveBeenCalled();
    expect(made.suspensions.countEndingBy).toHaveBeenCalledWith(
      '2026-10-05',
      '2026-10-11',
      { timeoutMs: COUNT_QUERY_TIMEOUT_MS },
    );
    expect(made.identity.countChangesSince).toHaveBeenCalledWith(
      new Date('2026-10-04T07:00:00Z'),
      { timeoutMs: COUNT_QUERY_TIMEOUT_MS },
    );
    expect(made.identity.listChangesPage).not.toHaveBeenCalled();
    expect(made.requests.listByStatus).not.toHaveBeenCalled();
  });

  describe('no-shows still to do, this month and last together (N58)', () => {
    const NOV = { year: 2026, month: 11 };
    const DEC = { year: 2026, month: 12 };
    const open = (period: typeof NOV, n: number) =>
      Array.from({ length: n }, (_, i) =>
        workspaceRow({
          id: period.month * 100 + i,
          period,
          memberId: `${period.month * 100 + i}`,
          status: 'new',
        }),
      );
    const DECEMBER = new Date('2026-12-23T20:00:00Z');
    async function count(rows: ReturnType<typeof open>, now = DECEMBER) {
      const workspace = fakeWorkspace({ rows, months: [], events: [] });
      const { deps } = setup({
        now: () => now,
        workspace: async () => workspace,
      });
      const { workspace: shown } = await createMenuCounts(deps).all();
      return { shown, asked: workspace.statusCounts.mock.calls };
    }

    it.each([
      ['only this month', open(DEC, 4), 4],
      ['only last month', open(NOV, 12), 12],
      ['both', [...open(DEC, 1), ...open(NOV, 12)], 13],
      ['neither', [], 0],
      [
        'nothing older',
        [...open(DEC, 1), ...open({ year: 2026, month: 10 }, 5)],
        1,
      ],
    ])('%s', async (_name, rows, expected) => {
      const { shown, asked } = await count(rows);
      expect(shown).toBe(expected);
      // Both months in the one limited query: they fail together or not at all.
      expect(asked).toEqual([
        [[NOV, DEC], { timeoutMs: COUNT_QUERY_TIMEOUT_MS }],
      ]);
    });

    it('the month changes at midnight Pacific', async () => {
      const rows = [
        ...open({ year: 2026, month: 10 }, 100),
        ...open(NOV, 10),
        ...open(DEC, 1),
      ];
      expect((await count(rows, new Date('2026-12-01T07:59:59Z'))).shown).toBe(
        110,
      );
      expect((await count(rows, new Date('2026-12-01T08:00:00Z'))).shown).toBe(
        11,
      );
    });

    it('unknown, never one month alone, when a month cannot be read', async () => {
      const workspace = fakeWorkspace({
        rows: open(DEC, 1),
        months: [],
        events: [],
      });
      workspace.statusCounts.mockImplementation(async (periods) => {
        if (periods.some((p) => p.month === 11)) {
          throw new Error('down');
        }
        return new Map([['2026-12', { new: 1 }]]);
      });
      const { deps } = setup({
        now: () => DECEMBER,
        workspace: async () => workspace,
      });
      expect((await createMenuCounts(deps).all()).workspace).toBe('unknown');
    });

    it('is said as what it is: both months', () => {
      expect(sideCounts({ workspace: 13 }).workspace).toEqual({
        text: '13',
        say: '13 to review, this month and last',
        due: true,
      });
    });
  });

  it('a failed read is unknown, never 0, and spares the others', async () => {
    const made = setup({
      workspace: async () => {
        throw new Error('down');
      },
    });
    made.suspensions.countEndingBy.mockRejectedValue(new Error('down'));
    expect(await createMenuCounts(made.deps).all()).toEqual({
      workspace: 'unknown',
      suspensions: 'unknown',
      identity: 3,
      hostRequests: 1,
    });
  });

  it('counts hosts ready for promotion only from a list already read', async () => {
    const cold = setup({ promotionReady: () => undefined });
    expect(await createMenuCounts(cold.deps).all()).not.toHaveProperty(
      'hostPromotion',
    );
    const promotionCandidates = vi.fn();
    const warm = setup({
      promotionCandidates,
      promotionReady: () => ({
        candidates: [candidate('1'), candidate('2')],
        seen: new Map(),
        uncounted: 0,
      }),
      promotedHosts: async () =>
        ({
          ...fakePromotedHosts(),
          list: async () => [
            { meetupMemberId: '1', active: true },
            // Was a Community Host, and is not now: ready again.
            { meetupMemberId: '2', active: false },
          ],
        }) as never,
    });
    expect((await createMenuCounts(warm.deps).all()).hostPromotion).toBe(1);
    expect(promotionCandidates).not.toHaveBeenCalled();
  });

  it('a page waits 0.8 s at most', () => {
    expect(MENU_COUNTS_DEADLINE_MS).toBe(800);
  });

  it('stops waiting at its deadline', async () => {
    vi.useFakeTimers();
    try {
      const made = setup();
      made.identity.countChangesSince.mockReturnValue(new Promise(() => {}));
      const pending = createMenuCounts(made.deps).all();
      await vi.advanceTimersByTimeAsync(MENU_COUNTS_DEADLINE_MS);
      expect(await pending).toMatchObject({
        identity: 'unknown',
        workspace: 3,
      });
      // Only the read's own limit is left, and it ends too.
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(COUNT_GIVE_UP_MS);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("yesterday starts at the group's midnight, across a clock change", () => {
    expect(startOfYesterday(new Date('2026-11-02T20:00:00Z'))).toEqual(
      new Date('2026-11-01T07:00:00Z'),
    );
    expect(startOfYesterday(new Date('2026-10-05T05:00:00Z'))).toEqual(
      new Date('2026-10-03T07:00:00Z'),
    );
  });
});

describe('one read of each count for everyone', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A read that stays open until it is answered, once per call. */
  function held() {
    const answers: { ok: (n: number) => void; fail: () => void }[] = [];
    const read = vi.fn(
      () =>
        new Promise<number>((resolve, reject) => {
          answers.push({
            ok: resolve,
            fail: () => {
              reject(new Error('canceling statement due to statement timeout'));
            },
          });
        }),
    );
    return { read, answers };
  }

  it('many page views during a hung read start one query', async () => {
    vi.useFakeTimers();
    const made = setup();
    const { read } = held();
    made.identity.countChangesSince.mockImplementation(read);
    const counts = createMenuCounts(made.deps);
    const views = Array.from({ length: 20 }, () => counts.all());
    await vi.advanceTimersByTimeAsync(MENU_COUNTS_DEADLINE_MS);
    (await Promise.all(views)).forEach((seen) => {
      expect(seen).toMatchObject({ identity: 'unknown', workspace: 3 });
    });
    // Still hung a moment later: still the one query.
    const later = counts.all();
    await vi.advanceTimersByTimeAsync(MENU_COUNTS_DEADLINE_MS);
    expect((await later).identity).toBe('unknown');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a read that never answers is given up on: a failure, then a new read that works', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockReturnValue(undefined);
    const made = setup();
    made.identity.countChangesSince.mockReturnValueOnce(new Promise(() => {}));
    const counts = createMenuCounts(made.deps);
    const first = counts.all();
    await vi.advanceTimersByTimeAsync(MENU_COUNTS_DEADLINE_MS);
    expect((await first).identity).toBe('unknown');
    await vi.advanceTimersByTimeAsync(
      COUNT_GIVE_UP_MS - MENU_COUNTS_DEADLINE_MS,
    );
    expect(warn.mock.calls.map(String)).toContain(
      'Dashboard menu count identity failed: WorkspaceDeadlineError',
    );
    // Now a kept failure: answered at once, no 0.8 s wait on every page.
    expect((await counts.all()).identity).toBe('unknown');
    expect(made.identity.countChangesSince).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(COUNT_FAILED_KEEP_MS);
    expect((await counts.all()).identity).toBe(3);
    expect(COUNT_GIVE_UP_MS).toBeGreaterThanOrEqual(2_000);
    expect(COUNT_GIVE_UP_MS).toBeLessThanOrEqual(3_000);
  });

  it('keeps an answer for its time, then reads again', async () => {
    vi.useFakeTimers();
    const made = setup();
    const counts = createMenuCounts(made.deps);
    await counts.all();
    made.identity.countChangesSince.mockResolvedValue(9);
    await vi.advanceTimersByTimeAsync(COUNT_KEEP_MS - 1);
    expect((await counts.all()).identity).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect((await counts.all()).identity).toBe(9);
    expect(made.identity.countChangesSince).toHaveBeenCalledTimes(2);
    expect(COUNT_KEEP_MS).toBeGreaterThanOrEqual(15_000);
    expect(COUNT_KEEP_MS).toBeLessThanOrEqual(60_000);
  });

  it('never shows an old number for a failed read, and does not retry at every page', async () => {
    vi.useFakeTimers();
    const made = setup();
    const counts = createMenuCounts(made.deps);
    await counts.all();
    made.identity.countChangesSince.mockRejectedValue(new Error('down'));
    await vi.advanceTimersByTimeAsync(COUNT_KEEP_MS);
    expect((await counts.all()).identity).toBe('unknown');
    expect((await counts.all()).identity).toBe('unknown');
    expect(made.identity.countChangesSince).toHaveBeenCalledTimes(2);
    made.identity.countChangesSince.mockResolvedValue(4);
    await vi.advanceTimersByTimeAsync(COUNT_FAILED_KEEP_MS);
    expect((await counts.all()).identity).toBe(4);
  });

  it('after a change the next page reads again', async () => {
    const made = setup();
    const counts = createMenuCounts(made.deps);
    expect((await counts.all()).suspensions).toBe(2);
    made.suspensions.countEndingBy.mockResolvedValue({
      count: 1,
      first: '2026-10-08',
    });
    counts.changed();
    expect((await counts.all()).suspensions).toBe(1);
    expect(await counts.suspensions()).toEqual({
      count: 1,
      first: '2026-10-08',
    });
  });

  it('after a change every count is read again, not only one', async () => {
    const promoted = fakePromotedHosts();
    const made = setup({
      promotionReady: () => ({
        candidates: [candidate('1')],
        seen: new Map(),
        uncounted: 0,
      }),
      promotedHosts: async () => promoted,
    });
    const reads = {
      workspace: made.workspace.statusCounts,
      suspensions: made.suspensions.countEndingBy,
      identity: made.identity.countChangesSince,
      hostRequests: made.requests.countByStatus,
      hostPromotion: promoted.list,
    };
    const times = () =>
      Object.fromEntries(
        Object.entries(reads).map(([key, read]) => [
          key,
          (read as { mock: { calls: unknown[] } }).mock.calls.length,
        ]),
      );
    const all = (n: number) =>
      Object.fromEntries(Object.keys(reads).map((key) => [key, n]));
    const counts = createMenuCounts(made.deps);
    expect(Object.keys(await counts.all()).sort()).toEqual(
      Object.keys(reads).sort(),
    );
    await counts.all();
    expect(times()).toEqual(all(1));
    counts.changed();
    await counts.all();
    expect(times()).toEqual(all(2));
  });

  it('a change during a read drops its number, and still runs one at a time', async () => {
    const made = setup();
    const { read, answers } = held();
    made.identity.countChangesSince.mockImplementation(read);
    const counts = createMenuCounts(made.deps);
    const before = counts.identity();
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    counts.changed();
    const after = counts.identity();
    expect(read).toHaveBeenCalledTimes(1);
    answers[0].ok(3);
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });
    answers[1].ok(2);
    expect(await Promise.all([before, after])).toEqual([2, 2]);
  });

  it('logs a late count by its key, at most once a minute', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockReturnValue(undefined);
    const made = setup();
    made.identity.countChangesSince.mockReturnValue(new Promise(() => {}));
    const counts = createMenuCounts(made.deps);
    const view = async () => {
      const seen = counts.all();
      await vi.advanceTimersByTimeAsync(MENU_COUNTS_DEADLINE_MS);
      await seen;
    };
    const late = () =>
      warn.mock.calls.map(String).filter((line) => line.includes('is late'));
    await view();
    await view();
    expect(late()).toEqual(['Dashboard menu count identity is late']);
    await vi.advanceTimersByTimeAsync(60_000);
    await view();
    expect(late()).toHaveLength(2);
  });
});

describe('the menu counts through the router', () => {
  const HTML = 'text/html,application/xhtml+xml';
  async function site(over: Parameters<typeof makeApp>[0] = {}) {
    const all = vi.fn(async (): Promise<MenuCounts> => ({ workspace: 4 }));
    const changed = vi.fn();
    const { req, cache } = await makeApp({
      menuCounts: { all, changed },
      ...over,
    });
    const cookie = await signIn(req);
    all.mockClear();
    const open = (url: string, accept: string) =>
      req.get(url).set('Cookie', cookie).set('Accept', accept);
    return { req, cache, cookie, all, changed, open };
  }

  it('a page carries them', async () => {
    const { open, all } = await site();
    const res = await open('/dashboard/settings', HTML);
    expect(res.status).toBe(200);
    expect(res.text).toContain('4 to review');
    expect(all).toHaveBeenCalledTimes(1);
  });

  it('a picture, and Home (which counts for itself), do not ask', async () => {
    const { open, all } = await site();
    await open('/dashboard/settings', 'image/avif,image/webp');
    await open('/dashboard/', HTML);
    expect(all).not.toHaveBeenCalled();
  });

  it('a page still opens when they fail, and says so', async () => {
    const { open } = await site({
      menuCounts: {
        all: async () => {
          throw new Error('down');
        },
        changed: vi.fn(),
      },
    });
    const res = await open('/dashboard/settings', HTML);
    expect(res.status).toBe(200);
    expect(res.text.match(/count unavailable/g)?.length).toBeGreaterThan(2);
  });

  it('Home without its cards says unavailable, never an empty menu', async () => {
    const { open } = await site({
      homeReports: async () => {
        throw new Error('down');
      },
    });
    const res = await open('/dashboard/', HTML);
    expect(res.status).toBe(200);
    expect(res.text).toContain('count unavailable');
  });

  it('a page drawn by a POST carries them, and the POST clears them once answered', async () => {
    const order: string[] = [];
    const { req, cookie, all, changed, open } = await site({
      protectedRoutes: (router) => {
        router.post('/sample', (_req, res) => {
          order.push('work');
          res
            .type('html')
            .send(settingsPage(dashboardLocals(res).pageUser, 'sample-nonce'));
        });
      },
    });
    changed.mockImplementation(() => order.push('changed'));
    const page = await open('/dashboard/settings', HTML);
    const csrf = /name="_csrf" value="([^"]+)"/.exec(page.text)?.[1];
    expect(csrf).toBeDefined();
    expect(changed).not.toHaveBeenCalled();
    all.mockClear();
    const res = await req
      .post('/dashboard/sample')
      .set('Cookie', cookie)
      .set('Accept', HTML)
      .type('form')
      .send({ _csrf: csrf });
    expect(res.status).toBe(200);
    expect(res.text).toContain('4 to review');
    expect(all).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['work', 'changed']);
  });

  it('a hung count leaves other pages and their speed alone', async () => {
    const made = setup();
    made.identity.countChangesSince.mockReturnValue(new Promise(() => {}));
    const counts = createMenuCounts(made.deps);
    const { open } = await site({ menuCounts: counts });
    const views = await Promise.all(
      Array.from({ length: 8 }, () => open('/dashboard/settings', HTML)),
    );
    views.forEach((res) => {
      expect(res.status).toBe(200);
      expect(res.text).toContain('count unavailable');
      expect(res.text).toContain('3 to review');
    });
    expect(made.identity.countChangesSince).toHaveBeenCalledTimes(1);
  });
});

describe('the counts as drawn', () => {
  it('50 and up reads 50+, unknown reads ?, 0 is not drawn', () => {
    expect(
      sideCounts({
        workspace: 50,
        suspensions: 49,
        identity: 0,
        hostPromotion: 51,
        hostRequests: 'unknown',
      }),
    ).toEqual({
      workspace: {
        text: '50+',
        say: '50+ to review, this month and last',
        due: true,
      },
      suspensions: { text: '49', say: '49 ending this week', due: false },
      hostPromotion: { text: '50+', say: '50+ ready', due: false },
      hostRequests: { text: '?', say: 'count unavailable', due: false },
    });
    expect(Object.values(UNKNOWN_COUNTS)).toEqual(
      Object.values(UNKNOWN_COUNTS).map(() => 'unknown'),
    );
  });
});
