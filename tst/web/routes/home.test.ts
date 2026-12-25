import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceStatus } from '../../../src/lib/workspace/types.js';
import type { EventRequest } from '../../../src/lib/repositories/postgresEventRequestRepository.js';
import type { FeedbackAsk } from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import { memoryFeedbackStore } from '../../lib/hostingPath/feedbackFakes.js';

import { COUNT_READ_LIMIT } from '../../../src/web/menuCounts.js';
import { STYLE } from '../../../src/web/pages.js';
import { DashboardPageDeps } from '../../../src/web/routes/dashboardPages.js';
import {
  HOME_REPORTS_DEADLINE_MS,
  renderHomeReports,
} from '../../../src/web/routes/home.js';
import { closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  SEPT,
  eventRequestRow,
  fakeEventRequests,
  fakeIdentity,
  fakePageDeps,
  fakeSnapshots,
  fakeWorkspace,
  hofPayload,
  identityChange,
  noShowPayload,
  seedRow,
  workspaceRow,
} from './pageFakes.js';

afterEach(closeServers);

const OCT = { year: 2026, month: 10 };

const septRows = () => [
  seedRow(
    'hall_of_fame',
    SEPT,
    hofPayload({
      summary: { events: 4, hosts: 3, newHosts: 1 },
    }),
  ),
  seedRow(
    'no_show',
    SEPT,
    noShowPayload({
      summary: {
        noShows: 8,
        members: 5,
        warnings: 2,
        suspensionCandidates: 3,
        cleared: 0,
        departed: 0,
      },
    }),
  ),
];

function deps(overrides: Partial<DashboardPageDeps> = {}) {
  return fakePageDeps({
    snapshots: async () => fakeSnapshots(septRows()),
    identity: async () => fakeIdentity(),
    ...overrides,
  });
}

/** Home's cards as one piece of markup. */
const homeCards = async (...args: Parameters<typeof renderHomeReports>) => {
  const home = await renderHomeReports(...args);
  if (home === undefined) {
    throw new Error('Home rendered nothing');
  }
  return home.cards;
};

/** Markup whitespace collapsed, so assertions read the sentence, not the formatting. */
const render = async (overrides: Partial<DashboardPageDeps> = {}) =>
  (await homeCards(deps(overrides))).value
    .replace(/\s+/g, ' ')
    .replace(/> </g, '><');

describe('Home report cards', () => {
  it('shows latest month counts', async () => {
    const out = await render();
    expect(out).toContain('8 no-show RSVPs');
    expect(out).toContain('2 warnings');
    expect(out).toContain('3 suspension candidates');
    expect(out).toContain('4 events');
    expect(out).toContain('3 hosts (1 new)');
    expect(out).toContain('href="/dashboard/hall-of-fame/2026-09"');
    expect(out).toContain('href="/dashboard/no-show-history/2026-09"');
    expect(out).not.toMatch(/attend|incomplete/i);
  });

  it('says "not built yet" with no snapshot', async () => {
    const out = await render();
    expect(out).toContain('The October 2026 reports have not been built yet.');
    expect(out).toContain(
      '<span class="ui-collapsible-meta">not built yet</span>',
    );
  });

  it('notes a finished month with no no-shows, and never an open one', async () => {
    const zero = { pastEventsWithRsvps: 6, eventsWithNoShow: 0, noShows: 0 };
    const rows = [
      seedRow('hall_of_fame', SEPT, hofPayload()),
      seedRow('no_show', SEPT, noShowPayload(), { attendance: zero }),
      seedRow('hall_of_fame', OCT, hofPayload()),
      seedRow('no_show', OCT, noShowPayload(), { attendance: zero }),
    ];
    const out = await render({ snapshots: async () => fakeSnapshots(rows) });
    expect(out).toContain('No no-shows were recorded for September 2026');
    expect(out).not.toContain('No no-shows were recorded for October 2026');
    expect(out).not.toMatch(/incomplete/i);
  });

  it('lists the latest 10 identity changes inline, with the see-all link', async () => {
    const identity = fakeIdentity(
      Array.from({ length: 12 }, (_, i) =>
        identityChange({ id: String(500 - i), newValue: `Nick ${i}` }),
      ),
    );
    const out = await render({ identity: async () => identity });
    expect(identity.listChangesPage).toHaveBeenCalledTimes(1);
    expect(identity.listChangesPage).toHaveBeenCalledWith(
      { limit: 10 },
      COUNT_READ_LIMIT,
    );
    expect(identity.listIdentityNames).toHaveBeenCalledWith(
      expect.any(Array),
      COUNT_READ_LIMIT,
    );
    const card =
      /Latest identity changes<\/span>[\s\S]*?<\/details>/.exec(out)?.[0] ?? '';
    expect(card.match(/<tr>/g)).toHaveLength(11); // the head row and 10 changes
    expect(card).toContain('Nick 0');
    expect(card).toContain('Nick 9');
    expect(card).not.toContain('Nick 10');
    expect(card).toContain(
      '<a href="/dashboard/identity">See all identity changes</a>',
    );
  });

  it('with no identity changes yet, says so and keeps the link', async () => {
    const out = await render({ identity: async () => fakeIdentity() });
    expect(out).toContain('No identity changes recorded yet.');
    expect(out).toContain('href="/dashboard/identity"');
  });

  it('has no Link progress card (Hai, 2026-11-16)', async () => {
    const out = await render();
    expect(out).not.toContain('Link progress');
  });

  it('has no Wrapped or organizer login cards: they are on Settings', async () => {
    const out = await render();
    expect(out).not.toContain('Wrapped');
    expect(out).not.toContain('organizer-login');
  });

  it('one failing section does not hide the others', async () => {
    const identity = fakeIdentity();
    identity.listChangesPage.mockRejectedValue(new Error('db down: secret'));
    const out = await render({ identity: async () => identity });
    expect(out).toContain(
      'Latest identity changes</span></summary><div class="ui-collapsible-body"><p class="muted">Unavailable right now.</p>',
    );
    expect(out).not.toContain('secret');
    expect(out).toContain('8 no-show RSVPs');
    expect(out).toContain('Board game night');

    const out2 = await render({
      snapshots: async () => {
        throw new Error('nope');
      },
    });
    expect(out2).toContain('Unavailable right now.');
    expect(out2).toContain('Board game night');
    expect(out2).toContain('No identity changes recorded yet.');

    const out3 = await render({
      eventRequests: async () => {
        throw new Error('nope');
      },
    });
    expect(out3.match(/Unavailable right now\./g)).toHaveLength(1);
    expect(out3).toContain('8 no-show RSVPs');
    expect(out3).toContain('href="/dashboard/hosts/requests"');
  });

  it('renders summary numbers through Number()', async () => {
    const rows = [
      seedRow('hall_of_fame', SEPT, hofPayload(), {
        summary: { events: '<script>', hosts: 1, newHosts: 0 },
      }),
      seedRow('no_show', SEPT, noShowPayload(), {
        summary: { noShows: '<script>', warnings: 1, suspensionCandidates: 0 },
      }),
    ];
    const out = await render({ snapshots: async () => fakeSnapshots(rows) });
    expect(out).not.toContain('<script>');
    expect(out).toContain('0 no-show RSVPs');
    expect(out).toContain('0 events');
  });

  it('never selects payloads', async () => {
    const snapshots = fakeSnapshots(septRows());
    await render({ snapshots: async () => snapshots });
    expect(snapshots.getCurrent).not.toHaveBeenCalled();
    expect(snapshots.getCurrentMeta).toHaveBeenCalledTimes(4);
  });
});

/** September: 2 new, 1 warning copied, 1 on hold, 3 done (sent, suspended, skipped); October: 1 voided. */
const workspaceRows = () => {
  const statuses: WorkspaceStatus[] = [
    'new',
    'new',
    'warning_copied',
    'on_hold',
    'warning_sent',
    'suspended',
    'skipped',
  ];
  return [
    ...statuses.map((status, i) =>
      workspaceRow({ id: i + 1, memberId: String(1000 + i), status }),
    ),
    // Dropped from the report: never counted.
    workspaceRow({ id: 20, memberId: '2000', inLatestSnapshot: false }),
    workspaceRow({ id: 21, period: OCT, memberId: '3000', status: 'voided' }),
  ];
};

/** A month state: the month has been set up. */
const setUp = (period: typeof SEPT) => ({
  period,
  snapshotId: 1,
  snapshotBuiltAt: new Date('2026-10-01T15:00:00Z'),
  syncedAt: new Date('2026-10-01T16:00:00Z'),
});

const seededWorkspace = () =>
  fakeWorkspace({
    rows: workspaceRows(),
    months: [setUp(SEPT), setUp(OCT)],
    events: [],
  });

const MONTH_KEYS: Record<string, string> = {
  'September 2026': '2026-09',
  'October 2026': '2026-10',
};

/** A month's three workspace tiles, as the collapsed markup reads them. */
const tiles = (month: string, todo: number, hold: number, done: number) =>
  `href="/dashboard/no-shows/${MONTH_KEYS[month]}">No-show workspace</a></h3><dl class="stats">` +
  `<div class="stat todo"><dt>To do</dt><dd>${todo}</dd></div>` +
  `<div class="stat"><dt>On hold</dt><dd>${hold}</dd></div>` +
  `<div class="stat done"><dt>Done</dt><dd>${done}</dd></div></dl>`;

/** One month's collapsible, as collapsed markup. */
const monthSection = (out: string, month: string) =>
  new RegExp(
    `<details class="ui-collapsible"[^>]*><summary><span class="ui-collapsible-title">${month}</span>[\\s\\S]*?</details>`,
  ).exec(out)?.[0] ?? '';

describe('Home: one card, a collapsible per month (Hai, 2026-11-16)', () => {
  it('the open month first, both folded', async () => {
    const out = await render({ workspace: async () => seededWorkspace() });
    const card =
      /<div class="card home-folds"><h2>Months<\/h2>[\s\S]*?<\/details><\/div>/.exec(
        out,
      )?.[0] ?? '';
    expect(card).not.toBe('');
    expect(card.indexOf('October reports')).toBeLessThan(
      card.indexOf('>September<'),
    );
    expect(card).toContain(
      '<details class="ui-collapsible"><summary>' +
        '<span class="ui-collapsible-title">October reports</span>' +
        '<span class="ui-collapsible-meta">not built yet</span>',
    );
    expect(card).toContain(
      '<details class="ui-collapsible"><summary>' +
        '<span class="ui-collapsible-title">September</span>' +
        '<span class="ui-collapsible-meta">3 to do</span>',
    );
  });

  it('each month holds its workspace counts, its no-show summary and its Hall of Fame summary, with their links', async () => {
    const out = await render({ workspace: async () => seededWorkspace() });
    const sept = monthSection(out, 'September');
    expect(sept).toContain(tiles('September 2026', 3, 1, 3));
    expect(sept).toContain('href="/dashboard/no-shows/2026-09"');
    expect(sept).toContain('8 no-show RSVPs');
    expect(sept).toContain('href="/dashboard/no-show-history/2026-09"');
    expect(sept).toContain(
      '<a href="/dashboard/hall-of-fame/2026-09">Hall of Fame</a>: 4 events',
    );
    // The workspace tiles come before the reports.
    expect(sept.indexOf('<dl class="stats">')).toBeLessThan(
      sept.indexOf('8 no-show RSVPs'),
    );
    // The heading inside does not repeat the month the collapsible names.
    expect(sept).toContain(
      '<h3><a href="/dashboard/no-shows/2026-09">No-show workspace</a></h3>',
    );
    expect(sept).not.toContain('September 2026 no-show workspace');
    const oct = monthSection(out, 'October reports');
    expect(oct).toContain(tiles('October 2026', 0, 0, 1));
    expect(oct).toContain('The October 2026 reports have not been built yet.');
    expect(oct).not.toContain('8 no-show RSVPs');
  });

  it('host requests are folded in the lists card: a count, the oldest few, and the queue link', async () => {
    const rows = Array.from({ length: 7 }, (_, i) =>
      eventRequestRow({ id: String(i + 1), title: `Request ${i + 1}` }),
    );
    const store = fakeEventRequests(rows);
    const out = await render({ eventRequests: async () => store });
    expect(store.listByStatus).toHaveBeenCalledWith(
      ['pending'],
      50,
      'oldest',
      COUNT_READ_LIMIT,
    );
    const section = monthSection(out, 'Host requests');
    expect(section).toMatch(/^<details class="ui-collapsible">/);
    expect(section).toContain(
      '<span class="ui-collapsible-meta">7 waiting</span>',
    );
    expect(section.match(/<li>/g)).toHaveLength(5);
    expect(section).toContain('Request 1');
    expect(section).toContain('Request 5');
    expect(section).not.toContain('Request 6');
    expect(section).toContain('And 2 more in the queue.');
    expect(section).toContain(
      '<a href="/dashboard/hosts/requests">Open the host requests queue</a>',
    );
    // After the months.
    expect(out.indexOf('<h2>Months</h2>')).toBeLessThan(
      out.indexOf('Host requests</span>'),
    );
  });

  it('host requests: none waiting folds the section and says so; names are escaped', async () => {
    const none = await render({
      eventRequests: async () => fakeEventRequests([]),
    });
    const section = monthSection(none, 'Host requests');
    expect(section).toMatch(/^<details class="ui-collapsible">/);
    expect(section).toContain('None waiting');
    expect(section).toContain('No requests are waiting.');
    // A small resting dumpling beside the line, decoration only.
    expect(section.match(/class="dumpling small"/g)).toHaveLength(1);
    expect(section).toContain('aria-hidden="true"');

    const hostile = await render({
      eventRequests: async () =>
        fakeEventRequests([
          eventRequestRow({ title: '<img src=x>', hostName: '‮Eve' }),
        ]),
    });
    expect(hostile).not.toContain('<img src=x>');
    expect(hostile).toContain('<bdi>&lt;img src=x&gt;</bdi>');
  });

  it('50 waiting reads as 50+', async () => {
    const rows = Array.from({ length: 50 }, (_, i) =>
      eventRequestRow({ id: String(i + 1) }),
    );
    const out = await render({
      eventRequests: async () => fakeEventRequests(rows),
    });
    expect(out).toContain('50+ waiting');
    expect(out).toContain('And more in the queue.');
  });
});

describe('Home open workspace items card', () => {
  it('shows open workspace items for the latest finished and the open month', async () => {
    const out = await render({ workspace: async () => seededWorkspace() });
    expect(out).toContain(tiles('September 2026', 3, 1, 3));
    expect(out).toContain(tiles('October 2026', 0, 0, 1));
    expect(out).not.toMatch(/attend|incomplete|<@/i);
  });

  it('shows each month as three tiles, the to-do number in coral', async () => {
    const out = await render({ workspace: async () => seededWorkspace() });
    // Exactly one to-do tile per month, and it is the first tile.
    expect(out.match(/<div class="stat todo">/g)).toHaveLength(2);
    expect(
      out.match(/<dl class="stats"><div class="stat todo">/g),
    ).toHaveLength(2);
    // The stylesheet colours the to-do tile's number with the coral token.
    const rule = /\.stat\.todo dd\{([^}]*)\}/.exec(STYLE.value)?.[1] ?? '';
    expect(rule).toMatch(/(?:^|;)color:var\(--attn\)(?:;|$)/);
  });

  it('links each workspace month', async () => {
    const out = await render({ workspace: async () => seededWorkspace() });
    expect(out).toContain('href="/dashboard/no-shows/2026-09"');
    expect(out).toContain('href="/dashboard/no-shows/2026-10"');
  });

  it('reads one aggregate for exactly the two months', async () => {
    const ws = seededWorkspace();
    await render({ workspace: async () => ws });
    expect(ws.statusCounts).toHaveBeenCalledTimes(1);
    expect(ws.statusCounts).toHaveBeenCalledWith([SEPT, OCT], COUNT_READ_LIMIT);
    expect(ws.monthState.mock.calls).toEqual([
      [SEPT, COUNT_READ_LIMIT],
      [OCT, COUNT_READ_LIMIT],
    ]);
    expect(ws.listRows).not.toHaveBeenCalled();
    expect(ws.statusesByMember).not.toHaveBeenCalled();
  });

  it('a set-up month with no rows shows zeros', async () => {
    const out = await render({
      workspace: async () =>
        fakeWorkspace({
          rows: [],
          months: [setUp(SEPT), setUp(OCT)],
          events: [],
        }),
    });
    expect(out).toContain(tiles('September 2026', 0, 0, 0));
    expect(out).toContain(tiles('October 2026', 0, 0, 0));
  });

  it('a month with no workspace yet says so, never zeros', async () => {
    const ws = fakeWorkspace({
      rows: workspaceRows(),
      months: [setUp(SEPT)],
      events: [],
    });
    const out = await render({ workspace: async () => ws });
    expect(out).toContain(tiles('September 2026', 3, 1, 3));
    expect(out).toContain(
      'href="/dashboard/no-shows/2026-10">No-show workspace</a></h3><p class="muted">Not set up yet</p>',
    );
    expect(out).not.toContain(
      'href="/dashboard/no-shows/2026-10">No-show workspace</a></h3><dl',
    );
    expect(ws.monthState).toHaveBeenCalledTimes(2);
    expect(ws.listRows).not.toHaveBeenCalled();
  });

  it('the workspace card failure degrades alone', async () => {
    const ws = seededWorkspace();
    ws.statusCounts.mockRejectedValue(new Error('db down: secret'));
    const out = await render({ workspace: async () => ws });
    // One line per month's workspace part; nothing else degrades.
    expect(out.match(/Unavailable right now\./g)).toHaveLength(2);
    expect(out).not.toContain('secret');
    expect(out).toContain('8 no-show RSVPs');
    expect(out).toContain('The October 2026 reports have not been built yet.');
    expect(out).toContain('No identity changes recorded yet.');
    expect(out).toContain('Board game night');

    const lookup = await render({
      workspace: async () => {
        throw new Error('no DATABASE_URL');
      },
    });
    expect(lookup.match(/Unavailable right now\./g)).toHaveLength(2);
    expect(lookup).toContain('8 no-show RSVPs');
    expect(lookup).toContain('Board game night');
  });

  it('a month before the workspace shows no workspace line', async () => {
    const out = (
      await homeCards(
        deps({
          now: () => new Date('2026-09-10T16:00:00Z'),
          workspace: async () => seededWorkspace(),
        }),
      )
    ).value
      .replace(/\s+/g, ' ')
      .replace(/> </g, '><');
    expect(out).toContain(tiles('September 2026', 3, 1, 3));
    expect(out).not.toContain('2026-08">No-show workspace');
    expect(out).not.toContain('/dashboard/no-shows/2026-08');
  });

  it('before the first workspace month there is no workspace card and no read', async () => {
    const ws = seededWorkspace();
    const out = (
      await homeCards(
        deps({
          now: () => new Date('2026-08-10T16:00:00Z'),
          workspace: async () => ws,
        }),
      )
    ).value;
    expect(out).not.toContain('No-show workspace');
    expect(ws.statusCounts).not.toHaveBeenCalled();
  });
});

describe('Home report cards, failure isolation and timing', () => {
  it('degrades only the finished-month card when its meta read fails', async () => {
    const snapshots = fakeSnapshots(septRows());
    snapshots.getCurrentMeta.mockImplementation(async (type, period) => {
      if (period.month === 9) {
        throw new Error('boom');
      }
      return undefined;
    });
    const out = await render({ snapshots: async () => snapshots });
    expect(out.match(/Unavailable right now\./g)).toHaveLength(1);
    expect(out).toContain('The October 2026 reports have not been built yet.');
    expect(out).toContain('Board game night');
  });

  it('renders a month before the group existed as plain text', async () => {
    const out = (
      await homeCards(deps({ now: () => new Date('2013-03-10T16:00:00Z') }))
    ).value;
    expect(out).toContain('February 2013');
    expect(out).not.toContain('2013-02');
  });

  describe('with fake timers', () => {
    afterEach(() => vi.useRealTimers());

    it('starts all four reads before any resolves', async () => {
      vi.useFakeTimers();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const snapshots = fakeSnapshots(septRows());
      snapshots.getCurrentMeta.mockImplementation(async () => {
        await gate;
        return undefined;
      });
      const identity = fakeIdentity();
      identity.listChangesPage.mockImplementation(async () => {
        await gate;
        return [];
      });
      const requests = fakeEventRequests();
      requests.listByStatus.mockImplementation(async () => {
        await gate;
        return [];
      });
      const pending = homeCards(
        deps({
          snapshots: async () => snapshots,
          identity: async () => identity,
          eventRequests: async () => requests,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(snapshots.getCurrentMeta).toHaveBeenCalledTimes(4);
      expect(identity.listChangesPage).toHaveBeenCalledTimes(1);
      expect(requests.listByStatus).toHaveBeenCalledTimes(1);
      release();
      await pending;
    });

    it('cards load in parallel: all five reads start before any resolves', async () => {
      vi.useFakeTimers();
      const started: string[] = [];
      let resolved = false;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => {
        release = r;
      }).then(() => {
        resolved = true;
      });
      const startedBeforeResolve = (name: string) => {
        if (!resolved) {
          started.push(name);
        }
      };
      const snapshots = fakeSnapshots(septRows());
      snapshots.getCurrentMeta.mockImplementation(async (_type, period) => {
        startedBeforeResolve(`meta ${period.month}`);
        await gate;
        return undefined;
      });
      const identity = fakeIdentity();
      identity.listChangesPage.mockImplementation(async () => {
        startedBeforeResolve('identity');
        await gate;
        return [];
      });
      const requests = fakeEventRequests();
      requests.listByStatus.mockImplementation(async () => {
        startedBeforeResolve('requests');
        await gate;
        return [];
      });
      const ws = seededWorkspace();
      ws.statusCounts.mockImplementation(async () => {
        startedBeforeResolve('workspace');
        await gate;
        return new Map();
      });
      const pending = homeCards(
        deps({
          snapshots: async () => snapshots,
          identity: async () => identity,
          eventRequests: async () => requests,
          workspace: async () => ws,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      release();
      await pending;
      expect([...new Set(started)].sort()).toEqual([
        'identity',
        'meta 10',
        'meta 9',
        'requests',
        'workspace',
      ]);
    });

    it('the workspace card shares the 5 s deadline', async () => {
      vi.useFakeTimers();
      const ws = seededWorkspace();
      ws.statusCounts.mockReturnValue(new Promise(() => {}));
      let out = '';
      const pending = homeCards(deps({ workspace: async () => ws })).then(
        (v) => {
          out = v.value;
        },
      );
      await vi.advanceTimersByTimeAsync(HOME_REPORTS_DEADLINE_MS - 1);
      expect(out).toBe('');
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(out.match(/Unavailable right now\./g)).toHaveLength(2);
      expect(out).toContain('8 no-show RSVPs');
      expect(out).toContain('Board game night');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('the month-state read shares the 5 s deadline', async () => {
      vi.useFakeTimers();
      const ws = seededWorkspace();
      ws.monthState.mockReturnValue(new Promise(() => {}));
      let out = '';
      const pending = homeCards(deps({ workspace: async () => ws })).then(
        (v) => {
          out = v.value;
        },
      );
      await vi.advanceTimersByTimeAsync(HOME_REPORTS_DEADLINE_MS - 1);
      expect(out).toBe('');
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(out.match(/Unavailable right now\./g)).toHaveLength(2);
      expect(out).toContain('8 no-show RSVPs');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('answers inside the deadline when one read never settles', async () => {
      vi.useFakeTimers();
      const identity = fakeIdentity();
      identity.listChangesPage.mockReturnValue(new Promise(() => {}));
      let out = '';
      const pending = homeCards(deps({ identity: async () => identity })).then(
        (v) => {
          out = v.value;
        },
      );
      await vi.advanceTimersByTimeAsync(HOME_REPORTS_DEADLINE_MS - 1);
      expect(out).toBe('');
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(out.match(/Unavailable right now\./g)).toHaveLength(1);
      expect(out).toContain('8 no-show RSVPs');
      expect(out).toContain('Board game night');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('still renders the page with the greeting', async () => {
      const identity = fakeIdentity();
      identity.listChangesPage.mockReturnValue(new Promise(() => {}));
      const { req } = await makeApp({
        now: () => PAGE_NOW.getTime(),
        homeReports: () =>
          renderHomeReports(deps({ identity: async () => identity })),
      });
      const cookie = await signIn(req);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const settled = Promise.resolve(
        req.get('/dashboard/').set('Cookie', cookie),
      );
      for (let i = 0; i < 20; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- let the socket I/O run between clock steps
        await new Promise<void>((r) => {
          setImmediate(r);
        });
        // eslint-disable-next-line no-await-in-loop -- see above
        await vi.advanceTimersByTimeAsync(HOME_REPORTS_DEADLINE_MS);
      }
      const res = await settled;
      expect(res.status).toBe(200);
      expect(res.text).toContain('Unavailable right now.');
      expect(res.text).toContain('<h1>Hi, ');
    });
  });

  it('treats negative or non-finite summary numbers as 0', async () => {
    const rows = [
      seedRow('hall_of_fame', SEPT, hofPayload(), {
        summary: { events: -3, hosts: Infinity, newHosts: 1 },
      }),
      seedRow('no_show', SEPT, noShowPayload(), {
        summary: { noShows: -1, warnings: 1, suspensionCandidates: 0 },
      }),
    ];
    const out = await render({ snapshots: async () => fakeSnapshots(rows) });
    expect(out).toContain('0 no-show RSVPs');
    expect(out).toContain('0 events');
    expect(out).toContain('0 hosts');
  });
});

describe('Home page integration', () => {
  it('the workspace card rejecting still renders the whole Home page', async () => {
    const ws = seededWorkspace();
    ws.statusCounts.mockRejectedValue(new Error('down'));
    const res = await home((() =>
      renderHomeReports(deps({ workspace: async () => ws }))) as never);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Unavailable right now.');
    expect(res.text).toContain('8 no-show RSVPs');
  });

  async function home(homeReports?: () => Promise<never>) {
    const { req } = await makeApp({
      now: () => PAGE_NOW.getTime(),
      homeReports,
    });
    const cookie = await signIn(req);
    return req.get('/dashboard/').set('Cookie', cookie);
  }

  it('shows the cards after the greeting, and no organizer login card', async () => {
    const reports = () => renderHomeReports(deps());
    const res = await home(reports as never);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<h1>Hi, ');
    expect(res.text.indexOf('<h1>Hi, ')).toBeLessThan(
      res.text.indexOf('<h2>Months</h2>'),
    );
    expect(res.text).toContain('8 no-show RSVPs');
    expect(res.text).not.toContain('/dashboard/organizer-login');
    expect(res.text).not.toContain('OK (no failure on record)');
  });

  it('answers 200 with the welcome text when homeReports rejects', async () => {
    const res = await home(vi.fn().mockRejectedValue(new Error('x')));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Reports will appear here');
  });

  it('without homeReports the home page is unchanged', async () => {
    const res = await home(undefined);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Reports will appear here');
    expect(res.text).not.toContain('<h1>Hi, ');
  });
});

describe('new answers about co-hosts, for leadership', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const ago = (days: number) => new Date(PAGE_NOW.getTime() - days * DAY);
  const LEADER = {
    userId: '123456789012345678',
    username: 'sample.leader',
    csrfToken: 'sample-token',
    staffRoles: ['leadership' as const],
  };
  const answer = (
    aboutId: string,
    eventId: string,
    answeredAt: Date | null,
    askedId = '5151',
  ): Partial<FeedbackAsk> => ({
    eventId,
    aboutId,
    askedId,
    eventAt: ago(10),
    closesAt: new Date(PAGE_NOW.getTime() + 4 * DAY),
    ...(answeredAt === null
      ? {}
      : {
          answer: 'not-yet',
          privateNote: 'PRIVATE words',
          answeredAt,
          version: 2,
        }),
  });

  function leaderDeps(
    options: {
      leader?: boolean | Error;
      asks?: Partial<FeedbackAsk>[] | Error | 'never';
      flag?: boolean;
      names?: Error;
      /** Who the hosting records call a New host; 'off': the reader says the feature is off. */
      newHostIds?: string[] | Error | 'off';
      /** The waiting requests; an Error: they cannot be read. */
      pending?: EventRequest[] | Error;
      /** null: none linked. */
      viewerMeetupId?: string | null | Error;
    } = {},
  ) {
    const isLeadership = vi.fn(async () => {
      if (options.leader instanceof Error) {
        throw options.leader;
      }
      return options.leader ?? true;
    });
    const hostingPathOn = vi.fn(async () => options.flag ?? true);
    const memberNames = vi.fn(async () => {
      if (options.names) {
        throw options.names;
      }
      return new Map([
        ['4242', 'Sample Ben'],
        ['3131', 'Sample Ann'],
        ['8181', 'Sample Gil'],
      ]);
    });
    const memory = memoryFeedbackStore(
      ago(60),
      Array.isArray(options.asks) ? options.asks : [],
    );
    const newAnswers = vi.fn(async (since: Date) => {
      if (options.asks instanceof Error) {
        throw options.asks;
      }
      if (options.asks === 'never') {
        return new Promise<never>(() => {});
      }
      return memory.store.answeredSince(since);
    });
    const viewerMeetupId = vi.fn(async () => {
      if (options.viewerMeetupId instanceof Error) {
        throw options.viewerMeetupId;
      }
      return options.viewerMeetupId === null
        ? undefined
        : (options.viewerMeetupId ?? '1010');
    });
    // Home never reads the events of the last months: this fails the test if asked.
    const recentEvents = vi.fn(async () => {
      throw new Error('Home read the events');
    });
    const newHosts = vi.fn(async (ids: string[]) => {
      if (options.newHostIds instanceof Error) {
        throw options.newHostIds;
      }
      if (options.newHostIds === 'off') {
        return undefined;
      }
      const fresh = options.newHostIds ?? [];
      return {
        records: new Map(
          ids.map((id) => [id, { newHost: fresh.includes(id), hosted: [] }]),
        ),
        names: new Map<string, string>(),
        asOf: ago(1),
      };
    });
    const eventRequests = vi.fn(async () => {
      if (options.pending instanceof Error) {
        throw options.pending;
      }
      return fakeEventRequests(options.pending ?? []);
    });
    return {
      isLeadership,
      hostingPathOn,
      memberNames,
      newAnswers,
      viewerMeetupId,
      recentEvents,
      newHosts,
      eventRequests,
    };
  }
  const page = async (
    options: Parameters<typeof leaderDeps>[0] = {},
    viewer: Parameters<typeof renderHomeReports>[1] = LEADER,
  ) => {
    const extra = leaderDeps(options);
    const out = (await homeCards(deps(extra), viewer)).value
      .replace(/\s+/g, ' ')
      .replace(/> </g, '><');
    return { out, ...extra };
  };
  const ROW = /new answers? about/;
  /** Either row about hosting: the answers, or a request from a New host. */
  const HOSTING = /new answers? about|waiting, from/;
  /** The row about requests from New hosts, alone. */
  const newHostRow = (out: string) =>
    [...out.matchAll(/<li class="needs-row">.*?<\/li>/g)]
      .map((m) => m[0])
      .find((row) => row.includes('waiting, from')) ?? '';
  const UNREAD = "New answers about co-hosts can't be read right now.";
  const reads = (made: ReturnType<typeof leaderDeps>) => [
    made.isLeadership,
    made.memberNames,
    made.newAnswers,
    made.viewerMeetupId,
    made.recentEvents,
    made.newHosts,
  ];

  it('counts the answers from the last 7 days, names who they are about, and links to the page', async () => {
    const { out, recentEvents, newHosts } = await page({
      asks: [
        answer('4242', '900', ago(1)),
        answer('3131', '800', ago(6)),
        // Too old, and not answered: neither is new.
        answer('4242', '700', ago(8)),
        answer('3131', '900', null),
      ],
    });
    expect(out).toContain('Needs you');
    expect(out).toContain('2 new answers about co-hosts');
    expect(out).toContain(
      'Sample Ben</bdi> and <bdi>Sample Ann</bdi> · this week',
    );
    expect(out).toMatch(
      /<a class="button" href="\/dashboard\/hosts\/new" ?>Read<\/a/,
    );
    // Home never carries what was said.
    expect(out).not.toMatch(/PRIVATE|Not yet/);
    expect(out.indexOf('Needs you')).toBeLessThan(
      out.indexOf('<h2>Months</h2>'),
    );
    // Only the answers: no hosting history for a count.
    expect(recentEvents).not.toHaveBeenCalled();
    expect(newHosts).not.toHaveBeenCalled();
  });

  it('is new for 7 days: counted just inside, not at 7 days exactly, not after', async () => {
    const week = 7 * DAY;
    const at = (ms: number) => new Date(PAGE_NOW.getTime() - ms);
    const inside = await page({ asks: [answer('4242', '900', at(week - 1))] });
    expect(inside.out).toContain('1 new answer about a co-host');
    const edge = await page({ asks: [answer('4242', '900', at(week))] });
    expect(edge.out).not.toMatch(ROW);
    const after = await page({
      asks: [answer('4242', '900', at(week + DAY / 2))],
    });
    expect(after.out).not.toMatch(ROW);
  });

  it('says one answer in the singular, and how many more people', async () => {
    const one = await page({ asks: [answer('4242', '900', ago(1))] });
    expect(one.out).toContain('1 new answer about a co-host');
    expect(one.out).toContain('<bdi>Sample Ben</bdi> · this week');
    const same = await page({
      asks: [
        answer('4242', '900', ago(1)),
        answer('4242', '700', ago(2), '6161'),
      ],
    });
    expect(same.out).toContain('2 new answers about co-hosts');
    expect(same.out).toContain('<bdi>Sample Ben</bdi> · this week');
    const three = await page({
      asks: [
        answer('4242', '900', ago(1)),
        answer('3131', '800', ago(2)),
        answer('8181', '700', ago(3)),
      ],
    });
    expect(three.out).toContain('3 new answers about co-hosts');
    expect(three.out).toMatch(/and 1 more · this week/);
  });

  it('leaves the names out when they cannot be read', async () => {
    const { out } = await page({
      asks: [answer('4242', '900', ago(1))],
      names: new Error('db down'),
    });
    expect(out).toContain('1 new answer about a co-host');
    expect(out).not.toContain('Sample Ben');
    expect(out).toContain('This week');
  });

  it('shows no card with no new answer', async () => {
    const { out } = await page({ asks: [answer('4242', '700', ago(8))] });
    expect(out).not.toMatch(HOSTING);
    expect(out).not.toMatch(ROW);
    expect(out).toContain('<h2>Months</h2>');
  });

  it('asks the flag first: Off shows nothing and reads nothing, whoever asks', async () => {
    const made = await page({
      flag: false,
      asks: new Error('db down'),
      viewerMeetupId: new Error('db down'),
    });
    expect(made.out).not.toMatch(HOSTING);
    expect(made.out).not.toContain(UNREAD);
    expect(made.hostingPathOn).toHaveBeenCalled();
    reads(made).forEach((read) => expect(read).not.toHaveBeenCalled());
  });

  it('never asks Discord about someone whose session is not leadership', async () => {
    for (const staffRoles of [['moderator' as const], [], undefined]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const made = await page(
        { asks: [answer('4242', '900', ago(1))] },
        { ...LEADER, staffRoles },
      );
      expect(made.out).not.toMatch(HOSTING);
      expect(made.out).not.toMatch(ROW);
      reads(made).forEach((read) => expect(read).not.toHaveBeenCalled());
    }
  });

  it.each([
    ['is no longer in leadership', false],
    ['cannot be checked', new Error('discord down')],
  ])(
    'checks live: a leadership session that %s sees nothing, and nothing is read',
    async (_what, leader) => {
      const made = await page({
        leader,
        asks: [answer('4242', '900', ago(1))],
      });
      expect(made.out).not.toMatch(HOSTING);
      expect(made.out).not.toMatch(ROW);
      expect(made.out).not.toContain('Sample Ben');
      expect(made.isLeadership).toHaveBeenCalledTimes(1);
      [made.newAnswers, made.memberNames, made.viewerMeetupId].forEach((read) =>
        expect(read).not.toHaveBeenCalled(),
      );
    },
  );

  it('shows nothing without a viewer', async () => {
    const made = leaderDeps({ asks: [answer('4242', '900', ago(1))] });
    const out = (await homeCards(deps(made))).value;
    expect(out).not.toMatch(ROW);
    reads(made).forEach((read) => expect(read).not.toHaveBeenCalled());
  });

  it('tells a leader with no linked Meetup account to link it, and reads nothing about anyone', async () => {
    const made = await page({
      asks: [answer('4242', '900', ago(1))],
      pending: [eventRequestRow({ title: 'Sample tea night' })],
      newHostIds: ['4242'],
      viewerMeetupId: null,
    });
    const line =
      /<li class="needs-row">(?:(?!<li)[\s\S])*?Link your Meetup[\s\S]*?What happens next/.exec(
        made.out,
      )?.[0] ?? '';
    expect(line).toContain(
      'Link your Meetup account to see new answers about co-hosts and requests from new hosts.',
    );
    // How: one press, here, and back to Home.
    expect(line).toContain('href="/dashboard/link/meetup/start?back=home"');
    expect(line).not.toContain('Host dashboard');
    // A row like its neighbours: the dot, the text, the button, and the
    // steps folded under it. Not the first thing to do, so not filled.
    const parts = [
      'needs-dot',
      'class="needs-what"',
      'class="button ghost" href="/dashboard/link/meetup/start?back=home"',
      'class="needs-under"',
      'Signed in to Discord as',
      '<details',
    ].map((part) => line.indexOf(part));
    expect(parts).not.toContain(-1);
    expect(parts).toEqual([...parts].sort((a, b) => a - b));
    expect(line).not.toMatch(/<details[^>]* open/);
    expect(made.out.match(/class="button" /g)).toHaveLength(1);
    expect(made.out).not.toMatch(/\d\+? new answers?|waiting, from/);
    expect(made.newAnswers).not.toHaveBeenCalled();
    expect(made.newHosts).not.toHaveBeenCalled();
    // Not one word or number of Home differs, whether or not there are answers.
    const quiet = await page({
      pending: [eventRequestRow({ title: 'Sample tea night' })],
      viewerMeetupId: null,
    });
    expect(quiet.out).toBe(made.out);
  });

  it('fills the link button when linking is the first thing to do', async () => {
    const { out } = await page({ viewerMeetupId: null });
    expect(out).toContain(
      'class="button" href="/dashboard/link/meetup/start?back=home"',
    );
  });

  it.each([
    ['a leader the live check turns down', { leader: false }, LEADER],
    ['a moderator', {}, { ...LEADER, staffRoles: ['moderator' as const] }],
    ['anyone while the feature is off', { flag: false }, LEADER],
  ])('says nothing about linking to %s', async (_who, options, viewer) => {
    const { out } = await page({ ...options, viewerMeetupId: null }, viewer);
    expect(out).not.toContain('Link your Meetup account');
  });

  it.each([
    ['the answers', { asks: new Error('db down') }],
    ["the viewer's own id", { viewerMeetupId: new Error('db down') }],
  ] as const)(
    "says it can't be read when %s fail, never 0",
    async (_what, options) => {
      const { out } = await page(options);
      expect(out).toContain(UNREAD);
      expect(out).not.toMatch(/\d new answer/);
      expect(out).toContain('<h2>Months</h2>');
    },
  );

  it("says it can't be read when the answers time out, like a failure", async () => {
    vi.useFakeTimers();
    try {
      const made = leaderDeps({ asks: 'never' });
      let out = '';
      const pending = homeCards(deps(made), LEADER).then((v) => {
        out = v.value;
      });
      await vi.advanceTimersByTimeAsync(HOME_REPORTS_DEADLINE_MS);
      await pending;
      expect(out).toContain('Needs you');
      expect(out).toContain(UNREAD);
      expect(out).toContain('<h2>Months</h2>');
    } finally {
      vi.useRealTimers();
    }
  });

  it('never counts an answer about the viewer, or one the viewer gave', async () => {
    const about = await page({
      asks: [answer('4242', '900', ago(1))],
      viewerMeetupId: '4242',
    });
    expect(about.out).not.toMatch(ROW);
    expect(about.out).not.toContain('Sample Ben');
    const gave = await page({
      asks: [
        answer('4242', '900', ago(1), '1010'),
        answer('3131', '800', ago(2)),
      ],
    });
    expect(gave.out).toContain('1 new answer about a co-host');
    expect(gave.out).toContain('<bdi>Sample Ann</bdi> · this week');
    expect(gave.out).not.toContain('Sample Ben');
  });

  describe('a request waiting from a New host', () => {
    const MARK = '<span class="badge info">New host</span>';
    const WAITING = /event requests? waiting, from/;
    const UNREAD_REQUESTS = "Requests from new hosts can't be read right now.";
    const lunch = eventRequestRow({
      id: '17',
      meetupMemberId: '4242',
      title: 'Sample dumpling lunch',
      hostName: 'Sample Ben',
    });
    const hike = eventRequestRow({
      id: '18',
      meetupMemberId: '3131',
      title: 'Sample ridge hike',
      hostName: 'Sample Ann',
    });
    const old = eventRequestRow({
      id: '19',
      meetupMemberId: '5151',
      title: 'Sample tea night',
      hostName: 'Sample Dee',
    });

    it('says so with the mark and a way to the request, and quotes nobody', async () => {
      const { out, newHosts, recentEvents } = await page({
        pending: [lunch, old],
        newHostIds: ['4242'],
        asks: [answer('4242', '900', ago(1))],
      });
      expect(out).toContain('Needs you');
      expect(out).toContain('1 event request waiting, from a new host');
      expect(out).toContain(MARK);
      expect(out).toContain('Sample dumpling lunch');
      expect(out).toMatch(
        /<a class="button ghost" href="\/dashboard\/hosts\/requests#request-17" ?>Review request<\/a/,
      );
      // The experienced host's request is not part of it.
      const card = out.slice(0, out.indexOf('<h2>Months</h2>'));
      expect(card).not.toContain('Sample tea night');
      // No answer is quoted on Home.
      expect(card).not.toMatch(
        /PRIVATE|Not yet|their host said|With some support/,
      );
      // The request row comes first, then the answers.
      expect(card.indexOf('event request waiting')).toBeLessThan(
        card.indexOf('new answer about'),
      );
      expect(newHosts).toHaveBeenCalledTimes(1);
      expect(newHosts.mock.calls[0][0].sort()).toEqual(['4242', '5151']);
      expect(recentEvents).not.toHaveBeenCalled();
    });

    it('counts several, and sends them to the waiting requests', async () => {
      const { out } = await page({
        pending: [lunch, hike, old],
        newHostIds: ['4242', '3131'],
      });
      expect(out).toContain('2 event requests waiting, from new hosts');
      expect(out).toContain('Sample dumpling lunch');
      expect(out).toContain('Sample ridge hike');
      expect(out).toMatch(
        /<a class="button ghost" href="\/dashboard\/hosts\/requests\?status=pending" ?>Review requests<\/a/,
      );
    });

    it("leaves out a request filed from the viewer's Discord account under another Meetup id", async () => {
      // Filed as Meetup 7777, then the leader linked another account.
      const mine = eventRequestRow({
        id: '20',
        meetupMemberId: '7777',
        discordUserId: LEADER.userId,
        title: 'Sample leader picnic',
      });
      const alone = await page({ pending: [mine], newHostIds: ['7777'] });
      expect(alone.out).not.toMatch(WAITING);
      expect(alone.out).not.toMatch(HOSTING);
      expect(alone.newHosts).not.toHaveBeenCalled();
      const both = await page({
        pending: [mine, lunch],
        newHostIds: ['7777', '4242'],
      });
      expect(both.out).toContain('1 event request waiting, from a new host');
      expect(newHostRow(both.out)).not.toBe('');
      expect(newHostRow(both.out)).not.toContain('Sample leader picnic');
      expect(both.newHosts.mock.calls[0][0]).toEqual(['4242']);
    });

    it('counts only requests the queue would mark: the regular tier', async () => {
      const promoted = eventRequestRow({
        id: '21',
        meetupMemberId: '6161',
        tier: 'promoted',
        title: 'Sample promoted brunch',
      });
      const only = await page({ pending: [promoted], newHostIds: ['6161'] });
      expect(only.out).not.toMatch(WAITING);
      expect(only.newHosts).not.toHaveBeenCalled();
      const both = await page({
        pending: [promoted, lunch],
        newHostIds: ['6161', '4242'],
      });
      expect(both.out).toContain('1 event request waiting, from a new host');
      expect(newHostRow(both.out)).not.toBe('');
      expect(newHostRow(both.out)).not.toContain('Sample promoted brunch');
      expect(both.newHosts.mock.calls[0][0]).toEqual(['4242']);
    });

    it('never names who asked: the title and the mark only', async () => {
      const { out } = await page({ pending: [lunch], newHostIds: ['4242'] });
      const card = out.slice(0, out.indexOf('<h2>Months</h2>'));
      expect(card).toContain('Sample dumpling lunch');
      expect(card).not.toContain('Sample Ben');
    });

    it('shows two titles and counts the rest', async () => {
      const tea = eventRequestRow({
        id: '22',
        meetupMemberId: '8181',
        title: 'Sample tea tasting',
      });
      const walk = eventRequestRow({
        id: '23',
        meetupMemberId: '9191',
        title: 'Sample river walk',
      });
      const { out } = await page({
        pending: [lunch, hike, tea, walk],
        newHostIds: ['4242', '3131', '8181', '9191'],
      });
      const card = out.slice(0, out.indexOf('<h2>Months</h2>'));
      expect(card).toContain('4 event requests waiting, from new hosts');
      expect(card).toMatch(
        /<bdi>Sample dumpling lunch<\/bdi>, <bdi>Sample ridge hike<\/bdi> and 2 more ?</,
      );
      expect(card).not.toContain('Sample tea tasting');
      expect(card).not.toContain('Sample river walk');
    });

    it('says "+" when the read of waiting requests was full', async () => {
      const filler = Array.from({ length: 49 }, (_, i) =>
        eventRequestRow({
          id: String(100 + i),
          meetupMemberId: '5151',
          title: `Sample filler ${i}`,
        }),
      );
      const full = await page({
        pending: [lunch, ...filler],
        newHostIds: ['4242'],
      });
      expect(full.out).toContain('1+ event requests waiting, from new hosts');
      expect(full.out).toMatch(
        /href="\/dashboard\/hosts\/requests\?status=pending" ?>Review requests</,
      );
      const under = await page({
        pending: [lunch, ...filler.slice(1)],
        newHostIds: ['4242'],
      });
      expect(under.out).toContain('1 event request waiting, from a new host');
    });

    it('shows nothing when no waiting request is from a New host, or none is waiting', async () => {
      const none = await page({ pending: [old], newHostIds: [] });
      expect(none.out).not.toMatch(HOSTING);
      expect(none.out).not.toMatch(WAITING);
      const empty = await page({ pending: [], newHostIds: ['4242'] });
      expect(empty.out).not.toMatch(HOSTING);
      expect(empty.newHosts).not.toHaveBeenCalled();
    });

    it("leaves out the viewer's own request, and reads nothing about them", async () => {
      const { out, newHosts } = await page({
        pending: [lunch],
        newHostIds: ['4242'],
        viewerMeetupId: '4242',
      });
      expect(out).not.toMatch(WAITING);
      expect(out).not.toMatch(HOSTING);
      expect(newHosts).not.toHaveBeenCalled();
    });

    it.each([
      ['with the flag Off', { flag: false }, LEADER],
      [
        'for a moderator session',
        {},
        { ...LEADER, staffRoles: ['moderator' as const] },
      ],
      ['for a leader the live check turns down', { leader: false }, LEADER],
      [
        'when the reader says the feature is off',
        { newHostIds: 'off' as const },
        LEADER,
      ],
    ])('shows nothing %s', async (_what, options, viewer) => {
      const made = await page(
        { pending: [lunch], newHostIds: ['4242'], ...options },
        viewer,
      );
      expect(made.out).not.toMatch(WAITING);
      expect(made.out).not.toContain(MARK);
      expect(made.out).not.toMatch(HOSTING);
      expect(made.out).not.toContain(UNREAD_REQUESTS);
      if (!('newHostIds' in options)) {
        expect(made.newHosts).not.toHaveBeenCalled();
      }
    });

    it.each([
      ['the hosting records', { newHostIds: new Error('stale') }],
      ['the waiting requests', { pending: new Error('db down') }],
    ])(
      "says it can't be read when %s fail, never nothing",
      async (_what, options) => {
        const { out } = await page({
          pending: [lunch],
          newHostIds: ['4242'],
          ...options,
        });
        expect(out).toContain('Needs you');
        expect(out).toContain(UNREAD_REQUESTS);
        expect(out).not.toMatch(WAITING);
        expect(out).not.toContain(MARK);
      },
    );

    it("says it can't be read when the hosting records time out", async () => {
      vi.useFakeTimers();
      try {
        const made = leaderDeps({ pending: [lunch] });
        made.newHosts.mockReturnValue(new Promise(() => {}));
        let out = '';
        const pending = homeCards(deps(made), LEADER).then((v) => {
          out = v.value;
        });
        await vi.advanceTimersByTimeAsync(HOME_REPORTS_DEADLINE_MS);
        await pending;
        expect(out).toContain(UNREAD_REQUESTS);
        expect(out).toContain('<h2>Months</h2>');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it.each([
    ['a leadership session', ['leadership' as const], true],
    ['a moderator session', ['moderator' as const], false],
  ])('through the router, %s gets the card: %s', async (_who, roles, shown) => {
    const made = leaderDeps({ asks: [answer('4242', '900', ago(1))] });
    const { req } = await makeApp({
      now: () => PAGE_NOW.getTime(),
      staffRoles: async () => [...roles],
      homeReports: (viewer) => renderHomeReports(deps(made), viewer),
    });
    const cookie = await signIn(req);
    const res = await req.get('/dashboard/').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text.includes('1 new answer about a co-host')).toBe(shown);
    expect(made.isLeadership).toHaveBeenCalledTimes(shown ? 1 : 0);
  });
});
