import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { STYLE } from '../../../src/web/pages.js';
import { createMenuCounts } from '../../../src/web/menuCounts.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import type { DashboardPageDeps } from '../../../src/web/routes/dashboardPages.js';
import { renderHomeReports } from '../../../src/web/routes/home.js';
import type { SuspensionPageRow } from '../../../src/lib/repositories/postgresSuspensionRepository.js';
import { closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  banIdentity,
  banRow,
  eventRequestRow,
  fakeBans,
  fakeEventRequests,
  fakeIdentity,
  fakeOrganizerDeps,
  fakePageDeps,
  fakePromotedHosts,
  fakeSnapshots,
  fakeSuspensions,
  fakeWorkspace,
  hofPayload,
  identityChange,
  noShowCase,
  noShowPayload,
  retentionView,
  seedRow,
  suspensionRow,
  workspaceRow,
} from './pageFakes.js';

afterEach(closeServers);

/**
 * Not a test of behaviour: with SCREENSHOT_OUT set to a directory it writes
 * Home for each role and state, and every page of the menu, rendered through
 * the real router from made-up data, as HTML files to screenshot and
 * measure. Skipped otherwise.
 */
const OUT = process.env.SCREENSHOT_OUT;

const NOW = new Date('2026-12-23T20:00:00Z');
const NOV = { year: 2026, month: 11 };
const DEC = { year: 2026, month: 12 };
const DAY = 86_400_000;
const LONG_NAME = 'Sample Longfirstname Longsurname';
const setUp = (period: typeof DEC) => ({
  period,
  snapshotId: 1,
  snapshotBuiltAt: NOW,
  syncedAt: NOW,
});
const row = (
  id: number,
  period: typeof DEC,
  status: 'new' | 'on_hold' | 'warning_sent',
) =>
  workspaceRow({
    id,
    period,
    memberId: String(2000 + id),
    memberName: `Sample Member ${id}`,
    status,
  });

function pages(state: 'busy' | 'quiet' | 'failed'): DashboardPageDeps {
  const busy = state !== 'quiet';
  const suspended = (n: number, over: Partial<SuspensionPageRow> = {}) =>
    suspensionRow({
      id: n,
      memberId: `31111${n}`,
      memberName: `Sample Member ${n}`,
      suspendedAt: new Date('2026-11-27T00:00:00Z'),
      durationDays: 30,
      lastDay: '2026-12-26',
      notes: 'Third no-show (Nov)',
      ...over,
    });
  const suspensions = fakeSuspensions({
    active: [1, 2, 3].map((n) => suspended(n)),
    past: [4, 5].map((n) =>
      suspended(n, {
        suspendedAt: new Date('2026-09-01T00:00:00Z'),
        lastDay: '2026-09-30',
      }),
    ),
    voided: [6, 7].map((n) =>
      suspended(n, {
        voidedAt: new Date('2026-11-28T20:15:00Z'),
        voidedBy: '123456789012345678',
        voidReason: 'Recorded for the wrong member, see the workspace note',
      }),
    ),
  });
  const banRows = {
    active: [1, 2, 3].map((n) =>
      banRow({
        id: n,
        memberId: `41111${n}`,
        memberName: `Sample Member ${n}`,
        notes: 'Sample note about what happened, long enough to wrap',
      }),
    ),
    lifted: [4, 5].map((n) =>
      banRow({
        id: n,
        memberId: `41111${n}`,
        memberName: `Sample Member ${n}`,
        liftedAt: new Date('2026-12-01T20:15:00Z'),
        liftedBy: '123456789012345678',
        liftReason: 'Sample reason for lifting it, long enough to wrap',
      }),
    ),
  };
  const bans = fakeBans(banRows, {}, [
    banIdentity({ banId: 1, value: '1044' }),
    banIdentity({ banId: 4, value: '1045' }),
    banIdentity({ banId: 1, kind: 'name', value: 'Sample Other Longname' }),
    banIdentity({ banId: 4, kind: 'name', value: 'Sample Other Longname' }),
  ]);
  suspensions.countEndingBy.mockImplementation(async () => {
    if (state === 'failed') {
      throw new Error('down');
    }
    return { count: busy ? 1 : 0, first: busy ? '2026-12-26' : undefined };
  });
  const identity = fakeIdentity(
    [1, 2, 3].map((n) =>
      identityChange({
        id: String(n),
        oldValue: `Sample ${n}`,
        newValue: `Sample ${n} Renamed`,
        detectedAt: new Date(NOW.getTime() - n * 3_600_000),
      }),
    ),
  );
  identity.countChangesSince.mockResolvedValue(busy ? 3 : 0);
  const builtAt = new Date('2026-12-23T16:03:00Z');
  return fakePageDeps({
    now: () => NOW,
    snapshots: async () =>
      fakeSnapshots([
        seedRow('hall_of_fame', DEC, hofPayload(), {
          summary: { events: 12, hosts: 7, newHosts: 1 },
          builtAt,
        }),
        seedRow('no_show', DEC, noShowPayload(), { builtAt }),
        seedRow('hall_of_fame', NOV, hofPayload()),
        seedRow(
          'no_show',
          NOV,
          noShowPayload({
            cases: [0, 1, 2, 3].map((n) =>
              noShowCase(n, {
                member: { ...noShowCase(n).member, name: LONG_NAME },
                ...(n > 1 && {
                  classification: 'suspension' as const,
                  priorSuspensions: 2,
                  recommendedDays: 90,
                  hostedPastEvent: true,
                }),
              }),
            ),
          }),
        ),
      ]),
    workspace: async () =>
      fakeWorkspace({
        rows: busy
          ? [
              ...[1, 2, 3, 4].map((id) => row(id, DEC, 'new')),
              row(5, DEC, 'on_hold'),
              row(6, NOV, 'new'),
            ]
          : [row(7, DEC, 'warning_sent'), row(8, NOV, 'warning_sent')],
        months: [setUp(NOV), setUp(DEC)],
        events: [],
      }),
    suspensions: async () => suspensions,
    bans: async () => bans,
    identity: async () => identity,
    eventRequests: async () => {
      if (state === 'failed') {
        throw new Error('down');
      }
      return fakeEventRequests(
        busy
          ? [
              'Sample board game night',
              'Sample ridge hike',
              'Sample tea tasting',
            ].map((title, i) =>
              eventRequestRow({
                id: String(i + 1),
                title,
                hostName: `Sample Host ${i + 1}`,
                createdAt: new Date(NOW.getTime() - (2 - i) * DAY),
                startLocal: `2027-01-1${i}T19:00`,
              }),
            )
          : [],
      );
    },
    promotedHosts: async () =>
      fakePromotedHosts(
        // Not the two who are ready for promotion below.
        ['5', '6'].map((id) => ({
          meetupMemberId: id,
          active: true,
          reason: 'Sample reason for promoting them, long enough to wrap',
          changedBy: '123456789012345678',
          changedAt: NOW,
          version: 1,
        })),
      ),
    promotionCandidates: async () => ({
      candidates: ['3', '4'].map((id) => ({
        meetupMemberId: id,
        name: LONG_NAME,
        lastHosted: NOW.toISOString(),
        recentCount: 24,
        pastCount: 61,
        memberSince: '2024-02-01T20:00:00Z',
      })),
      seen: new Map(),
      uncounted: 0,
    }),
    promotionReady: () => ({
      candidates: (busy ? ['1', '2'] : []).map(
        (meetupMemberId) => ({ meetupMemberId }) as never,
      ),
      seen: new Map(),
      uncounted: 0,
    }),
    retentionReady: () => retentionView(),
  });
}

(OUT ? describe : describe.skip)('staff home screenshots', () => {
  it('writes the pages', { timeout: 120_000 }, async () => {
    const out = OUT ?? '';
    mkdirSync(out, { recursive: true });
    const open = async (
      role: 'moderator' | 'leadership',
      state: Parameters<typeof pages>[0],
    ) => {
      const deps = pages(state);
      const { req } = await makeApp({
        staffRoles: async () => [role],
        oauth: {
          buildLoginUrl: (s: string) =>
            `https://discord.com/oauth2/authorize?state=${s}`,
          exchangeCode: async () => 'access',
          fetchIdentity: async () => ({
            id: '123456789012345678',
            username: role === 'moderator' ? 'Mod' : 'Lee',
          }),
        },
        menuCounts: createMenuCounts(deps),
        homeReports: (viewer) => renderHomeReports(deps, viewer),
        protectedRoutes: (r) =>
          registerAllProtectedRoutes(r, {
            organizer: fakeOrganizerDeps(),
            pages: deps,
          }),
      });
      const cookie = await signIn(req);
      return async (url: string, name: string) => {
        const res = await req
          .get(url)
          .set('Cookie', cookie)
          .set('Accept', 'text/html');
        expect(res.status, url).toBe(200);
        writeFileSync(
          path.join(out, `${name}.html`),
          res.text.replace(
            /<link rel="stylesheet"[^>]*>/,
            () => `<style>${STYLE.value}</style>`,
          ),
        );
        return res.text;
      };
    };
    const mod = await open('moderator', 'busy');
    await mod('/dashboard', 'home-moderator');
    const lead = await open('leadership', 'busy');
    const home = await lead('/dashboard', 'home-leadership');
    await (
      await open('moderator', 'quiet')
    )('/dashboard', 'home-quiet');
    await (
      await open('leadership', 'quiet')
    )('/dashboard', 'home-quiet-lead');
    await (
      await open('moderator', 'failed')
    )('/dashboard', 'home-failed');
    await (
      await open('leadership', 'failed')
    )('/dashboard', 'home-failed-lead');
    const side = /<nav class="side"[\s\S]*?<\/nav>/.exec(home)?.[0] ?? '';
    const urls = [...side.matchAll(/href="([^"]*)"/g)]
      .map((m) => m[1])
      .filter((u) => u.startsWith('/dashboard/'));
    for (const url of [
      ...urls,
      '/dashboard/suspensions?state=past',
      '/dashboard/suspensions?state=voided',
      '/dashboard/bans?show=lifted',
      '/dashboard/no-shows/2026-12',
      '/dashboard/no-show-history/2026-11',
      '/dashboard/hall-of-fame/2026-12',
      '/dashboard/hosts/promotion/123456',
      '/dashboard/events/311000001',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one page at a time
      await lead(
        url,
        `page${url.replace('/dashboard', '').replace(/[/?=]/g, '-')}`,
      );
    }
  });
});
