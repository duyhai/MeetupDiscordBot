import type express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SERVER_ROLES } from '../../src/constants.js';
import { HostResolution, StaffRole } from '../../src/lib/hosts/eligibility.js';
import { hostLayout } from '../../src/web/host/hostLayout.js';
import { hostPage } from '../../src/web/host/hostPageKit.js';
import { html } from '../../src/web/html.js';
import { errorPage, layout, loginPage } from '../../src/web/pages.js';
import { dashboardRoleChecks } from '../../src/web/roleGate.js';
import { ROLE_RECHECK_MS } from '../../src/web/session.js';
import { USER, closeServers, makeApp, signIn } from './dashboardHarness.js';
import { FakeCache } from './fakeCache.js';
import {
  DISCORD_USER,
  HOST,
  makeHostApp,
  signInWithDiscord,
} from './host/hostHarness.js';

afterEach(closeServers);

const headerOf = (page: string) => {
  const header = page.slice(page.indexOf('<header'), page.indexOf('</header>'));
  expect(header).toContain('Signed in as');
  return header;
};
/** The header's badge labels, in the order they read. */
const badgesOf = (page: string) =>
  [
    ...headerOf(page).matchAll(/<span class="badge [a-z]+">([^<]+)<\/span>/g),
  ].map(([, label]) => label);

/** Rewrites every stored session, as one saved by an earlier version. */
function editSessions(
  cache: FakeCache,
  edit: (session: Record<string, unknown>) => void,
) {
  for (const [key, raw] of cache.values) {
    if (key.includes('-session-')) {
      const session = JSON.parse(raw) as Record<string, unknown>;
      edit(session);
      cache.values.set(key, JSON.stringify(session));
    }
  }
}

describe('the signed-in name', () => {
  it.each([
    ['staff', layout],
    ['host', hostLayout],
  ])('%s header: the name alone is bold, and escaped', (_site, render) => {
    const header = headerOf(
      render({
        title: 'T',
        nonce: 'n',
        user: { username: 'Robin <i>Example</i>', csrfToken: 'c' },
        body: html`<p>x</p>`,
      }),
    );
    expect(header).toMatch(
      // eslint-disable-next-line @stylistic/max-len -- one pattern, one line
      /<span\s*><span class="sr-only">Signed in as <\/span\s*><strong\s*><bdi>Robin &lt;i&gt;Example&lt;\/i&gt;<\/bdi><\/strong\s*><\/span\s*>/,
    );
  });
});

describe('host header badges', () => {
  const pages = (router: express.Router) => {
    router.get('/', (_req, res) => {
      hostPage(res, { title: 'T', body: html`<p>x</p>` });
    });
  };
  const MEMBER: HostResolution = {
    kind: 'member',
    meetupMemberId: '4242',
    discordUserId: DISCORD_USER.id,
  };
  const PROMOTED = { ...HOST, tier: 'promoted' } as HostResolution;

  async function home(resolution: HostResolution) {
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(resolution),
      pages,
    });
    const sid = await signInWithDiscord(req);
    const res = await req.get('/host').set('Cookie', sid);
    expect(res.status).toBe(200);
    return res.text;
  }

  it.each<[string, HostResolution, StaffRole[], string[]]>([
    ['leadership', HOST, ['leadership'], ['Leadership']],
    ['a moderator', HOST, ['moderator'], ['Moderator']],
    ['an organizer', HOST, ['organizer'], ['Organizer']],
    ['a promoted host', PROMOTED, [], ['Community Host']],
    ['a host with nothing else', HOST, [], ['Guest Host']],
    ['a member with no staff role', MEMBER, [], ['Member']],
    ['a moderator who never hosted', MEMBER, ['moderator'], ['Moderator']],
    [
      'every role at once',
      PROMOTED,
      ['organizer', 'moderator', 'leadership'],
      ['Leadership', 'Moderator', 'Organizer', 'Community Host'],
    ],
  ])('%s', async (_who, resolution, staffRoles, expected) => {
    expect(
      badgesOf(await home({ ...resolution, staffRoles } as HostResolution)),
    ).toEqual(expected);
  });

  it('a moderator does not get the Leadership dashboard button', async () => {
    const page = await home({
      ...HOST,
      staffRoles: ['moderator'],
    } as HostResolution);
    expect(page).not.toContain('Leadership dashboard');
  });

  it.each<[string, HostResolution, string[]]>([
    ['no badge for a host', HOST, []],
    ['no badge for a member', MEMBER, []],
    // Promotion is a row in our database, not a Discord role.
    ['Community Host alone for a promoted host', PROMOTED, ['Community Host']],
  ])('Discord roles that could not be read: %s', async (_who, r, expected) => {
    expect(badgesOf(await home(r))).toEqual(expected);
  });

  it.each([
    ['not an array', 'leadership'],
    ['an unknown role', ['leadership', 'admin']],
    ['not role names', [1]],
    ['null', null],
  ])('refuses a stored session whose staffRoles are %s', async (_what, bad) => {
    const { req, cache } = await makeHostApp({ pages });
    const sid = await signInWithDiscord(req);
    editSessions(cache, (session) => {
      session.staffRoles = bad;
    });
    const res = await req.get('/host').set('Cookie', sid);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/host/login');
  });

  it('a session without roles works with no badge; a re-check adds them, and a failed read drops them again', async () => {
    let now = 0;
    const resolve = vi.fn().mockResolvedValue({ ...HOST, staffRoles: [] });
    const { req, cache } = await makeHostApp({
      now: () => now,
      resolve,
      pages,
    });
    const sid = await signInWithDiscord(req);
    editSessions(cache, (session) => {
      delete session.staffRoles;
      delete session.role;
    });
    const badges = async () => {
      const res = await req.get('/host').set('Cookie', sid);
      expect(res.status).toBe(200);
      return badgesOf(res.text);
    };
    expect(await badges()).toEqual([]);
    resolve.mockResolvedValue({ ...HOST, staffRoles: ['moderator'] });
    now = ROLE_RECHECK_MS;
    expect(await badges()).toEqual(['Moderator']);
    expect(await badges()).toEqual(['Moderator']);
    resolve.mockResolvedValue(HOST);
    now = 2 * ROLE_RECHECK_MS;
    expect(await badges()).toEqual([]);
    expect(await badges()).toEqual([]);
  });
});

describe('staff header', () => {
  const HOST_BUTTON =
    /<a\s+class="item"\s+href="\/host"\s*>\s*Host dashboard\s*<\/a\s*>/;

  async function staffApp(roleIds: string[]) {
    let clock = 0;
    const fetchRoles = vi.fn(async (_id: string) => roleIds);
    const app = await makeApp({
      ...dashboardRoleChecks(fetchRoles),
      now: () => clock,
    });
    const cookie = await signIn(app.req);
    const page = async (path = '/dashboard') => {
      const res = await app.req.get(path).set('Cookie', cookie);
      expect(res.status).toBe(200);
      return res.text;
    };
    const at = (ms: number) => {
      clock = ms;
    };
    return { ...app, fetchRoles, page, at };
  }

  it.each([
    ['leadership', [SERVER_ROLES.leadership], ['Leadership']],
    ['a moderator', [SERVER_ROLES.moderator], ['Moderator']],
    [
      'every role at once, and nothing for roles that are not staff ones',
      [
        SERVER_ROLES.guest_host,
        SERVER_ROLES.organizer,
        SERVER_ROLES.moderator,
        SERVER_ROLES.leadership,
      ],
      ['Leadership', 'Moderator', 'Organizer'],
    ],
  ])('badges: %s', async (_who, roleIds, expected) => {
    const { page } = await staffApp(roleIds);
    expect(badgesOf(await page())).toEqual(expected);
    expect(badgesOf(await page('/dashboard/settings'))).toEqual(expected);
  });

  it('asks Discord once per role check, never per page', async () => {
    const { page, at, fetchRoles } = await staffApp([SERVER_ROLES.moderator]);
    expect(fetchRoles).toHaveBeenCalledTimes(1);
    await page();
    await page('/dashboard/settings');
    expect(fetchRoles).toHaveBeenCalledTimes(1);
    fetchRoles.mockResolvedValue([
      SERVER_ROLES.moderator,
      SERVER_ROLES.organizer,
    ]);
    at(ROLE_RECHECK_MS);
    expect(badgesOf(await page())).toEqual(['Moderator', 'Organizer']);
    expect(badgesOf(await page())).toEqual(['Moderator', 'Organizer']);
    expect(fetchRoles).toHaveBeenCalledTimes(2);
  });

  it('a session from before badges works with none, then gains them at the re-check', async () => {
    const { page, at, cache } = await staffApp([SERVER_ROLES.leadership]);
    editSessions(cache, (session) => {
      delete session.staffRoles;
    });
    expect(badgesOf(await page())).toEqual([]);
    at(ROLE_RECHECK_MS);
    expect(badgesOf(await page())).toEqual(['Leadership']);
  });

  it.each([
    ['a string', 'leadership'],
    ['an object', { leadership: true }],
    ['a number', 7],
    ['null', null],
    ['an unknown role', ['moderator', 'admin']],
  ])(
    'stored badge roles that are %s are ignored, signing no one out',
    async (_what, bad) => {
      const { page, cache } = await staffApp([SERVER_ROLES.moderator]);
      editSessions(cache, (session) => {
        session.staffRoles = bad;
      });
      // page() expects a 200.
      expect(badgesOf(await page())).toEqual([]);
    },
  );

  it('badge roles that cannot be read show no badge and refuse no one', async () => {
    let clock = 0;
    const staffRoles = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(['moderator'])
      .mockRejectedValueOnce(new Error('down'));
    const { req } = await makeApp({ staffRoles, now: () => clock });
    const cookie = await signIn(req);
    const badges = async () => {
      const res = await req.get('/dashboard').set('Cookie', cookie);
      expect(res.status).toBe(200);
      return badgesOf(res.text);
    };
    expect(await badges()).toEqual([]);
    clock = ROLE_RECHECK_MS;
    expect(await badges()).toEqual(['Moderator']);
    clock = 2 * ROLE_RECHECK_MS;
    expect(await badges()).toEqual([]);
  });

  it('stored badge roles never admit: access is the live check alone', async () => {
    const { req, cache, at, fetchRoles } = await staffApp([
      SERVER_ROLES.moderator,
    ]);
    const cookie = await signIn(req);
    editSessions(cache, (session) => {
      session.staffRoles = ['leadership'];
    });
    fetchRoles.mockResolvedValue([]);
    at(ROLE_RECHECK_MS);
    const res = await req.get('/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(403);
  });

  it('has the Host dashboard button on signed-in pages only', async () => {
    const { page } = await staffApp([SERVER_ROLES.moderator]);
    expect(headerOf(await page())).toMatch(HOST_BUTTON);
    expect(headerOf(await page('/dashboard/settings'))).toMatch(HOST_BUTTON);
    expect(loginPage('n')).not.toMatch(HOST_BUTTON);
    expect(errorPage(403, 'n')).not.toMatch(HOST_BUTTON);
  });
});

describe('dashboardRoleChecks', () => {
  it('a role removed between two access checks is refused at the second', async () => {
    const fetchRoles = vi.fn().mockResolvedValue([SERVER_ROLES.moderator]);
    const { checkAccess } = dashboardRoleChecks(fetchRoles);
    expect(await checkAccess(USER.id)).toBe(true);
    // No badge read in between: what the first check kept is still there.
    fetchRoles.mockResolvedValue([]);
    expect(await checkAccess(USER.id)).toBe(false);
  });

  it('every access check reads Discord afresh; the badge reuses that read once', async () => {
    const fetchRoles = vi
      .fn()
      .mockResolvedValueOnce([SERVER_ROLES.moderator])
      .mockResolvedValue([]);
    const { checkAccess, staffRoles } = dashboardRoleChecks(fetchRoles);
    expect(await checkAccess(USER.id)).toBe(true);
    expect(await staffRoles(USER.id)).toEqual(['moderator']);
    expect(fetchRoles).toHaveBeenCalledTimes(1);
    expect(await checkAccess(USER.id)).toBe(false);
    expect(fetchRoles).toHaveBeenCalledTimes(2);
    // Nothing kept from the refused check: the badge would read again.
    expect(await staffRoles(USER.id)).toEqual([]);
    expect(fetchRoles).toHaveBeenCalledTimes(3);
  });
});
