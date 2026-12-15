import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SuspensionReview } from '../../../src/lib/suspensions/add.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { ORIGIN, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  fakeOrganizerDeps,
  fakePageDeps,
  fakeSuspensionActions,
  fakeSuspensions,
  suspensionRow,
} from './pageFakes.js';

afterEach(closeServers);

/**
 * Not a test of behaviour: with SCREENSHOT_OUT set to a directory it writes
 * the Suspensions page with Add suspension, the review page in its states,
 * a refused form and the result notice, rendered through the real router
 * from fixtures, as HTML files to screenshot. Skipped otherwise.
 */
const OUT = process.env.SCREENSHOT_OUT;

const REVIEW: SuspensionReview = {
  memberId: '424242',
  memberName: 'Jamie Tran',
  durationDays: 30,
  suspendedOn: '2026-10-05',
  suspendedAt: new Date('2026-10-05T00:00:00Z'),
  notes:
    'Shared the private event link for the Oct 4 dinner in a public group chat.',
  lastDay: '2026-11-03',
  priorCount: 0,
  expectedDays: 30,
  banned: false,
};

(OUT ? describe : describe.skip)('add suspension screenshots', () => {
  it('writes the pages', async () => {
    const rows = [
      suspensionRow({
        id: 56,
        memberId: '311111',
        memberName: 'Alex Nguyen',
        suspendedAt: new Date('2026-09-20T00:00:00Z'),
        durationDays: 60,
        lastDay: '2026-11-18',
        notes: 'Third no-show (Sep)',
      }),
      suspensionRow({
        id: 55,
        memberId: '322222',
        memberName: 'Sam Le',
        suspendedAt: new Date('2026-09-14T00:00:00Z'),
        durationDays: 30,
        lastDay: '2026-10-13',
        notes: 'No-show, Sep 12 board games',
      }),
    ];
    const reviews: SuspensionReview[] = [
      REVIEW,
      { ...REVIEW, memberName: undefined, memberId: '4242420' },
      { ...REVIEW, priorCount: 1, expectedDays: 60 },
      {
        ...REVIEW,
        conflict: {
          id: 56,
          from: '2026-09-20',
          through: '2026-11-18',
          covers: true,
        },
      },
    ];
    let next = 0;
    const review = vi.fn(async () => {
      const r = reviews[next];
      next += 1;
      return { code: 'review' as const, review: r };
    });
    const build = async (leader: boolean) => {
      const { req } = await makeApp({
        now: () => PAGE_NOW.getTime(),
        protectedRoutes: (r) =>
          registerAllProtectedRoutes(r, {
            organizer: fakeOrganizerDeps(),
            pages: fakePageDeps({
              suspensions: async () => fakeSuspensions({ active: rows }),
              isLeadership: vi.fn().mockResolvedValue(leader),
              suspensionActions: {
                ...fakeSuspensionActions(),
                review,
              },
            }),
          }),
      });
      const cookie = await signIn(req);
      const home = await req.get('/dashboard').set('Cookie', cookie);
      const token = /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '';
      return { req, cookie, token };
    };
    const lead = await build(true);
    const mod = await build(false);
    const out = OUT ?? '';
    mkdirSync(out, { recursive: true });
    const write = (name: string, text: string) =>
      writeFileSync(path.join(out, `${name}.html`), text);
    const get = async (
      app: typeof lead,
      url: string,
    ): Promise<{ status: number; text: string }> =>
      app.req.get(url).set('Cookie', app.cookie);
    const post = async (body: Record<string, string>) =>
      lead.req
        .post('/dashboard/suspensions/add')
        .set('Cookie', lead.cookie)
        .set('Origin', ORIGIN)
        .type('form')
        .send({ _csrf: lead.token, ...body });

    const page = await get(lead, '/dashboard/suspensions');
    expect(page.status).toBe(200);
    write('page-leadership-folded', page.text);
    // The fold opened, as after a click.
    write(
      'page-leadership-open',
      page.text.replace(
        '<details class="ui-collapsible">',
        '<details class="ui-collapsible" open>',
      ),
    );
    write('page-moderator', (await get(mod, '/dashboard/suspensions')).text);
    const form = {
      memberId: '424242',
      durationDays: '30',
      suspendedOn: '2026-10-05',
      notes: REVIEW.notes,
    };
    for (const name of [
      'review',
      'review-not-a-member',
      'review-off-policy',
      'review-covered',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await post(form);
      expect(res.status).toBe(200);
      write(name, res.text);
    }
    review.mockResolvedValueOnce({ code: 'notes-required' } as never);
    const refused = await post({ ...form, notes: '' });
    expect(refused.status).toBe(422);
    write('form-refused', refused.text);
    write(
      'recorded',
      (await get(lead, '/dashboard/suspensions?added=recorded&record=57')).text,
    );
    write(
      'already-suspended',
      (await get(lead, '/dashboard/suspensions?added=already-suspended')).text,
    );
  });
});
