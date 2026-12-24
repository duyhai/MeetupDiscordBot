import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MENU_COUNTS_DEADLINE_MS,
  readMenuCounts,
  startOfYesterday,
} from '../../src/web/menuCounts.js';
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
    const made = setup();
    expect(await readMenuCounts(made.deps)).toEqual({
      workspace: 1,
      suspensions: 2,
      identity: 3,
      hostRequests: 1,
    });
    expect(made.workspace.statusCounts).toHaveBeenCalledTimes(1);
    expect(made.workspace.listRows).not.toHaveBeenCalled();
    expect(made.suspensions.countEndingBy).toHaveBeenCalledWith(
      '2026-10-05',
      '2026-10-11',
    );
    expect(made.identity.countChangesSince).toHaveBeenCalledWith(
      new Date('2026-10-04T07:00:00Z'),
    );
    expect(made.identity.listChangesPage).not.toHaveBeenCalled();
    expect(made.requests.listByStatus).not.toHaveBeenCalled();
  });

  it('counts what is left from last month once this month has nothing', async () => {
    const workspace = fakeWorkspace({
      rows: [workspaceRow({ id: 3, memberId: '3', status: 'new' })],
      months: [],
      events: [],
    });
    const { deps } = setup({ workspace: async () => workspace });
    expect((await readMenuCounts(deps)).workspace).toBe(1);
  });

  it('a failed read is unknown, never 0, and spares the others', async () => {
    const made = setup({
      workspace: async () => {
        throw new Error('down');
      },
    });
    made.suspensions.countEndingBy.mockRejectedValue(new Error('down'));
    expect(await readMenuCounts(made.deps)).toEqual({
      workspace: 'unknown',
      suspensions: 'unknown',
      identity: 3,
      hostRequests: 1,
    });
  });

  it('counts hosts ready for promotion only from a list already read', async () => {
    const cold = setup({ promotionReady: () => undefined });
    expect(await readMenuCounts(cold.deps)).not.toHaveProperty('hostPromotion');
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
          list: async () => [{ meetupMemberId: '1', active: true }],
        }) as never,
    });
    expect((await readMenuCounts(warm.deps)).hostPromotion).toBe(1);
    expect(promotionCandidates).not.toHaveBeenCalled();
  });

  it('stops waiting at its deadline', async () => {
    vi.useFakeTimers();
    try {
      const made = setup();
      made.identity.countChangesSince.mockReturnValue(new Promise(() => {}));
      const pending = readMenuCounts(made.deps);
      await vi.advanceTimersByTimeAsync(MENU_COUNTS_DEADLINE_MS);
      expect(await pending).toMatchObject({
        identity: 'unknown',
        workspace: 1,
      });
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

describe('the menu counts through the router', () => {
  async function open(url: string, accept?: string) {
    const menuCounts = vi.fn(async () => ({ workspace: 4 }));
    const { req } = await makeApp({ menuCounts });
    const cookie = await signIn(req);
    menuCounts.mockClear();
    let get = req.get(url).set('Cookie', cookie);
    if (accept) {
      get = get.set('Accept', accept);
    }
    return { res: await get, menuCounts };
  }

  it('a page carries them', async () => {
    const { res, menuCounts } = await open('/dashboard/settings', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('4 to review');
    expect(menuCounts).toHaveBeenCalledTimes(1);
  });

  it('a picture, and Home (which counts for itself), do not ask', async () => {
    expect(
      (await open('/dashboard/settings', 'image/avif,image/webp')).menuCounts,
    ).not.toHaveBeenCalled();
    expect(
      (await open('/dashboard/', 'text/html')).menuCounts,
    ).not.toHaveBeenCalled();
    expect(
      (await open('/dashboard/storybook/x.html', 'text/html')).menuCounts,
    ).not.toHaveBeenCalled();
  });

  it('a page still opens when they fail', async () => {
    const { req } = await makeApp({
      menuCounts: async () => {
        throw new Error('down');
      },
    });
    const cookie = await signIn(req);
    const res = await req
      .get('/dashboard/settings')
      .set('Cookie', cookie)
      .set('Accept', 'text/html');
    expect(res.status).toBe(200);
  });
});
