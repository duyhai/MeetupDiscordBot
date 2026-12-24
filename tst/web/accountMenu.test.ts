import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import {
  ACCOUNT_MENU_SCRIPT,
  APPEARANCE_READY_SCRIPT,
  accountMenu,
} from '../../src/web/accountMenu.js';
import {
  hostErrorPage,
  hostLayout,
  hostLoginPage,
} from '../../src/web/host/hostLayout.js';
import { html, localUrl } from '../../src/web/html.js';
import { STYLE, layout } from '../../src/web/pages.js';

const NONCE = 'bm9uY2U=';
const body = html`<p>x</p>`;
const menuOf = (page: string) =>
  /<details class="acct(?: here)?" data-acct>[\s\S]*?<\/details>/.exec(
    page,
  )?.[0] ?? '';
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
    expect(script.match(/d\.open=false/g)).toHaveLength(4);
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

  it('signed out: the plain header, an Appearance menu with the theme choices, no bar', () => {
    const page = hostLayout({ title: 'T', nonce: NONCE, body });
    expect(page).toContain('<header class="site">');
    expect(page).toContain('<body>');
    expect(page).not.toContain('<nav');
    // One menu, named, holding only Theme and Style.
    expect(page.match(/<details/g)).toHaveLength(1);
    expect(page).toContain('<details class="acct appear" data-acct>');
    expect(page).toContain('<summary aria-label="Appearance">');
    expect(page).toMatch(/data-theme-toggle\s+hidden/);
    expect(page).toContain('data-palette-pick');
    expect(page).not.toContain('Sign out');
    expect(page).not.toContain('class="who"');
    // The same script closes it (Escape, a click outside, focus leaving).
    expect(page).toContain(ACCOUNT_MENU_SCRIPT.value);
    expect(page).not.toContain('signin-foot');
  });

  it('the Appearance button: quiet, no arrow, icon alone on a phone, gone without scripts', () => {
    expect(STYLE.value).toContain('.acct.appear>summary::after{content:none}');
    expect(STYLE.value).toContain(
      '@media (max-width:479.98px){header.site .acct.appear>summary{width:40px;',
    );
  });

  it('the Appearance button is hidden until a script says scripts run, in every browser', () => {
    // Hidden by default, not by a media query some browsers do not know.
    expect(STYLE.value).toContain(
      '\n.acct.appear{display:none}\n.can-appear .acct.appear{display:block}',
    );
    expect(STYLE.value).not.toContain('scripting:none){.acct.appear');
    const page = hostLayout({ title: 'T', nonce: NONCE, body });
    const head = /<head>[\s\S]*<\/head>/.exec(page)?.[0] ?? '';
    // In the head, so the button is there at first paint.
    expect(head).toContain(
      `<script nonce="${NONCE}">document.documentElement.classList.add('can-appear');</script>`,
    );
    // A signed-in page has the account menu, which works without scripts.
    expect(host()).not.toContain('can-appear');
    type Marked = { document: { documentElement: { className: string } } };
    const dom = new JSDOM('<html><head></head><body></body></html>', {
      runScripts: 'outside-only',
    });
    const window = dom.window as Marked & { eval(code: string): unknown };
    expect(window.document.documentElement.className).toBe('');
    window.eval(APPEARANCE_READY_SCRIPT.value);
    expect(window.document.documentElement.className).toBe('can-appear');
  });

  it('the Appearance icon and its word sit on one centre line', () => {
    const css = STYLE.value;
    // The button centres its children...
    expect(css).toMatch(
      /\n\.acct>summary\{display:inline-flex;align-items:center;/,
    );
    // ...and the two children are boxes of the same height, so centred
    // boxes mean centred ink: the word's line is as tall as the icon.
    const icon =
      /\.acct\.appear \.icon\{display:block;flex:none;width:(\d+)px;height:(\d+)px\}/.exec(
        css,
      );
    const word =
      /\.acct\.appear \.name\{display:block;line-height:(\d+)px\}/.exec(css);
    expect(icon?.[1]).toBe(icon?.[2]);
    expect(word?.[1]).toBe(icon?.[2]);
    // Nothing later moves either of them.
    expect(css.match(/\.acct\.appear \.(icon|name)[^{]*\{/g)).toHaveLength(2);
    expect(css).toContain('.acct.appear>summary{gap:6px;padding:0 var(--s3);');
    expect(css).toMatch(/\.acct\.appear>summary\{[^}]*line-height:1\}/);
  });

  it.each([
    ['a signed-in page', () => host()],
    ['a signed-out page', () => hostLayout({ title: 'T', nonce: NONCE, body })],
    ['the sign-in page', () => hostLoginPage(NONCE)],
    [
      'the sign-in page from a pay link',
      () => hostLoginPage(NONCE, undefined, '/host/pay/k3x9mm'),
    ],
    ['an error page', () => hostErrorPage(404, NONCE)],
  ])('%s opens and closes its body once', (_name, render) => {
    const page = render();
    expect(page.match(/<body[\s>]/g)).toHaveLength(1);
    expect(page.match(/<\/body>/g)).toHaveLength(1);
    expect(page.indexOf('<main')).toBeGreaterThan(page.indexOf('<body'));
    expect(page.indexOf('</main>')).toBeLessThan(page.indexOf('</body>'));
  });

  it('a centered page: one card in the middle and the footer line, signed out only', () => {
    const page = hostLayout({ title: 'T', nonce: NONCE, body, centered: true });
    expect(page).toContain('<body class="signin-page">');
    expect(page).toContain('Run by volunteers for the 1.5 Gen Asians group');
    const signedIn = hostLayout({
      title: 'T',
      nonce: NONCE,
      body,
      centered: true,
      user: { username: 'Sample Host', csrfToken: 'x' },
    });
    expect(signedIn).toContain('<body class="has-bar">');
    expect(signedIn).not.toContain('signin-foot');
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

describe('review fixes: focus, clipping, print, you are here', () => {
  const css = STYLE.value;

  it('keyboard focus stops above the bottom bar', () => {
    const at = css.indexOf('html:has(body.has-bar){scroll-padding-bottom:');
    expect(at).toBeGreaterThan(-1);
    expect(css.slice(at)).toMatch(
      /^html:has\(body\.has-bar\)\{scroll-padding-bottom:calc\(72px \+ env\(safe-area-inset-bottom,0px\)\)\}/,
    );
    // Inside the block that makes the bar, so it applies exactly when the bar is fixed.
    expect(css.slice(css.lastIndexOf('@media', at), at)).toContain(
      '@media (max-width:799.98px){',
    );
  });

  it('below 1000px, beside the links, the account button is the initial and its caret, so the links are never clipped', () => {
    expect(css).toContain(
      '@media (max-width:999.98px){header.site.with-nav .acct>summary{gap:var(--s1);padding:3px var(--s2) 3px 3px}\n' +
        'header.site.with-nav .acct .name{display:none}}',
    );
  });

  it('the bar and the account button are not printed', () => {
    expect(css).toContain(
      '@media print{header.site.with-nav nav.site,header.site .acct,.can-appear header.site .acct.appear{display:none}\n' +
        'body.has-bar main{padding-bottom:0}',
    );
  });

  it.each([
    ['path', 'Become a host'],
    ['wrapped', 'Wrapped'],
  ] as const)(
    'a host on a page that lives in the menu (%s) is told so, on the link and the button',
    (current, label) => {
      const page = hostLayout({
        title: 'T',
        nonce: NONCE,
        user: { username: 'Sam Sample', csrfToken: 'tok', role: 'host' },
        current,
        showPath: true,
        body,
      });
      const menu = menuOf(page);
      expect(menu).toContain('<details class="acct here" data-acct>');
      expect(menu.match(/aria-current="page"/g)).toHaveLength(1);
      expect(menu).toMatch(new RegExp(`aria-current="page"\\s*>${label}</a`));
      expect(navOf(page)).not.toContain('aria-current');
    },
  );

  it('on a bar page nothing in the menu is marked', () => {
    expect(menuOf(host())).toContain('<details class="acct" data-acct>');
    expect(menuOf(host())).not.toContain('aria-current');
  });
});

interface El {
  open: boolean;
  focus(): void;
  querySelector(selector: string): El | null;
  dispatchEvent(event: object): boolean;
}
type EventMaker = new (type: string, init?: object) => object;
interface Win {
  eval(code: string): unknown;
  dispatchEvent(event: object): boolean;
  document: El & {
    activeElement: El | null;
    getElementById(id: string): El | null;
  };
  KeyboardEvent: EventMaker;
  MouseEvent: EventMaker;
  FocusEvent: EventMaker;
  Event: EventMaker;
}

describe('the menu script, run in a page', () => {
  function page() {
    const markup = host()
      .split('<body')[1]
      .replace(/^[^>]*>/, '')
      .replace(/<script[\s\S]*?<\/script>/g, '');
    const dom = new JSDOM(
      `<body><a id="before" href="#">before</a>${markup}<a id="after" href="#">after</a></body>`,
      { runScripts: 'outside-only' },
    );
    const window = dom.window as Win;
    window.eval(ACCOUNT_MENU_SCRIPT.value);
    const doc = window.document;
    const need = (el: El | null): El => {
      if (!el) {
        throw new Error('missing element');
      }
      return el;
    };
    const details = need(doc.querySelector('details[data-acct]'));
    const summary = need(details.querySelector('summary'));
    const inside = need(details.querySelector('.acct-menu a.item'));
    const who = need(details.querySelector('.who'));
    const after = need(doc.getElementById('after'));
    const press = (target: El, key: string) =>
      target.dispatchEvent(
        new window.KeyboardEvent('keydown', { key, bubbles: true }),
      );
    const click = (target: El) =>
      target.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    return { window, doc, details, summary, inside, who, after, press, click };
  }

  it('never opens the menu', () => {
    const p = page();
    expect(p.details.open).toBe(false);
    p.click(p.after);
    p.press(p.doc, 'Escape');
    expect(p.details.open).toBe(false);
  });

  it('a click inside keeps it open; a click outside closes it', () => {
    const p = page();
    p.details.open = true;
    p.click(p.inside);
    expect(p.details.open).toBe(true);
    p.click(p.who);
    expect(p.details.open).toBe(true);
    p.click(p.after);
    expect(p.details.open).toBe(false);
  });

  it('Escape inside closes it and puts focus back on the button', () => {
    const p = page();
    p.details.open = true;
    p.inside.focus();
    p.press(p.inside, 'Escape');
    expect(p.details.open).toBe(false);
    expect(p.doc.activeElement).toBe(p.summary);
  });

  it('Escape closes it from anywhere, without pulling focus away from where it is', () => {
    const p = page();
    p.details.open = true;
    p.after.focus();
    p.press(p.after, 'Escape');
    expect(p.details.open).toBe(false);
    expect(p.doc.activeElement).toBe(p.after);
  });

  it('another key does nothing', () => {
    const p = page();
    p.details.open = true;
    p.press(p.inside, 'Enter');
    expect(p.details.open).toBe(true);
  });

  it('closes when keyboard focus leaves it, not when it moves within it', () => {
    const p = page();
    p.details.open = true;
    const out = (from: El, to: El | null) =>
      from.dispatchEvent(
        new p.window.FocusEvent('focusout', {
          bubbles: true,
          relatedTarget: to,
        }),
      );
    out(p.summary, p.inside);
    expect(p.details.open).toBe(true);
    // Focus going nowhere (a click on plain page text) is the click handler's job.
    out(p.inside, null);
    expect(p.details.open).toBe(true);
    out(p.inside, p.after);
    expect(p.details.open).toBe(false);
  });

  it('closes when the page comes back from the back/forward cache', () => {
    const p = page();
    p.details.open = true;
    const show = new p.window.Event('pageshow');
    Object.defineProperty(show, 'persisted', { value: true });
    p.window.dispatchEvent(show);
    expect(p.details.open).toBe(false);
  });
});

describe('the count on Home', () => {
  const css = STYLE.value;
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  it('is readable in every theme and style: its two colours always contrast 4.5 or more', () => {
    expect(css).toMatch(
      /nav\.site a \.count\{[^}]*background:var\(--attn\);color:var\(--attn-soft\)/,
    );
    const pairs = [
      ...css.matchAll(/--attn:(#[0-9a-f]{6});\s*--attn-soft:(#[0-9a-f]{6})/g),
    ];
    // Light and dark for each of the four styles (dark is written twice: chosen, and by system setting).
    expect(pairs.length).toBeGreaterThanOrEqual(8);
    pairs.forEach(([, attn, soft]) => {
      expect(contrast(attn, soft)).toBeGreaterThanOrEqual(4.5);
    });
    // Every place either colour is set, it is set with the other.
    expect(css.match(/--attn:#/g)).toHaveLength(pairs.length);
  });
});

describe('header follow-ups', () => {
  const css = STYLE.value;

  it('only the header with links drops the name, and it keeps the caret that says "menu"', () => {
    // A header with no links (staff) has the room: nothing hides its name or caret.
    expect(css).not.toMatch(
      /@media \(max-width:999\.98px\)\{[^@]*header\.site \.acct \.name\{display:none/,
    );
    expect(css).not.toMatch(/\.acct>summary::after[^{]*\{display:none/);
    expect(css).toContain('header.site.with-nav .acct .name{display:none}');
  });

  it('on a phone every header shows the initial and the caret, so the button stays on the row of the group name', () => {
    expect(css).toContain(
      '@media (max-width:479.98px){header.site .acct>summary{gap:var(--s1);padding:3px var(--s2) 3px 3px}\n' +
        'header.site .acct .name{display:none}}',
    );
  });

  it('marks the closed button on a menu page with a ring in the text colour, not a tint', () => {
    expect(css).toContain(
      '.acct.here>summary{border-color:var(--fg);box-shadow:0 0 0 1px var(--fg)}',
    );
  });

  it('shrinks the bar labels under 360px so five fit at 320', () => {
    expect(css).toContain(
      '@media (max-width:359.98px){body.has-bar>nav.site.sections .tabs>a,body.has-bar>nav.site.sections summary,\n' +
        'header.site.with-nav nav.site a{font-size:.5625rem;letter-spacing:-.02em;' +
        'padding-left:0;padding-right:0}}',
    );
  });

  it('Potluck keeps the room under the staff links for the second-row band', () => {
    const base =
      ':root[data-palette="potluck"] nav.site{border-bottom:0;padding:var(--s2) 0}';
    const fix =
      '@media (scripting:enabled){:root[data-palette="potluck"] nav.site{padding-bottom:calc(var(--tap) + 1px + var(--s2))}}';
    expect(css).toContain(fix);
    // It has to come after the shorthand it corrects.
    expect(css.indexOf(fix)).toBeGreaterThan(css.indexOf(base));
  });
});
