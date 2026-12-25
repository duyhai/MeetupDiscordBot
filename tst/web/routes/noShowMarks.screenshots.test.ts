import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  LiveDecision,
  LiveForgiveness,
  LiveSide,
} from '../../../src/lib/noShows/marks.js';
import type { SiteAnswer } from '../../../src/lib/noShows/merge.js';
import type { NoShowPayload } from '../../../src/lib/reports/types.js';
import { createMenuCounts } from '../../../src/web/menuCounts.js';
import { STYLE } from '../../../src/web/pages.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import type { DashboardPageDeps } from '../../../src/web/routes/dashboardPages.js';
import { renderHomeReports } from '../../../src/web/routes/home.js';
import { ORIGIN, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  SEPT,
  fakeEventRequests,
  fakeOrganizerDeps,
  fakePageDeps,
  fakeSnapshots,
  fakeSuspensions,
  fakeWorkspace,
  hofPayload,
  noShowCase,
  noShowPayload,
  retentionView,
  seedRow,
  suspensionRecord,
  workspaceRow,
} from './pageFakes.js';

afterEach(closeServers);

/**
 * Not a test of behaviour: with SCREENSHOT_OUT set to a directory it writes
 * the pages with marks from both places, for each role and state, rendered
 * through the real router from made-up people, as HTML files to look at and
 * measure. Skipped otherwise.
 */
const OUT = process.env.SCREENSHOT_OUT;

const NOW = new Date('2026-10-06T23:12:00Z');
const BUILT_AT = new Date('2026-10-05T16:03:00Z');
const MONTH = '/dashboard/no-shows/2026-09';
const LEAD = '223456789012345678';

const event = (id: string, title: string, day: string) => ({
  id,
  title,
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
  dateTime: `2026-09-${day}T19:00:00-07:00`,
});
const member = (id: string, name: string) => ({
  id,
  name,
  memberUrl: `https://www.meetup.com/members/${id}/`,
});
const GAMES = event('9005', 'Sample Board Games', '13');
const HIKE = event('9019', 'Sample Ridge Hike', '19');
const TEA = event('9026', 'Sample Tea Tasting', '26');
const CASEY = member('1001', 'Sample Casey');
const DREW = member('1002', 'Sample Drew');
const EDEN = member('1003', 'Sample Eden with a Longer Name');
const FRAN = member('1004', 'Sample Fran');
const GRAY = member('1005', 'Sample Gray');

const KAI = member('1006', 'Sample Kai');

type Decided = 'count' | 'were-there';
const drew = (forgiven: boolean) =>
  noShowCase(2, {
    member: DREW,
    classification: 'suspension',
    counted: [
      ...(forgiven ? [] : [{ ...GAMES, source: 'meetup' as const }]),
      { ...HIKE, source: 'site' as const },
      { ...TEA, source: 'both' as const },
    ],
  });
const row = (
  who: typeof CASEY,
  where: typeof GAMES,
  by: 'host' | 'leadership' | 'meetup',
) => ({
  event: where,
  member: who,
  by,
  meetupSays: by === 'meetup' ? ('excused' as const) : ('no-show' as const),
  siteSays: by === 'host' ? ('forgiven' as const) : ('unmarked' as const),
});

/** `forgiven`: the report was built again after Drew's was forgiven. */
const base = (decision?: Decided, forgiven = false): NoShowPayload =>
  noShowPayload({
    cases: [
      noShowCase(1, {
        member: CASEY,
        counted: [
          { ...HIKE, source: 'both' },
          ...(decision === 'were-there'
            ? []
            : [
                {
                  ...GAMES,
                  source: decision ? ('both' as const) : ('meetup' as const),
                },
              ]),
        ],
        ...(decision !== 'were-there' && {
          classification: 'suspension' as const,
        }),
      }),
      drew(forgiven),
      noShowCase(3, { member: FRAN, counted: [{ ...TEA, source: 'site' }] }),
      noShowCase(4, { member: EDEN, counted: [{ ...TEA, source: 'site' }] }),
    ],
    cleared: [],
    departed: [],
    differences: [
      {
        event: GAMES,
        member: CASEY,
        meetupSays: 'no-show',
        siteSays: 'here',
        ...(decision && { decision }),
      },
      { event: TEA, member: EDEN, meetupSays: 'attended', siteSays: 'no-show' },
    ],
    forgiven: [
      row(KAI, GAMES, 'leadership'),
      row(GRAY, HIKE, 'host'),
      row(CASEY, TEA, 'meetup'),
      ...(forgiven ? [row(DREW, GAMES, 'leadership')] : []),
    ],
    siteRead: {
      eventIds: ['9005', '9019', '9026'],
      marks: 'x',
      allDecisions: 0,
      allForgiveness: 0,
    },
  });
const mark = (eventId: string, memberId: string, answer: SiteAnswer) => ({
  eventId,
  memberId,
  answer,
});
const MARKS = [
  mark('9005', '1001', 'here'),
  mark('9019', '1001', 'no-show'),
  mark('9026', '1003', 'no-show'),
  mark('9019', '1002', 'no-show'),
  mark('9026', '1002', 'no-show'),
  mark('9026', '1004', 'no-show'),
  mark('9019', '1005', 'forgiven'),
];
/** Our record after "Count as a no-show". */
const CORRECTED = [mark('9005', '1001', 'no-show'), ...MARKS.slice(1)];
const said = { by: LEAD, at: new Date('2026-10-06T23:10:00Z'), version: 1 };
const decided = (counts: boolean): LiveDecision => ({
  eventId: '9005',
  memberId: '1001',
  counts,
  meetupSaid: 'no-show',
  siteSaid: 'here',
  ...said,
});
const forgave = (memberId: string, eventId = '9005'): LiveForgiveness => ({
  eventId,
  memberId,
  forgiven: true,
  role: 'leadership',
  ...said,
});
const KAIS = forgave('1006');

function pages(
  leader: boolean,
  payload: NoShowPayload,
  side: Partial<LiveSide> = {},
): DashboardPageDeps {
  const suspended = [1004, 1005].map((id) =>
    suspensionRecord({
      id,
      memberId: String(id),
      memberName: id === 1004 ? 'Sample Fran' : 'Sample Gray',
      suspendedAt: new Date('2026-10-02T00:00:00Z'),
    }),
  );
  const rows = [CASEY, DREW, FRAN, GRAY, EDEN].map((m, i) =>
    workspaceRow({
      id: i + 1,
      memberId: m.id,
      memberName: m.name,
      classification: m === DREW || m === CASEY ? 'suspension' : 'warning',
      ...(m === FRAN || m === GRAY
        ? { status: 'suspended' as const, suspensionRecordId: Number(m.id) }
        : {}),
      inLatestSnapshot: m !== GRAY,
    }),
  );
  return fakePageDeps({
    now: () => NOW,
    isLeadership: async () => leader,
    staffNames: async () => ({ [LEAD]: 'Sample Lead' }),
    snapshots: async () =>
      fakeSnapshots([
        seedRow('no_show', SEPT, payload, { id: 41, builtAt: BUILT_AT }),
        seedRow('hall_of_fame', SEPT, hofPayload(), { builtAt: BUILT_AT }),
      ]),
    workspace: async () =>
      fakeWorkspace({
        rows,
        months: [
          {
            period: SEPT,
            snapshotId: 41,
            snapshotBuiltAt: BUILT_AT,
            syncedAt: BUILT_AT,
          },
        ],
        events: [],
      }),
    suspensions: async () => fakeSuspensions({}, [], suspended),
    eventRequests: async () => fakeEventRequests([]),
    promotionReady: () => ({ candidates: [], seen: new Map(), uncounted: 0 }),
    retentionReady: () => retentionView(),
    noShowMarks: {
      on: async () => true,
      live: async () => ({
        since: new Date('2026-01-01T00:00:00Z'),
        marks: MARKS,
        decisions: [],
        forgiveness: [KAIS],
        ...side,
      }),
      decide: async () => 'stale',
      forgive: async () => 'stale',
      waiting: async () => ({ count: 2, oldest: SEPT }),
    },
  });
}

(OUT ? describe : describe.skip)('no-show marks screenshots', () => {
  it('writes the pages', { timeout: 120_000 }, async () => {
    const out = OUT ?? '';
    mkdirSync(out, { recursive: true });
    const save = (name: string, body: string) =>
      writeFileSync(
        path.join(out, `${name}.html`),
        body.replace(
          /<link rel="stylesheet"[^>]*>/,
          () => `<style>${STYLE.value}</style>`,
        ),
      );
    const open = async (leader: boolean, deps: DashboardPageDeps) => {
      const { req } = await makeApp({
        now: () => NOW.getTime(),
        staffRoles: async () => [leader ? 'leadership' : 'moderator'],
        menuCounts: createMenuCounts(deps),
        homeReports: (viewer) => renderHomeReports(deps, viewer),
        protectedRoutes: (r) =>
          registerAllProtectedRoutes(r, {
            organizer: fakeOrganizerDeps(),
            pages: deps,
          }),
      });
      const cookie = await signIn(req);
      return {
        req,
        cookie,
        write: async (url: string, name: string) => {
          const res = await req.get(url).set('Cookie', cookie);
          expect(res.status, url).toBe(200);
          save(name, res.text);
          return res.text;
        },
      };
    };
    const lead = await open(true, pages(true, base()));
    const page = await lead.write(MONTH, 'waiting');
    await lead.write('/dashboard', 'home');
    await lead.write('/dashboard/no-show-history/2026-09', 'history');
    const token = /name="_csrf" value="([^"]+)"/.exec(page)?.[1] ?? '';
    const stale = await lead.req
      .post(`${MONTH}/marks`)
      .set('Cookie', lead.cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({
        _csrf: token,
        event: '9005',
        member: '1001',
        counts: 'yes',
        version: '0',
      });
    expect(stale.status).toBe(409);
    save('stale', stale.text);
    const states: [string, string, NoShowPayload, Partial<LiveSide>][] = [
      [
        'forgiven',
        '?mark=forgiven&row=2',
        base(),
        { forgiveness: [KAIS, forgave('1002')] },
      ],
      [
        'forgiven-rebuilt',
        '',
        base(undefined, true),
        { forgiveness: [KAIS, forgave('1002')] },
      ],
      [
        'one-left',
        '',
        base(),
        {
          forgiveness: [KAIS, forgave('1002'), forgave('1002', '9019')],
        },
      ],
      [
        // Drew's only no-show of the month itself; the other two are older.
        'none-this-month',
        '?mark=forgiven&row=2',
        {
          ...base(),
          siteRead: { ...base().siteRead, eventIds: ['9026'] },
        },
        { forgiveness: [KAIS, forgave('1002', '9026')] },
      ],
      [
        'taken-back',
        '?mark=taken-back',
        base(undefined, true),
        {
          forgiveness: [KAIS, { ...forgave('1002'), forgiven: false }],
        },
      ],
      [
        'counted',
        '?mark=saved',
        base(),
        { marks: CORRECTED, decisions: [decided(true)] },
      ],
      [
        'counted-rebuilt',
        '',
        base('count'),
        { marks: CORRECTED, decisions: [decided(true)] },
      ],
      ['were-there', '', base('were-there'), { decisions: [decided(false)] }],
      ['again', '', base('count'), { decisions: [decided(true)] }],
    ];
    for (const [name, query, payload, side] of states) {
      // eslint-disable-next-line no-await-in-loop
      const shown = await open(true, pages(true, payload, side));
      // eslint-disable-next-line no-await-in-loop
      await shown.write(`${MONTH}${query}`, name);
    }
    await (await open(false, pages(false, base()))).write(MONTH, 'moderator');
    const many = Array.from({ length: 53 }, (_, i) =>
      member(String(5001 + i), `Sample Person ${i + 1}`),
    );
    await (
      await open(
        true,
        pages(
          true,
          {
            ...base(),
            differences: many.map((m) => ({
              event: GAMES,
              member: m,
              meetupSays: 'no-show' as const,
              siteSays: 'here' as const,
            })),
          },
          { marks: many.map((m) => mark('9005', m.id, 'here')) },
        ),
      )
    ).write(MONTH, 'many');
  });
});
