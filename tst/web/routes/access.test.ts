import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DASHBOARD_BASE } from '../../../src/lib/reports/dashboardPaths.js';
import {
  createDashboardRouter,
  protectedRouteList,
} from '../../../src/web/dashboardRouter.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { ROLE_RECHECK_MS } from '../../../src/web/session.js';
import { clientFor } from '../../setup/loopbackServer.js';
import {
  Client,
  ORIGIN,
  closeServers,
  listen,
  makeDeps,
  signIn,
} from '../dashboardHarness.js';
import {
  PAGE_NOW,
  emptyNewHostsDeps,
  fakeNewMembers,
  fakeLinkMeetupDeps,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';
import { photoCheckWorld, samplePerson } from './photoCheckFakes.js';

afterEach(closeServers);

const SAMPLE_PARAMS: Record<string, string> = {
  period: '2026-09',
  memberId: '123456',
  id: '1',
  identityId: '1',
  side: 'old',
  rowId: '1',
  action: 'approve',
  eventId: '311000001',
  key: 'hosting-path',
  token: 'x'.repeat(22),
};

/** Photo checks with one save, number 1. */
function savedPhotoChecks() {
  const world = photoCheckWorld([samplePerson(1)]);
  world.batches.push({
    batch: {
      id: 1,
      savedByDiscord: '123456789012345678',
      savedAt: PAGE_NOW,
      people: 1,
      stillMarked: 1,
      undone: null,
    },
    people: [
      {
        memberId: '1001',
        name: 'Sample Person 1',
        nameHidden: false,
        state: 'marked',
        undone: null,
      },
    ],
  });
  return world.checks;
}

/**
 * The router production builds: the same protectedRoutes hook, fake data.
 * One clock for the router (sessions, role re-check) and the pages, so a
 * test that advances it moves both.
 */
function buildRouter(clock: () => number = () => PAGE_NOW.getTime()) {
  const { deps } = makeDeps({ now: clock });
  const router = createDashboardRouter({
    ...deps,
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        linkMeetup: fakeLinkMeetupDeps(),
        // A 1.5 Leadership Team member, so the record-suspension confirm
        // page answers 200; a Moderator's refusal is in workspace.test.ts.
        pages: fakePageDeps({
          now: () => new Date(clock()),
          isLeadership: vi.fn().mockResolvedValue(true),
          // The New hosts page is a 404 without these (the feature is off).
          ...emptyNewHostsDeps(() => new Date(clock())),
          // Nor the Photo checks page without its own.
          photoChecks: savedPhotoChecks(),
          // So are the New members page and its pictures.
          banWatchOn: async () => true,
          newMembers: fakeNewMembers({
            sightings: [
              {
                memberId: SAMPLE_PARAMS.memberId,
                name: 'Sample Ann',
                firstSeenOn: PAGE_NOW.toISOString().slice(0, 10),
              },
            ],
            photos: {
              [SAMPLE_PARAMS.memberId]: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
            },
          }),
        }),
      }),
  });
  return { deps, router };
}

// Derived from the router itself, never hand-written: a page added through
// registerAllProtectedRoutes is in the matrix by construction.
const MATRIX_ROUTER = buildRouter().router;
const ROUTES = protectedRouteList(MATRIX_ROUTER);

/** Express 5 layer shape, read only to find layers protectedRouteList cannot list. */
interface StackLayer {
  name: string;
  route?: unknown;
  handle: { stack?: StackLayer[] };
}

/**
 * The names of the protected router's non-route layers, in order. Anything
 * mounted with use() inside the hook (a sub-router, a path-scoped handler)
 * is a non-route layer that protectedRouteList skips, so it shows up here.
 */
function protectedUseLayers(router: express.Router): string[] {
  const outer = (router as unknown as { stack: StackLayer[] }).stack;
  const gate = outer.findIndex((l) => l.name === 'dashboardSessionGate');
  const inner = outer[gate + 1]?.handle.stack ?? [];
  return inner.filter((l) => !l.route).map((l) => l.name);
}
const GETS = ROUTES.filter((r) => r.method === 'get');
const UNSAFE = ROUTES.filter((r) => r.method !== 'get' && r.method !== 'head');

/** Statuses other than 200 that a signed-in, allowed GET is expected to answer. */
const EXPECTED_ALLOWED: Record<string, number> = {
  'GET /organizer-login/complete': 400,
  // Photo addresses are made for one page of one leader; this one is not.
  'GET /photo-checks/photo/:token': 404,
  'GET /link/meetup/complete': 400,
};

/**
 * What every state-changing route answers to a signed-in POST with a valid
 * token and an empty form. Required for each one, so a crash (500) or a
 * rate-limit answer (429) fails rather than passing as "not 403".
 */
const EXPECTED_UNSAFE_ALLOWED: Record<string, number> = {
  'POST /logout': 303,
  'POST /organizer-login/start': 200,
  'POST /sessions/revoke': 303,
  'POST /reports/:period/refresh': 303,
  // An empty form has no action: 'invalid', back to the month.
  'POST /no-shows/:period/rows/:rowId': 303,
  'POST /no-shows/:period/sync': 303,
  // The switch for marks from both places is off: there is no such page.
  'POST /no-shows/:period/marks': 404,
  'POST /no-shows/:period/forgive': 404,
  // A fake Leadership check says no: refused, back to the Banned tab.
  'POST /bans': 303,
  // An empty form ticks nobody: said on the page, nothing saved.
  'POST /photo-checks/people': 422,
  // The one made-up save is undone, back to it.
  'POST /photo-checks/saves/:id/undo': 303,
  // An empty import is refused in place, in its reopened pop-up.
  'POST /bans/import': 422,
  'POST /bans/:id/lift': 303,
  'POST /bans/:id/identities': 303,
  'POST /bans/:id/identities/:identityId/remove': 303,
  // A fake Leadership check says no: refused, back to the records.
  'POST /suspensions/:id/date': 303,
  'POST /suspensions/:id/comments': 303,
  // Add suspension: refused or recorded, back to the records; the review of
  // an empty form comes back refused (the fake answers 'invalid').
  'POST /suspensions': 303,
  'POST /suspensions/add': 422,
  'POST /bans/:id/photo': 303,
  // A fake Leadership check says no: refused, back to the queue.
  'POST /hosts/requests/:id/:action': 303,
  // Past the guard and the Leadership check; an empty form names no ask:
  // refused, back to the queue. (With the feature off it is a 404:
  // hostRequests.test.ts.)
  'POST /hosts/feedback/ask': 303,
  // A fake Leadership check says no: refused, back to the member's page.
  'POST /hosts/promotion/:memberId': 303,
  // Saves nothing: a Safari reload of a refused save lands here.
  'POST /features': 303,
  // An empty form is 'invalid', back to the Features page.
  'POST /features/testers': 303,
  'POST /features/:key': 303,
  // A fake Leadership check says no: refused, back to the home page.
  'POST /wrapped/backfill/run': 303,
  // A fake Leadership check says no: refused, back to the home page.
  'POST /wrapped/snapshot/run': 303,
  // A fake Leadership check says no: refused, back to the Settings page.
  'POST /wrapped/rebuild': 303,
  // Snapshot now: a fake job says started, back to the list.
  'POST /events/snapshot': 303,
};

function concrete(path: string): string {
  return `${DASHBOARD_BASE}${path.replace(
    /:([A-Za-z]+)/g,
    (_m, name: string) => {
      const sample = SAMPLE_PARAMS[name];
      if (sample === undefined) {
        throw new Error(`add a sample for :${name}`);
      }
      return sample;
    },
  )}`.replace(/\/$/, '');
}

const label = (r: { method: string; path: string }) =>
  `${r.method.toUpperCase()} ${r.path}`;

async function setup() {
  let clock = PAGE_NOW.getTime();
  const { deps, router } = buildRouter(() => clock);
  const app = express();
  app.set('trust proxy', 1);
  app.use(DASHBOARD_BASE, router);
  const req = clientFor(await listen(app));
  return {
    deps,
    req,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

async function csrfToken(req: Client, cookie: string): Promise<string> {
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const match = /name="_csrf" value="([^"]+)"/.exec(home.text);
  if (!match) {
    throw new Error('home page has no CSRF field');
  }
  return match[1];
}

describe('access matrix', () => {
  it('is built from the protected router', () => {
    expect(ROUTES.length).toBeGreaterThan(0);
    const labels = ROUTES.map(label);
    expect(labels).toContain('GET /');
    expect(labels).toContain('POST /logout');
    expect(labels).toContain('GET /organizer-login');
    expect(labels).toContain('GET /sessions');
    expect(labels).toContain('POST /sessions/revoke');
    expect(labels).toContain('GET /hall-of-fame');
    expect(labels).toContain('GET /hall-of-fame/:period');
    expect(labels).toContain('GET /no-show-history');
    expect(labels).toContain('GET /no-show-history/:period');
    expect(labels).toContain('GET /no-show-history/members/:memberId');
    expect(labels).toContain('POST /reports/:period/refresh');
    expect(labels).toContain('GET /identity');
    expect(labels).toContain('GET /identity/changes/:id/thumb/:side');
    expect(labels).toContain('GET /bans/:id/photo');
    expect(labels).not.toContain('GET /link-progress');
    expect(labels).toContain('GET /bans');
    expect(labels).toContain('POST /bans/:id/identities');
    expect(labels).toContain('POST /bans/:id/identities/:identityId/remove');
    expect(labels).toContain('POST /suspensions/:id/date');
    expect(labels).toContain('POST /suspensions/:id/comments');
    expect(labels).toContain('GET /features');
    expect(labels).toContain('POST /features/:key');
    expect(labels).toContain('POST /features/testers');
    expect(labels).toContain('GET /trends');
    expect(labels).toContain('GET /retention');
    expect(labels).toContain('GET /top-hosts');
    expect(labels).toContain('GET /no-shows');
    expect(labels).toContain('GET /no-shows/:period');
    expect(labels).toContain('GET /no-shows/:period/rows/:rowId/suspend');
    expect(labels).toContain('POST /no-shows/:period/rows/:rowId');
    expect(labels).toContain('POST /no-shows/:period/sync');
    expect(labels).toContain('POST /no-shows/:period/marks');
    expect(labels).toContain('POST /no-shows/:period/forgive');
    expect(UNSAFE.length).toBeGreaterThan(0);
  });

  it('has no use() layers the route list cannot see', () => {
    // Only the CSRF / Origin / rate-limit guard first and the 404 fallback
    // last. A page mounted with router.use(...) would be gated but missing
    // from the matrix, so any extra layer fails here.
    expect(protectedUseLayers(MATRIX_ROUTER)).toEqual([
      'dashboardUnsafeMethodGuard',
      'dashboardNotFound',
    ]);
  });

  it('has a sample for every route parameter', () => {
    for (const route of ROUTES) {
      expect(() => concrete(route.path)).not.toThrow();
    }
  });

  describe.each(GETS.map((r) => [label(r), r] as const))(
    '%s',
    (name, route) => {
      const path = concrete(route.path);

      it('signed out → 302 to /dashboard/login, back to this page after it', async () => {
        const { req } = await setup();
        const res = await req.get(path);
        expect(res.status).toBe(302);
        // A picture is not a page to come back to, nor is a hop to or from Meetup.
        const next =
          /\/(photo|photo-checks\/photo\/[\w-]+|thumb\/[a-z]+|organizer-login\/complete|link\/meetup\/(start|complete))$/.test(
            path,
          )
            ? ''
            : `?next=${encodeURIComponent(path)}`;
        expect(res.headers.location).toBe(
          `/dashboard/login${path === DASHBOARD_BASE ? '' : next}`,
        );
      });

      it('role gone at re-check → 403', async () => {
        const { deps, req, advance } = await setup();
        const cookie = await signIn(req);
        advance(ROLE_RECHECK_MS);
        vi.mocked(deps.checkAccess).mockResolvedValueOnce(false);
        const res = await req.get(path).set('Cookie', cookie);
        expect(res.status).toBe(403);
      });

      it(`allowed → ${EXPECTED_ALLOWED[name] ?? 200}`, async () => {
        const { req } = await setup();
        const cookie = await signIn(req);
        const res = await req.get(path).set('Cookie', cookie);
        expect(res.status).toBe(EXPECTED_ALLOWED[name] ?? 200);
      });

      it('answers no-store and nosniff', async () => {
        const { req } = await setup();
        const cookie = await signIn(req);
        const res = await req.get(path).set('Cookie', cookie);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
      });
    },
  );

  describe.each(UNSAFE.map((r) => [label(r), r] as const))(
    '%s',
    (name, route) => {
      const path = concrete(route.path);
      const send = (req: Client) => {
        const method = route.method as 'post' | 'put' | 'patch' | 'delete';
        return req[method](path);
      };

      it('signed out → 403', async () => {
        const { req } = await setup();
        const res = await send(req).set('Origin', ORIGIN).type('form').send({});
        expect(res.status).toBe(403);
      });

      it('no token → 403', async () => {
        const { req } = await setup();
        const cookie = await signIn(req);
        const res = await send(req)
          .set('Cookie', cookie)
          .set('Origin', ORIGIN)
          .type('form')
          .send({});
        expect(res.status).toBe(403);
      });

      it('wrong token → 403', async () => {
        const { req } = await setup();
        const cookie = await signIn(req);
        const res = await send(req)
          .set('Cookie', cookie)
          .set('Origin', ORIGIN)
          .type('form')
          .send({ _csrf: 'not-the-token' });
        expect(res.status).toBe(403);
      });

      it('cross-site → 403', async () => {
        const { req } = await setup();
        const cookie = await signIn(req);
        const token = await csrfToken(req, cookie);
        const res = await send(req)
          .set('Cookie', cookie)
          .set('Origin', ORIGIN)
          .set('Sec-Fetch-Site', 'cross-site')
          .type('form')
          .send({ _csrf: token });
        expect(res.status).toBe(403);
      });

      it(`with a token → ${EXPECTED_UNSAFE_ALLOWED[name] ?? '(add an expected status)'}`, async () => {
        expect(
          EXPECTED_UNSAFE_ALLOWED[name],
          'add an expected status',
        ).toBeDefined();
        const { req } = await setup();
        const cookie = await signIn(req);
        const token = await csrfToken(req, cookie);
        const res = await send(req)
          .set('Cookie', cookie)
          .set('Origin', ORIGIN)
          .set('Sec-Fetch-Site', 'same-origin')
          .type('form')
          .send({ _csrf: token });
        expect(res.status).toBe(EXPECTED_UNSAFE_ALLOWED[name]);
      });
    },
  );
});
