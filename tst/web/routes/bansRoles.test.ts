/**
 * Who can see and do what on the Banned page, role by role. Written on the
 * page as it was before the compact layout (the inline snapshots were
 * filled there), so the layout change is held to the same forms, the same
 * fields and the same answers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SERVER_ROLES } from '../../../src/constants.js';
import { dashboardRoleChecks } from '../../../src/web/roleGate.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import {
  ORIGIN,
  closeServers,
  makeApp,
  setCookie,
  signIn,
  startSignIn,
} from '../dashboardHarness.js';
import {
  PAGE_NOW,
  banIdentity,
  banRow,
  fakeBanActions,
  fakeBans,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeServers();
});

const TAB = '/dashboard/bans';

const PERSONAS = {
  member: [],
  'Guest Host': [SERVER_ROLES.guest_host],
  'Event Organizer': [SERVER_ROLES.organizer],
  Moderator: [SERVER_ROLES.moderator],
  Leadership: [SERVER_ROLES.leadership],
} as const satisfies Record<string, readonly string[]>;
type Persona = keyof typeof PERSONAS;

const ROWS = () => ({
  active: [
    banRow({ id: 3, memberId: '9003', memberName: 'Sample Alder Nguyen' }),
    banRow({
      id: 4,
      memberId: '9004',
      memberName: 'Sample Birch Tran',
      notes: 'Made-up note.',
      hasPhoto: true,
      photoSource: 'profile',
      photoUpdatedAt: new Date('2026-10-03T17:00:00Z'),
    }),
  ],
  lifted: [
    banRow({
      id: 5,
      memberId: '9005',
      memberName: 'Sample Maple Ho',
      liftedAt: new Date('2026-10-01T17:00:00Z'),
      liftedBy: '323456789012345678',
      liftReason: 'Made-up reason.',
    }),
  ],
});

const IDENTITIES = () => [
  banIdentity({ id: 61, banId: 4, value: '9104' }),
  banIdentity({ id: 62, banId: 5, kind: 'name', value: 'Sample M. Ho' }),
];

async function app(persona: Persona) {
  const roles: readonly string[] = PERSONAS[persona];
  const banActions = fakeBanActions();
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    ...dashboardRoleChecks(async () => [...roles]),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership: async () => roles.includes(SERVER_ROLES.leadership),
          banActions,
          bans: async () => fakeBans(ROWS(), {}, IDENTITIES()),
        }),
      }),
  });
  return { req, banActions };
}

/** Every ban POST, with a body its service would accept. */
const POSTS: [string, Record<string, string>][] = [
  [
    '/dashboard/bans',
    { memberId: '424242', memberName: '', bannedOn: '', notes: '' },
  ],
  ['/dashboard/bans/import', { csv: 'member_id,member_name,banned_on,notes' }],
  ['/dashboard/bans/3/lift', { reason: 'Made-up reason.' }],
  ['/dashboard/bans/3/photo', { photo: 'AAAA' }],
  ['/dashboard/bans/3/identities', { kind: 'meetup', value: '9103' }],
  ['/dashboard/bans/4/identities/61/remove', {}],
];

interface FormShape {
  method: string;
  action: string;
  /** Each named control's opening tag, whitespace collapsed. */
  controls: string[];
}

/** The page's ban forms: method, action, and every named control in order. */
function banForms(body: string): FormShape[] {
  const forms: string[] = body.match(/<form\b[\s\S]*?<\/form>/g) ?? [];
  return forms
    .map((form) => {
      const open = /<form\b[^>]*>/.exec(form)?.[0] ?? '';
      return {
        method: /method="([^"]*)"/.exec(open)?.[1] ?? '',
        action: /action="([^"]*)"/.exec(open)?.[1] ?? '',
        controls: (
          (form.match(/<(?:input|textarea|select)\b[^>]*>/g) ?? []) as string[]
        )
          .filter((tag) => /\sname="/.test(tag))
          .map((tag) =>
            tag
              .replace(/\s+/g, ' ')
              .replace(/ \/?>$/, '>')
              .replace(/name="_csrf" value="[^"]*"/, 'name="_csrf" value="…"'),
          ),
      };
    })
    .filter((form) => form.action.startsWith('/dashboard/bans'));
}

async function signedIn(persona: 'Moderator' | 'Leadership') {
  const { req, banActions } = await app(persona);
  const cookie = await signIn(req);
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const token = /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '';
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  const post = (path: string, body: Record<string, string>) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token, ...body });
  return { get, post, banActions };
}

const called = (actions: ReturnType<typeof fakeBanActions>) =>
  Object.values(actions).reduce((sum, fn) => sum + fn.mock.calls.length, 0);

describe('Banned page, role by role', () => {
  it('signed out: the page asks for sign-in and no POST reaches a service', async () => {
    const { req, banActions } = await app('Leadership');
    const page = await req.get(TAB);
    expect(page.status).toBe(302);
    expect(String(page.headers.location)).toMatch(/login/);
    const photo = await req.get('/dashboard/bans/4/photo');
    expect(photo.status).toBe(302);
    const answers: string[] = [];
    for (const [path, body] of POSTS) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await req
        .post(path)
        .set('Origin', ORIGIN)
        .type('form')
        .send(body);
      answers.push(`${path} ${res.status}`);
      expect(res.text).not.toContain('Sample');
    }
    expect(answers).toMatchInlineSnapshot(`
      [
        "/dashboard/bans 403",
        "/dashboard/bans/import 403",
        "/dashboard/bans/3/lift 403",
        "/dashboard/bans/3/photo 403",
        "/dashboard/bans/3/identities 403",
        "/dashboard/bans/4/identities/61/remove 403",
      ]
    `);
    expect(called(banActions)).toBe(0);
  });

  it.each(['member', 'Guest Host', 'Event Organizer'] as const)(
    'a %s is refused at sign-in, so sees no page and reaches no service',
    async (persona) => {
      const { req, banActions } = await app(persona);
      const { state, oauthCookie } = await startSignIn(req);
      const cb = await req
        .get(`/dashboard/auth/callback?state=${state}&code=c`)
        .set('Cookie', oauthCookie);
      expect(setCookie(cb, 'dash_sid')).toBeUndefined();
      const page = await req.get(TAB).set('Cookie', oauthCookie);
      expect(page.status).toBe(302);
      expect(page.text).not.toContain('Sample');
      for (const [path, body] of POSTS) {
        // eslint-disable-next-line no-await-in-loop -- one request at a time
        const res = await req
          .post(path)
          .set('Cookie', oauthCookie)
          .set('Origin', ORIGIN)
          .type('form')
          .send(body);
        expect(res.status).toBeGreaterThanOrEqual(300);
        expect(res.text).not.toContain('Sample');
      }
      expect(called(banActions)).toBe(0);
    },
  );

  it('a Moderator sees both lists with no ban form at all, and every POST answers not-leadership', async () => {
    const { get, post, banActions } = await signedIn('Moderator');
    const active = await get(TAB);
    expect(active.status).toBe(200);
    expect(active.text).toContain('Sample Alder Nguyen');
    expect(active.text).toContain('Sample Birch Tran');
    expect(active.text).toContain('Made-up note.');
    expect(active.text).toContain('src="/dashboard/bans/4/photo"');
    expect(active.text).toContain('Meetup id: 9104');
    expect(active.text).not.toContain('>Remove<');
    expect(active.text).not.toContain('Add another account or name');
    expect(banForms(active.text)).toEqual([]);
    const lifted = await get(`${TAB}?show=lifted`);
    expect(lifted.text).toContain('Sample Maple Ho');
    expect(lifted.text).toContain('Made-up reason.');
    expect(lifted.text).toContain('Sample M. Ho');
    expect(banForms(lifted.text)).toEqual([]);
    // The Reference view is the Leadership Team's: a Moderator gets the list.
    const reference = await get(`${TAB}?show=reference`);
    expect(reference.text).not.toContain('data-banref-list');
    for (const [path, body] of POSTS) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await post(path, body);
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe(
        '/dashboard/bans?result=not-leadership',
      );
    }
    expect(called(banActions)).toBe(0);
  });

  it('Leadership: the active list carries exactly these forms and fields', async () => {
    const { get } = await signedIn('Leadership');
    const forms = banForms((await get(TAB)).text);
    const byAction = (a: FormShape, b: FormShape) =>
      a.action.localeCompare(b.action);
    expect([...forms].sort(byAction)).toMatchInlineSnapshot(`
      [
        {
          "action": "/dashboard/bans",
          "controls": [
            "<input type="hidden" name="_csrf" value="…">",
            "<input name="memberId" inputmode="numeric" pattern="[1-9][0-9]{0,19}" autocomplete="off" required>",
            "<input name="memberName" maxlength="500" autocomplete="off">",
            "<input type="date" name="bannedOn" min="2013-03-01" max="2026-10-05" value="2026-10-05">",
            "<textarea name="notes" rows="3" maxlength="2000">",
          ],
          "method": "post",
        },
        {
          "action": "/dashboard/bans/3/identities",
          "controls": [
            "<input type="hidden" name="_csrf" value="…">",
            "<input type="hidden" name="page" value="1">",
            "<select name="kind">",
            "<input name="value" maxlength="500" autocomplete="off" value="" required>",
          ],
          "method": "post",
        },
        {
          "action": "/dashboard/bans/3/lift",
          "controls": [
            "<input type="hidden" name="_csrf" value="…">",
            "<textarea name="reason" rows="2" maxlength="500" required>",
          ],
          "method": "post",
        },
        {
          "action": "/dashboard/bans/3/photo",
          "controls": [
            "<input type="hidden" name="_csrf" value="…">",
            "<input type="hidden" name="photo" value="">",
          ],
          "method": "post",
        },
        {
          "action": "/dashboard/bans/4/identities",
          "controls": [
            "<input type="hidden" name="_csrf" value="…">",
            "<input type="hidden" name="page" value="1">",
            "<select name="kind">",
            "<input name="value" maxlength="500" autocomplete="off" value="" required>",
          ],
          "method": "post",
        },
        {
          "action": "/dashboard/bans/4/identities/61/remove",
          "controls": [
            "<input type="hidden" name="_csrf" value="…">",
          ],
          "method": "post",
        },
        {
          "action": "/dashboard/bans/4/lift",
          "controls": [
            "<input type="hidden" name="_csrf" value="…">",
            "<textarea name="reason" rows="2" maxlength="500" required>",
          ],
          "method": "post",
        },
        {
          "action": "/dashboard/bans/4/photo",
          "controls": [
            "<input type="hidden" name="_csrf" value="…">",
            "<input type="hidden" name="photo" value="">",
          ],
          "method": "post",
        },
        {
          "action": "/dashboard/bans/import",
          "controls": [
            "<input type="hidden" name="_csrf" value="…">",
            "<textarea name="csv" rows="6" required>",
          ],
          "method": "post",
        },
      ]
    `);
  });

  it('Leadership: the lifted list keeps Add and Import only; the Reference view still opens', async () => {
    const { get } = await signedIn('Leadership');
    const lifted = banForms((await get(`${TAB}?show=lifted`)).text);
    expect(lifted.map((form) => form.action).sort()).toEqual([
      '/dashboard/bans',
      '/dashboard/bans/import',
    ]);
    const reference = await get(`${TAB}?show=reference`);
    expect(reference.status).toBe(200);
    expect(reference.text).toContain('data-banref-list');
    expect(banForms(reference.text)).toEqual([]);
  });

  it('Leadership: each POST reaches its service once and redirects with its own code, nothing else in the address', async () => {
    const { post, banActions } = await signedIn('Leadership');
    const answers: string[] = [];
    for (const [path, body] of POSTS) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await post(path, body);
      answers.push(`${path} ${res.status} ${String(res.headers.location)}`);
    }
    expect(answers).toEqual([
      '/dashboard/bans 303 /dashboard/bans?result=recorded',
      '/dashboard/bans/import 303 /dashboard/bans?result=imported',
      '/dashboard/bans/3/lift 303 /dashboard/bans?result=lifted',
      '/dashboard/bans/3/photo 303 /dashboard/bans?result=photo-saved',
      '/dashboard/bans/3/identities 303 /dashboard/bans?result=identity-added',
      '/dashboard/bans/4/identities/61/remove 303 /dashboard/bans?result=identity-removed',
    ]);
    expect(banActions.record).toHaveBeenCalledTimes(1);
    expect(banActions.import).toHaveBeenCalledTimes(1);
    expect(banActions.lift).toHaveBeenCalledTimes(1);
    expect(banActions.uploadPhoto).toHaveBeenCalledTimes(1);
    expect(banActions.addIdentity).toHaveBeenCalledTimes(1);
    expect(banActions.removeIdentity).toHaveBeenCalledTimes(1);
    expect(banActions.record.mock.calls[0][0]).toMatchObject({
      memberId: '424242',
      memberName: '',
      bannedOn: '',
      notes: '',
      leadershipConfirmed: true,
    });
    expect(banActions.lift.mock.calls[0][0]).toMatchObject({
      banId: 3,
      reason: 'Made-up reason.',
    });
    expect(banActions.uploadPhoto.mock.calls[0][0]).toMatchObject({
      banId: 3,
      photo: 'AAAA',
    });
  });
});
