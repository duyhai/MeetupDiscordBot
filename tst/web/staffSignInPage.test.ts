import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ACCOUNT_MENU_SCRIPT,
  APPEARANCE_READY_SCRIPT,
} from '../../src/web/accountMenu.js';
import { html } from '../../src/web/html.js';
import { hostLoginPage } from '../../src/web/host/hostLayout.js';
import {
  STYLE,
  errorPage,
  homePage,
  layout,
  loginPage,
  logoutUnconfirmedPage,
  notStaffPage,
} from '../../src/web/pages.js';
import { ROLE_RECHECK_MS } from '../../src/web/session.js';
import {
  closeServers,
  makeApp,
  signIn,
  startSignIn,
} from './dashboardHarness.js';

afterEach(closeServers);

const mainOf = (page: string) =>
  /<main[\s\S]*<\/main>/.exec(page)?.[0].replace(/\s+/g, ' ') ?? '';
const linksOf = (page: string) =>
  [...mainOf(page).matchAll(/<a\b([^>]*)>([^<]*)<\/a\s*>/g)].map((m) => [
    /href="([^"]*)"/.exec(m[1])?.[1],
    m[2].trim(),
    /class="([^"]*)"/.exec(m[1])?.[1],
  ]);
const FOOTER = /<footer class="signin-foot">[\s\S]*?<\/footer>/;

describe('the staff sign-in page', () => {
  const page = loginPage('n');

  it('is the host sign-in card: the same body class, card, dumpling and footer', () => {
    const host = hostLoginPage('n');
    const dumpling = /<svg\s+class="dumpling"[\s\S]*?<\/svg>/;
    for (const p of [page, host]) {
      expect(p).toContain('<body class="signin-page">');
      expect(p).toContain('<div class="card signin-card">');
      expect(p.match(/class="dumpling"/g)).toHaveLength(1);
    }
    expect(dumpling.exec(page)?.[0]).toBe(dumpling.exec(host)?.[0]);
    expect(FOOTER.exec(page)?.[0]).toBe(FOOTER.exec(host)?.[0]);
    expect(FOOTER.exec(page)?.[0]).toContain('Run by volunteers');
  });

  it('has one button, Discord, and a line that leads to the member and host site', () => {
    expect(linksOf(page)).toEqual([
      ['/dashboard/auth/start', 'Sign in with Discord', 'button go'],
      ['/host', 'Go to the member and host site', undefined],
    ]);
    expect(mainOf(page)).toContain('<h1>Staff sign-in</h1>');
    expect(mainOf(page)).toContain(
      'For Moderators and the 1.5 Leadership Team.',
    );
    expect(mainOf(page)).toContain(
      'We check your role in our Discord server each time. Not staff?',
    );
  });

  it('after a cancelled try, shows the notice on the same card', () => {
    const cancelled = loginPage('n', 'Sign-in was cancelled.');
    expect(mainOf(cancelled)).toContain(
      '<p class="note">Sign-in was cancelled.</p>',
    );
    expect(page).not.toContain('class="note"');
    expect(linksOf(cancelled)).toEqual(linksOf(page));
  });
});

describe('the page for someone who is not staff', () => {
  const page = notStaffPage('n');

  it('is the same card, with no dumpling', () => {
    expect(page).toContain('<body class="signin-page">');
    expect(page).toContain('<div class="card signin-card">');
    expect(page).toMatch(FOOTER);
    expect(page).not.toContain('dumpling');
  });

  it('has its own tab title, and a gap between its two buttons', () => {
    expect(page).toContain(
      '<title>For staff only · 1.5 Gen Asians staff</title>',
    );
    expect(STYLE.value).toContain(
      '\n.signin-card .go+.go{margin-top:var(--s2)}\n',
    );
  });

  it('says why, leads to the member and host site first, and says who to ask', () => {
    expect(mainOf(page)).toContain('<h1>This part is for staff</h1>');
    expect(mainOf(page)).toContain(
      'The Discord account you signed in with is not a Moderator or on the 1.5 Leadership Team.',
    );
    expect(linksOf(page)).toEqual([
      ['/host', 'Go to the member and host site', 'button go'],
      [
        '/dashboard/auth/start',
        'Try another Discord account',
        'button ghost go',
      ],
    ]);
    expect(mainOf(page)).toContain(
      'Think this is a mistake? Ask the Leadership Team in Discord.',
    );
  });

  it('has no link back to the dashboard, which would lead round to sign-in again', () => {
    expect(page).not.toContain('Back to the dashboard');
    expect(page).not.toMatch(/href="\/dashboard(\/login)?"/);
  });
});

describe('who sees the "not staff" page', () => {
  const HEADING = 'This part is for staff';

  it('someone refused as they come back from Discord', async () => {
    const { req } = await makeApp({
      checkAccess: vi.fn().mockResolvedValue(false),
    });
    const { state, oauthCookie } = await startSignIn(req);
    const res = await req
      .get(`/dashboard/auth/callback?state=${state}&code=c`)
      .set('Cookie', oauthCookie);
    expect(res.status).toBe(403);
    expect(res.text).toContain(HEADING);
  });

  it('someone whose role is gone at the re-check', async () => {
    let clock = Date.parse('2026-10-01T18:00:00Z');
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req } = await makeApp({ now: () => clock, checkAccess });
    const cookie = await signIn(req);
    checkAccess.mockResolvedValue(false);
    clock += ROLE_RECHECK_MS;
    const res = await req.get('/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(403);
    expect(res.text).toContain(HEADING);
  });

  it('not staff whose form was refused: they are staff, so they keep the way back', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const res = await req.post('/dashboard/logout').set('Cookie', cookie);
    expect(res.status).toBe(403);
    expect(res.text).not.toContain(HEADING);
    expect(res.text).toContain('Back to the dashboard');
  });
});

describe('the header of the staff pages without an account', () => {
  it.each([
    ['sign-in', loginPage('n')],
    ['not staff', notStaffPage('n')],
    ['an error', errorPage(503, 'n')],
    ['sign-out not confirmed', logoutUnconfirmedPage('n')],
  ])('%s: one Appearance button, wired by the menu script', (_name, page) => {
    const header = /<header[\s\S]*<\/header>/.exec(page)?.[0] ?? '';
    expect(header.match(/<summary aria-label="Appearance">/g)).toHaveLength(1);
    expect(header).toMatch(/data-theme-toggle\s+hidden/);
    const scripts = [
      ...page.matchAll(/<script nonce="n">([\s\S]*?)<\/script>/g),
    ].map((m) => m[1]);
    expect(scripts).toHaveLength(3);
    expect(scripts[1]).toBe(APPEARANCE_READY_SCRIPT.value);
    expect(scripts[2]).toBe(ACCOUNT_MENU_SCRIPT.value);
    expect(page.match(/<body/g)).toHaveLength(1);
  });

  it('no error page has a dumpling', () => {
    for (const status of [400, 403, 404, 429, 500, 502, 503] as const) {
      expect(errorPage(status, 'n')).not.toContain('dumpling');
    }
    expect(logoutUnconfirmedPage('n')).not.toContain('dumpling');
  });

  it('a signed-in page keeps its account menu, and is never the centred card', () => {
    const user = { username: 'Sample Mod', csrfToken: 't' };
    const home = homePage(user, 'n');
    expect(home).not.toContain('aria-label="Appearance"');
    expect(home).not.toContain(APPEARANCE_READY_SCRIPT.value);
    const asked = layout({
      title: 'T',
      nonce: 'n',
      user,
      centered: true,
      body: html`<p>x</p>`,
    });
    expect(asked).not.toContain('signin-page');
    expect(asked).not.toContain('signin-foot');
  });

  it.each([
    ['sign-in', loginPage('n'), true],
    ['a cancelled sign-in', loginPage('n', 'Sign-in was cancelled.'), true],
    ['not staff', notStaffPage('n'), true],
    ['a failed sign-in', errorPage(400, 'n'), false],
    ['sign-out not confirmed', logoutUnconfirmedPage('n'), false],
  ])(
    "%s: never the phone's bottom bar, nor the room kept for it",
    (_name, page, isCard) => {
      expect(page).not.toMatch(/has-bar|<nav/);
      expect(page).toContain(
        isCard ? '<body class="signin-page">' : '<body>\n',
      );
      expect(FOOTER.test(page)).toBe(isCard);
    },
  );

  it.each([false, true])(
    'a signed-in page has the bar and never the footer that would sit under it (centered: %s)',
    (centered) => {
      const page = layout({
        title: 'T',
        nonce: 'n',
        user: { username: 'Sample Mod', csrfToken: 't' },
        centered,
        body: html`<p>x</p>`,
      });
      expect(page).toContain('<body class="has-bar has-side">');
      expect(page.match(/<nav class="site sections"/g)).toHaveLength(1);
      expect(page).not.toMatch(/<footer|signin-page/);
    },
  );
});
