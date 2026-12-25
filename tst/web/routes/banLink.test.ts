/** A link to one ban, `/dashboard/bans?ban=12`: from an alert or a Reference card. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { banRecordPath } from '../../../src/lib/reports/dashboardPaths.js';
import type { BanRow, BanState } from '../../../src/lib/bans/types.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { ORIGIN, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  banRow,
  fakeBanActions,
  fakeBans,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

afterEach(closeServers);

const LIFTED = banRow({
  id: 305,
  memberId: '9005',
  memberName: 'Sample Maple Ho',
  liftedAt: new Date('2026-10-01T17:00:00Z'),
  liftedBy: '323456789012345678',
  liftReason: 'Made-up reason.',
});
/** 60 active bans, numbers 260 down to 201: 210 is on the second page. */
const ACTIVE = Array.from({ length: 60 }, (_, i) =>
  banRow({
    id: 260 - i,
    memberId: String(7000 + i),
    memberName: `Sample ${260 - i}`,
  }),
);

async function setup(leader: boolean) {
  const rows: Record<BanState, BanRow[]> = {
    active: ACTIVE,
    lifted: [LIFTED],
  };
  const bans = fakeBans(rows);
  const banActions = fakeBanActions();
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership: vi.fn(async () => leader),
          bans: async () => bans,
          banActions,
        }),
      }),
  });
  const cookie = await signIn(req);
  return {
    bans,
    banActions,
    get: (path: string) => req.get(path).set('Cookie', cookie),
    post: (path: string, body: Record<string, string>) =>
      req
        .post(path)
        .set('Cookie', cookie)
        .set('Origin', ORIGIN)
        .type('form')
        .send(body),
  };
}

const words = (body: string) =>
  body
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** One ban's list item, pop-up included. */
const item = (body: string, id: number) =>
  new RegExp(`<li data-ban="${id}">[\\s\\S]*?(?=<li data-ban="|</main>)`).exec(
    body,
  )?.[0] ?? '';

const openPopups = (body: string) =>
  body.match(/<details class="ui-modal" data-modal open>/g) ?? [];

describe('a link to one ban', () => {
  it('is only ever made from a whole number a ban can have', () => {
    expect(banRecordPath(12)).toBe('/dashboard/bans?ban=12');
    for (const id of [0, -1, 1.5, 2 ** 31, Number.NaN, Infinity]) {
      expect(banRecordPath(id)).toBeUndefined();
    }
  });

  it('opens that ban for Leadership, on the page it is on, ready to manage', async () => {
    const { get } = await setup(true);
    const res = await get('/dashboard/bans?ban=210');
    expect(res.status).toBe(200);
    expect(openPopups(res.text)).toHaveLength(1);
    const ban = item(res.text, 210);
    expect(openPopups(ban)).toHaveLength(1);
    expect(words(ban)).toContain('Ban #210');
    expect(ban).toContain('action="/dashboard/bans/210/lift"');
    // Nothing was picked or refused yet.
    expect(words(ban)).not.toContain('Pick it again');
  });

  it('opens the same ban for a Moderator, to read', async () => {
    const { get } = await setup(false);
    const res = await get('/dashboard/bans?ban=210');
    const ban = item(res.text, 210);
    expect(openPopups(ban)).toHaveLength(1);
    expect(words(ban)).toContain('Details Sample 210 Ban #210');
    expect(ban).not.toContain('<form');
  });

  it.each([true, false])(
    'opens a ban that was lifted since, and says so (leadership: %s)',
    async (leader) => {
      const { get } = await setup(leader);
      const res = await get('/dashboard/bans?ban=305');
      expect(res.text).toContain('<strong>Lifted (1)</strong>');
      const ban = item(res.text, 305);
      expect(openPopups(ban)).toHaveLength(1);
      expect(words(ban)).toContain('Ban #305 (lifted)');
    },
  );

  it('says so when there is no such ban, and still shows the list', async () => {
    const { get } = await setup(true);
    const res = await get('/dashboard/bans?ban=999');
    expect(res.status).toBe(200);
    expect(words(res.text)).toContain('Ban #999 was not found.');
    expect(openPopups(res.text)).toHaveLength(0);
    expect(item(res.text, 260)).not.toBe('');
  });

  it.each(['0', '12abc', '-1', '2147483648', '<b>1</b>', '1&ban=2', ''])(
    'an address with ban=%j is the ordinary list',
    async (value) => {
      const { get, bans } = await setup(true);
      const res = await get(`/dashboard/bans?ban=${value}`);
      expect(res.status).toBe(200);
      expect(openPopups(res.text)).toHaveLength(0);
      expect(res.text).not.toContain('was not found');
      expect(bans.placeOf).not.toHaveBeenCalled();
    },
  );

  it('a refused form sent from the linked page comes back in that ban’s pop-up', async () => {
    const { get, post, banActions } = await setup(true);
    banActions.lift.mockResolvedValueOnce({
      code: 'reason-too-long',
    } as never);
    const page = item((await get('/dashboard/bans?ban=210')).text, 210);
    const form =
      /<form[^>]*action="\/dashboard\/bans\/210\/lift"[\s\S]*?<\/form>/.exec(
        page,
      )?.[0] ?? '';
    const fields = Object.fromEntries(
      [
        ...form.matchAll(
          /<input\s+type="hidden"\s+name="([^"]+)"\s+value="([^"]*)"/g,
        ),
      ].map((m) => [m[1], m[2]]),
    );
    expect(fields.page).toBe('2');
    const res = await post('/dashboard/bans/210/lift', {
      ...fields,
      reason: 'Made-up reason',
    });
    expect(res.status).toBe(422);
    expect(openPopups(item(res.text, 210))).toHaveLength(1);
    expect(item(res.text, 210)).toContain('Made-up reason');
  });
});

describe('the ban number', () => {
  it.each([true, false])(
    'is on every row and in its pop-up (leadership: %s)',
    async (leader) => {
      const { get } = await setup(leader);
      const ban = item((await get('/dashboard/bans')).text, 260);
      expect(ban.match(/Ban #260\b/g)).toHaveLength(2);
    },
  );

  it('a Reference card links to that ban, to manage it', async () => {
    const { get } = await setup(true);
    const res = await get('/dashboard/bans?show=reference');
    expect(res.text).toMatch(
      /<a\s+href="\/dashboard\/bans\?ban=260"\s+aria-label="Manage ban #260, Sample 260"\s*>Manage<\/a/,
    );
  });
});
