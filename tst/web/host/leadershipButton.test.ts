import type express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HostResolution,
  StaffRole,
} from '../../../src/lib/hosts/eligibility.js';
import {
  hostErrorPage,
  hostLoginPage,
  hostLogoutUnconfirmedPage,
  requestChooserPage,
} from '../../../src/web/host/hostLayout.js';
import { hostPage } from '../../../src/web/host/hostPageKit.js';
import { html } from '../../../src/web/html.js';
import {
  DISCORD_USER,
  HOST,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

/** The header's link to the staff dashboard, wherever its attributes break. */
const BUTTON =
  /<a\s+class="button ghost"\s+href="\/dashboard"\s*>\s*Leadership dashboard\s*<\/a\s*>/;
const NONCE = 'bm9uY2U=';
const TEN_MIN = 10 * 60 * 1000;

const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: '4242',
  discordUserId: DISCORD_USER.id,
};

/** A real host page on a path a member may reach and on one only a host may. */
const pages = (router: express.Router) => {
  ['/', '/history'].forEach((path) => {
    router.get(path, (_req, res) => {
      hostPage(res, { title: 'T', body: html`<p>x</p>` });
    });
  });
};

const withStaff = (
  resolution: HostResolution,
  staffRoles?: StaffRole[],
): HostResolution => ({ ...resolution, ...(staffRoles ? { staffRoles } : {}) });

const headerOf = (page: string) =>
  page.slice(page.indexOf('<header'), page.indexOf('</header>'));

async function homeOf(resolution: HostResolution) {
  const { req } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(resolution),
    pages,
  });
  const res = await req
    .get('/host')
    .set('Cookie', await signInWithDiscord(req));
  expect(res.status).toBe(200);
  expect(res.text).toContain('Signed in as');
  return res.text;
}

describe('the Leadership dashboard button in the host header', () => {
  it.each([
    ['a host', withStaff(HOST, ['leadership'])],
    [
      'a host who is also an organizer',
      withStaff(HOST, ['organizer', 'leadership']),
    ],
    ['a member who never hosted', withStaff(MEMBER, ['leadership'])],
  ])('leadership sees it as %s', async (_who, resolution) => {
    expect(headerOf(await homeOf(resolution))).toMatch(BUTTON);
  });

  it.each([
    ['an organizer who hosts', withStaff(HOST, ['organizer'])],
    ['an organizer who never hosted', withStaff(MEMBER, ['organizer'])],
    ['a host with no staff role', withStaff(HOST, [])],
    ['a member with no staff role', withStaff(MEMBER)],
  ])('%s does not', async (_who, resolution) => {
    expect(await homeOf(resolution)).not.toContain('/dashboard');
  });

  it('a session without staffRoles does not, until the re-check finds the role; losing it hides the button', async () => {
    let now = 0;
    const resolve = vi.fn().mockResolvedValue(HOST);
    const { req, cache } = await makeHostApp({
      now: () => now,
      resolve,
      pages,
    });
    const sid = await signInWithDiscord(req);
    for (const [key, raw] of cache.values) {
      if (key.startsWith('host-session-')) {
        const session = JSON.parse(raw) as { staffRoles?: string[] };
        delete session.staffRoles;
        cache.values.set(key, JSON.stringify(session));
      }
    }
    const home = async () => {
      const res = await req.get('/host').set('Cookie', sid);
      expect(res.status).toBe(200);
      return res.text;
    };
    expect(await home()).not.toContain('/dashboard');
    resolve.mockResolvedValue(withStaff(HOST, ['leadership']));
    now = TEN_MIN;
    expect(await home()).toMatch(BUTTON);
    resolve.mockResolvedValue(HOST);
    now = 2 * TEN_MIN;
    expect(await home()).not.toContain('/dashboard');
  });

  it('an error page does not show it, even to leadership', async () => {
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(withStaff(MEMBER, ['leadership'])),
      pages,
    });
    const res = await req
      .get('/host/history')
      .set('Cookie', await signInWithDiscord(req));
    expect(res.status).toBe(403);
    expect(res.text).not.toContain('/dashboard');
  });

  it.each([
    ['sign-in', hostLoginPage(NONCE)],
    ['sign-out not confirmed', hostLogoutUnconfirmedPage(NONCE)],
    ['error', hostErrorPage(500, NONCE)],
    [
      'request chooser',
      requestChooserPage(NONCE, '12', {
        host: '/host/requests/12',
        leadership: '/dashboard/requests',
      }),
    ],
  ])('the signed-out %s page does not show it', (_page, page) => {
    expect(headerOf(page)).not.toContain('/dashboard');
  });
});
