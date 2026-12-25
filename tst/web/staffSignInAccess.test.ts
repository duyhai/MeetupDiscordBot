/**
 * The staff sign-in and "not staff" pages changed how they look, not who
 * gets in. The snapshot was recorded from main before that change: status,
 * Location and every header, for each kind of visitor and address. A change
 * to it is a change to access, not to layout. One was made on purpose: a
 * signed-out visitor's address now names the dashboard page to come back to.
 */
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerAllProtectedRoutes } from '../../src/web/routes/dashboardPages.js';
import { ROLE_RECHECK_MS } from '../../src/web/session.js';
import {
  closeServers,
  makeApp,
  rawRequest,
  signIn,
  startSignIn,
} from './dashboardHarness.js';
import { fakeOrganizerDeps, fakePageDeps } from './routes/pageFakes.js';

afterEach(closeServers);

const NOW = Date.parse('2026-10-01T18:00:00Z');
const PATHS = [
  '/dashboard',
  '/dashboard/suspensions',
  '/dashboard/settings',
  '/dashboard/login',
];
type Role = 'moderator' | 'leadership';

async function start(role: Role = 'moderator', isStaff = true) {
  let clock = NOW;
  let staff = isStaff;
  const { req, server } = await makeApp({
    now: () => clock,
    checkAccess: vi.fn(async () => staff),
    staffRoles: vi.fn(async () => [role]),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership: vi.fn().mockResolvedValue(role === 'leadership'),
        }),
      }),
  });
  return {
    req,
    loseRole: () => {
      staff = false;
      clock += ROLE_RECHECK_MS;
    },
    /** Status and headers, with what is random or follows the body masked. */
    ask: async (address: string, cookie?: string) => {
      const res = await rawRequest(
        server,
        'GET',
        address,
        cookie ? { Cookie: cookie } : {},
      );
      const headers = Object.fromEntries(
        Object.entries(res.headers)
          .filter(
            ([name]) => !['content-length', 'date', 'etag'].includes(name),
          )
          .map(([name, value]) => [
            name,
            value
              .replace(/'nonce-[^']+'/g, "'nonce-*'")
              .replace(/(dash_\w+)=[^;\n]+/g, '$1=*')
              .replace(/state=[^&\n]+/g, 'state=*'),
          ]),
      );
      return { reply: { status: res.status, headers }, body: res.body };
    },
  };
}

/** The callback address and cookie of a sign-in that is under way. */
async function underWay(app: Awaited<ReturnType<typeof start>>) {
  const { state, oauthCookie } = await startSignIn(app.req);
  return { back: `/dashboard/auth/callback?state=${state}`, oauthCookie };
}

const HOSTILE = [
  'https://evil.example/',
  '//evil.example',
  '/\\evil.example',
  '\\\\evil.example',
  'https:evil.example',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  '/dashboard/../../evil.example',
  '/dashboard@evil.example',
  '%2F%2Fevil.example',
  '/dashboard\r\nSet-Cookie: dash_sid=evil.example',
  '"><script>alert("evil.example")</script>',
];

describe('who gets into the staff dashboard is what it was on main', () => {
  it('status, Location and headers for every visitor and address', async () => {
    const seen: Record<string, unknown> = {};
    for (const address of PATHS) {
      /* eslint-disable no-await-in-loop -- one visitor at a time */
      seen[`signed out ${address}`] = (
        await (await start()).ask(address)
      ).reply;
      for (const role of ['moderator', 'leadership'] as const) {
        const app = await start(role);
        const cookie = await signIn(app.req);
        seen[`${role} ${address}`] = (await app.ask(address, cookie)).reply;
      }
      const lost = await start();
      const cookie = await signIn(lost.req);
      lost.loseRole();
      seen[`no longer staff ${address}`] = (
        await lost.ask(address, cookie)
      ).reply;
      /* eslint-enable no-await-in-loop */
    }
    for (const [who, isStaff, query] of [
      ['staff', true, '&code=c'],
      ['not staff', false, '&code=c'],
      ['cancelled', true, '&error=access_denied'],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const app = await start('moderator', isStaff);
      // eslint-disable-next-line no-await-in-loop
      const { back, oauthCookie } = await underWay(app);
      // eslint-disable-next-line no-await-in-loop
      const res = await app.ask(`${back}${query}`, oauthCookie);
      seen[`back from Discord, ${who}`] = res.reply;
    }
    const app = await start();
    seen['sign-in start'] = (await app.ask('/dashboard/auth/start')).reply;
    seen['back from Discord, no cookie'] = (
      await app.ask('/dashboard/auth/callback?state=x&code=c')
    ).reply;

    expect(Object.keys(seen)).toHaveLength(21);
    await expect(`${JSON.stringify(seen, null, 2)}\n`).toMatchFileSnapshot(
      path.join(__dirname, 'fixtures', 'staff-access-on-main.json'),
    );
  });

  it.each(HOSTILE)(
    'an address to go on to changes nothing and is never repeated: %j',
    async (value) => {
      const extra = ['next', 'return', 'returnTo', 'redirect_uri']
        .map((name) => `${name}=${encodeURIComponent(value)}`)
        .join('&');
      const same = async (
        app: Awaited<ReturnType<typeof start>>,
        address: string,
        cookie?: string,
      ) => {
        const plain = await app.ask(address, cookie);
        const hostile = await app.ask(
          `${address}${address.includes('?') ? '&' : '?'}${extra}`,
          cookie,
        );
        expect(hostile.reply).toEqual(plain.reply);
        expect(hostile.body).not.toContain('evil.example');
        expect(hostile.body).not.toContain('alert(');
      };
      const app = await start();
      await same(app, '/dashboard/login');
      await same(app, '/dashboard');
      await same(app, '/dashboard/suspensions');
      await same(app, '/dashboard/auth/start');
      const cookie = await signIn(app.req);
      await same(app, '/dashboard/login', cookie);

      const stranger = await start('moderator', false);
      const { back, oauthCookie } = await underWay(stranger);
      await same(stranger, `${back}&code=c`, oauthCookie);
      await same(stranger, `${back}&error=access_denied`, oauthCookie);
    },
  );
});
