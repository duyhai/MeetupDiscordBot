import { describe, expect, it } from 'vitest';

import { ACCOUNT_MENU_SCRIPT, accountMenu } from '../../src/web/accountMenu.js';
import { hostLayout } from '../../src/web/host/hostLayout.js';
import { html, localUrl } from '../../src/web/html.js';
import { STYLE, layout } from '../../src/web/pages.js';

const NONCE = 'bm9uY2U=';
const body = html`<p>x</p>`;
const menuOf = (page: string) =>
  /<details class="acct" data-acct>[\s\S]*?<\/details>/.exec(page)?.[0] ?? '';
const navOf = (page: string) =>
  (/<nav class="site"[\s\S]*?<\/nav>/.exec(page)?.[0] ?? '').replace(
    /<svg[\s\S]*?<\/svg>/g,
    '',
  );
const labels = (fragment: string) =>
  [...fragment.matchAll(/<a [^>]*>\s*([^<]+?)\s*<\/a\s*>/g)].map((m) => m[1]);

const host = (
  user: Partial<NonNullable<Parameters<typeof hostLayout>[0]['user']>> = {},
  showPath = true,
) =>
  hostLayout({
    title: 'T',
    nonce: NONCE,
    user: { username: 'Sam Sample', csrfToken: 'tok', role: 'host', ...user },
    current: 'home',
    showPath,
    body,
  });

describe('the account menu', () => {
  const render = (username: string) =>
    accountMenu({
      username,
      badges: '',
      links: [{ href: localUrl('/host'), label: 'Host dashboard' }],
      logoutAction: localUrl('/dashboard/logout'),
      csrfToken: 'tok',
    }).value;

  it('is a closed <details>, so it works with no script', () => {
    const menu = render('Sam Sample');
    expect(menu).toMatch(/^<details class="acct" data-acct>/);
    expect(menu).not.toMatch(/<details[^>]*\sopen/);
  });

  it('shows the first name and its initial on the button, the full name inside', () => {
    const menu = render('sam the Sample');
    expect(menu).toContain('<span class="avatar" aria-hidden="true">S</span>');
    expect(menu).toContain(
      '<span class="name" aria-hidden="true"><bdi>sam</bdi></span>',
    );
    expect(menu).toContain('aria-label="Account menu for sam the Sample"');
    expect(menu).toContain('<strong><bdi>sam the Sample</bdi></strong>');
  });

  it('escapes the name everywhere it appears', () => {
    const menu = render('<b>x</b> "y"');
    expect(menu).not.toContain('<b>x</b>');
    expect(menu).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  it('a name with no letters still gets a button', () => {
    expect(render('   ')).toContain('aria-hidden="true">?</span>');
    expect(render('🙂 Sample')).toContain('aria-hidden="true">🙂</span>');
  });

  it('signs out by POST to the site it is on, with the CSRF token', () => {
    const menu = render('Sam');
    expect(menu).toMatch(
      // eslint-disable-next-line @stylistic/max-len -- one pattern, one line
      /<form method="post" action="\/dashboard\/logout">\s*<input type="hidden" name="_csrf" value="tok" \/>\s*<button type="submit" class="item">Sign out<\/button>/,
    );
  });

  it('holds the theme and style controls, hidden until the theme script runs', () => {
    const menu = render('Sam');
    expect(menu).toMatch(/data-theme-toggle\s+hidden/);
    expect(menu).toMatch(/data-palette-pick\s+hidden/);
    expect(STYLE.value).toContain(
      '.acct-menu .prefs:has(>.theme-toggle[hidden]){display:none}',
    );
  });

  it('the script only closes the menu; it never opens it or reads anything', () => {
    const script = ACCOUNT_MENU_SCRIPT.value;
    expect(script).toContain('details[data-acct]');
    expect(script).not.toMatch(/open=true|fetch\(|localStorage|innerHTML/);
    expect(script.match(/d\.open=false/g)).toHaveLength(3);
  });
});

describe('the host site header', () => {
  it('a host gets five pages on the bar; the rest are in the account menu', () => {
    const page = host({ staffRoles: ['leadership'] });
    expect(labels(navOf(page))).toEqual([
      'Home',
      'Calendar',
      'Co-host',
      'My hosting',
      'Leaderboard',
    ]);
    expect(labels(menuOf(page))).toEqual([
      'Become a host',
      'Wrapped',
      'Staff dashboard',
    ]);
  });

  it('a host outside the hosting-path audience has no Co-host or Become a host', () => {
    const page = host({}, false);
    expect(labels(navOf(page))).toEqual([
      'Home',
      'Calendar',
      'My hosting',
      'Leaderboard',
    ]);
    expect(labels(menuOf(page))).toEqual(['Wrapped']);
  });

  it('a member keeps every page they can reach on the bar', () => {
    const page = host({ role: 'member' });
    expect(labels(navOf(page))).toEqual([
      'Home',
      'Become a host',
      'Co-host',
      'Wrapped',
    ]);
    expect(labels(menuOf(page))).toEqual([]);
  });

  it('every bar link has an icon, and the nav sits inside the header', () => {
    const page = host();
    const header = page.slice(
      page.indexOf('<header'),
      page.indexOf('</header>'),
    );
    expect(header).toContain('<header class="site with-nav">');
    const nav = /<nav class="site"[\s\S]*?<\/nav>/.exec(header)?.[0] ?? '';
    expect(nav.match(/<a /g)).toHaveLength(5);
    expect(nav.match(/<svg\s+class="ico"/g)).toHaveLength(5);
    expect(nav.match(/aria-hidden="true"/g)).toHaveLength(5);
    expect(page).toContain('<body class="has-bar">');
  });

  it('signed out: the plain header, the theme buttons in it, no menu and no bar', () => {
    const page = hostLayout({ title: 'T', nonce: NONCE, body });
    expect(page).toContain('<header class="site">');
    expect(page).toContain('<body>');
    expect(page).not.toContain('data-acct');
    expect(page).not.toContain('<nav');
    expect(page).toMatch(/data-theme-toggle\s+hidden/);
    expect(page).not.toContain(ACCOUNT_MENU_SCRIPT.value);
  });

  it('the bar moves to the bottom below 800px, and the page leaves room for it', () => {
    const block =
      /@media \(max-width:799\.98px\)\{([\s\S]*?)\}\}/.exec(STYLE.value)?.[1] ??
      '';
    expect(block).toMatch(
      /header\.site\.with-nav nav\.site\{position:fixed;left:0;right:0;bottom:0/,
    );
    expect(block).toContain('env(safe-area-inset-bottom');
    expect(block).toMatch(/body\.has-bar main\{padding-bottom:calc\(88px/);
  });
});

describe('the staff site header', () => {
  const page = layout({
    title: 'T',
    nonce: NONCE,
    user: {
      username: 'Lee Sample',
      csrfToken: 'tok',
      staffRoles: ['moderator'],
    },
    current: 'home',
    body,
  });

  it('has the account menu with the way to the host site, and its own sign-out', () => {
    const menu = menuOf(page);
    expect(labels(menu)).toEqual(['Host dashboard']);
    expect(menu).toContain('action="/dashboard/logout"');
    expect(menu).toContain('<span class="badge ok">Moderator</span>');
    expect(page).toContain(
      `<script nonce="${NONCE}">${ACCOUNT_MENU_SCRIPT.value}</script>`,
    );
  });

  it('keeps its own page menu under the header, outside it', () => {
    const header = page.slice(
      page.indexOf('<header'),
      page.indexOf('</header>'),
    );
    expect(header).toContain('<header class="site">');
    expect(header).not.toContain('<nav');
    expect(page).toContain('<nav class="site"');
  });

  it('the menu opens with a short fade only when motion is allowed', () => {
    expect(STYLE.value).toMatch(
      /@media \(prefers-reduced-motion:no-preference\)\{\.acct\[open\]>\.acct-menu\{animation:acct-in/,
    );
  });
});
