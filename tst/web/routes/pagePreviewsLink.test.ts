import { afterEach, describe, expect, it } from 'vitest';

import { PAGE_PREVIEWS_URL } from '../../../src/web/html.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { closeServers, makeApp, signIn } from '../dashboardHarness.js';
import { PAGE_NOW, fakeOrganizerDeps, fakePageDeps } from './pageFakes.js';

afterEach(closeServers);

/** The production pages behind the real session gate, signed in with the given badges. */
async function setup(badges?: ('leadership' | 'moderator')[]) {
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    staffRoles: badges ? async () => badges : undefined,
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({ now: () => PAGE_NOW }),
      }),
  });
  const cookie = await signIn(req);
  return { req, get: (url: string) => req.get(url).set('Cookie', cookie) };
}

describe('page previews: the nav link', () => {
  it('is one fixed https address on GitHub Pages, under the repository name', () => {
    const url = new URL(PAGE_PREVIEWS_URL);
    expect(url.origin).toBe('https://duyhai.github.io');
    expect(url.pathname).toBe('/MeetupDiscordBot/');
    expect(url.search).toBe('?panel=false');
  });

  it('shows last under Settings for the 1.5 Leadership Team, opening the public site in a new tab', async () => {
    const { get } = await setup(['leadership']);
    const { text } = await get('/dashboard/settings');
    const settings = text.slice(text.indexOf('>Settings</summary>'));
    const link = `<a href="${PAGE_PREVIEWS_URL}" rel="noopener noreferrer" target="_blank">Page previews (Storybook)</a>`;
    expect(settings).toContain(link);
    expect(settings.indexOf(link)).toBeGreaterThan(
      settings.indexOf('>Features</a>'),
    );
    // Once in the menu and once in the phone bar's list, the same link; once
    // in a computer's side list; and nothing else on the page names the
    // previews' site.
    expect(text.split(link)).toHaveLength(3);
    const side = `<a href="${PAGE_PREVIEWS_URL}" rel="noopener noreferrer" target="_blank"><span>Page previews (Storybook)</span></a>`;
    expect(text.split(side)).toHaveLength(2);
    expect(text.split('duyhai.github.io')).toHaveLength(4);
  });

  it.each([
    ['a Moderator', ['moderator'] as const],
    ['a session with no roles read', undefined],
  ])('does not show for %s', async (_who, badges) => {
    const { get } = await setup(badges ? [...badges] : undefined);
    const { text } = await get('/dashboard/settings');
    expect(text).toContain('>Features</a>');
    expect(text).not.toContain('github.io');
    expect(text).not.toContain('Page previews');
  });
});

describe('page previews: nothing of them is on this site any more', () => {
  it.each([
    '/dashboard/storybook',
    '/dashboard/storybook/',
    '/dashboard/storybook/index.html',
    '/dashboard/storybook/page/home/case-busy.html',
  ])('%s is the plain not-found, for leadership too', async (url) => {
    const { get } = await setup(['leadership']);
    const res = await get(url);
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
  });

  it('a signed-out visitor is sent to sign in, as for any dashboard address', async () => {
    const { req } = await setup(['leadership']);
    const res = await req.get('/dashboard/storybook/');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/dashboard\/login/);
  });
});
