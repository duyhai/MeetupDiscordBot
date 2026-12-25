import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAGE_PREVIEWS_URL, html } from '../../src/web/html.js';
import { PageUser, STYLE, layout, loginPage } from '../../src/web/pages.js';
import { icon } from '../../src/web/ui/icons.js';
import { HERE_ROW_SCRIPT } from '../../src/web/ui/sectionBar.js';

const MOD: PageUser = {
  username: 'Sample Mod',
  csrfToken: 't',
  staffRoles: ['moderator'],
};
const LEAD: PageUser = {
  username: 'Sample Lead',
  csrfToken: 't',
  staffRoles: ['leadership'],
  newHostsNav: true,
};

const page = (
  user: PageUser,
  current: Parameters<typeof layout>[0]['current'],
) => layout({ title: 'T', nonce: 'n', user, current, body: html`<p>x</p>` });

/** The bottom bar's own markup. */
const barOf = (doc: string) =>
  /<nav class="site sections"[\s\S]*?<\/nav>/.exec(doc)?.[0] ?? '';
/** The menu a computer shows, as it has always been. */
const menuOf = (doc: string) =>
  /<nav class="site" aria-label="Dashboard pages"[\s\S]*?<\/nav>/.exec(
    doc,
  )?.[0] ?? '';
const links = (part: string) =>
  [
    ...part.matchAll(
      /<a href="([^"]*)"[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]*)</g,
    ),
  ].map((m) => `${m[1]} ${m[2].trim()}`);

describe('the staff bottom bar', () => {
  it.each([
    ['a moderator', MOD],
    ['the leadership team', LEAD],
    ['leadership while New hosts is off', { ...LEAD, newHostsNav: false }],
    ['someone with no role on record', { username: 'Sample', csrfToken: 't' }],
  ])(
    'lists exactly the pages the menu lists, in order, for %s',
    (_who, user) => {
      const doc = page(user, 'suspensions');
      expect(links(menuOf(doc)).length).toBeGreaterThan(10);
      expect(links(barOf(doc))).toEqual(links(menuOf(doc)));
    },
  );

  it('shows New hosts and Page previews to leadership only, as the menu does', () => {
    expect(barOf(page(LEAD, 'home'))).toContain('New hosts');
    expect(barOf(page(LEAD, 'home'))).toContain('Page previews (Storybook)');
    expect(barOf(page(MOD, 'home'))).not.toContain('New hosts');
    expect(barOf(page(MOD, 'home'))).not.toContain('Page previews');
  });

  it('writes every page link exactly as the menu does, the previews in a new tab included', () => {
    const tags = (part: string) =>
      [...part.matchAll(/<a [^>]*>[^<]+<\/a>/g)].map((m) => m[0]);
    for (const user of [MOD, LEAD]) {
      const doc = page(user, 'suspensions');
      // Home is a button with a drawing on the bar, so it is not among these.
      const home = '<a href="/dashboard">Home</a>';
      expect(tags(barOf(doc))).toEqual(
        tags(menuOf(doc)).filter((tag) => tag !== home),
      );
    }
    expect(tags(barOf(page(LEAD, 'home'))).at(-1)).toBe(
      `<a href="${PAGE_PREVIEWS_URL}" rel="noopener noreferrer" target="_blank">Page previews (Storybook)</a>`,
    );
  });

  it('has five places: Home, Members, Hosts, Analytics with a chart, Settings with a gear', () => {
    const bar = barOf(page(MOD, 'home'));
    const places = [
      ...bar.matchAll(
        /<(?:summary|a href="\/dashboard")[^>]*>(<svg[\s\S]*?<\/svg>)([^<]+)</g,
      ),
    ].map((m) => [m[2].trim(), m[1]]);
    expect(places.map(([label]) => label)).toEqual([
      'Home',
      'Members',
      'Hosts',
      'Analytics',
      'Settings',
    ]);
    const drawn = Object.fromEntries(places) as Record<string, string>;
    expect(drawn.Home).toBe(icon('home').value);
    expect(drawn.Members).toBe(icon('people').value);
    expect(drawn.Hosts).toBe(icon('calendar').value);
    expect(drawn.Analytics).toBe(icon('chart').value);
    expect(drawn.Settings).toBe(icon('gear').value);
  });

  it('each list is headed by the section name the menu uses', () => {
    const bar = barOf(page(MOD, 'home'));
    expect([...bar.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1])).toEqual([
      'Member moderation',
      'Hosts &amp; events',
      'Analytics',
      'Settings',
    ]);
  });

  it('marks the section you are in and the page you are on', () => {
    const bar = barOf(page(MOD, 'suspensions'));
    expect(bar).toMatch(
      /<summary aria-current="true">\s*<svg[\s\S]*?<\/svg>\s*Members/,
    );
    expect(bar).toContain(
      '<a href="/dashboard/suspensions" aria-current="page">Suspensions</a>',
    );
    expect(barOf(page(MOD, 'home'))).toMatch(
      /<a href="\/dashboard" aria-current="page">/,
    );
  });

  it('comes after the page content, so the keyboard reaches it last', () => {
    const doc = page(MOD, 'home');
    expect(doc.indexOf('</main>')).toBeLessThan(
      doc.indexOf('<nav class="site sections"'),
    );
    expect(
      doc.indexOf('<nav class="site" aria-label="Dashboard pages"'),
    ).toBeLessThan(doc.indexOf('<main'));
  });

  it('is not on a signed-out page', () => {
    expect(loginPage('n')).not.toContain('sections');
    expect(loginPage('n')).not.toContain('has-bar');
  });
});

describe('the phone bar adds nothing to a computer, and the side list nothing to a phone', () => {
  const before = JSON.parse(
    readFileSync(
      path.join(__dirname, 'fixtures', 'staff-layout-before-bar.json'),
      'utf8',
    ),
  ) as { mod: string; lead: string };
  /** The page as main rendered it: scripts and the stylesheet's name blanked. */
  const blank = (doc: string) =>
    doc
      .replace(
        /<script nonce="n">[\s\S]*?<\/script>/g,
        '<script nonce="n">@@</script>',
      )
      .replace(/site\.[0-9a-f]{16}\.css/, 'site.HASH.css');

  it.each([
    ['a moderator on Suspensions', MOD, 'suspensions', 'mod'],
    ['leadership on Home', LEAD, 'home', 'lead'],
  ] as const)(
    'for %s, the markup is as it was before both, but for the two, their body classes and one script that acts on a phone only',
    (_who, user, current, key) => {
      const doc = page(user, current);
      const bar = barOf(doc);
      const side = /<nav class="side"[\s\S]*?<\/nav>/.exec(doc)?.[0] ?? '';
      const row = `<script nonce="n">${HERE_ROW_SCRIPT.value}</script>`;
      expect(bar).not.toBe('');
      expect(side).not.toBe('');
      expect(doc).toContain(row);
      expect(doc).toContain('<body class="has-bar has-side">');
      expect(
        blank(
          doc
            .replace(`${bar}\n`, '')
            .replace(side, '')
            .replace(row, '')
            .replace('<body class="has-bar has-side">', '<body>'),
        ),
      ).toBe(before[key]);
    },
  );

  /** The stylesheet with every block of the given media query cut out. */
  const without = (css: string, query: string) => {
    let out = '';
    let at = 0;
    for (;;) {
      const start = css.indexOf(query, at);
      if (start === -1) {
        return out + css.slice(at);
      }
      out += css.slice(at, start);
      let depth = 0;
      let i = css.indexOf('{', start);
      do {
        depth += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0;
        i += 1;
      } while (depth > 0);
      at = i;
    }
  };

  // What is left once every block for a screen under 800px is gone, and
  // the side list's own two (sideNav.test.ts).
  const wide = [
    '@media screen and (min-width:800px)',
    '@media screen and (min-width:1200px)',
    '@media screen and (max-width:799.98px)',
    '@media (max-width:799.98px)',
    '@media (max-width:359.98px)',
  ]
    .reduce(without, STYLE.value)
    .replace(/\/\*[\s\S]*?\*\//g, '');

  it('the bar is hidden unless the screen is under 800px wide', () => {
    expect(wide).toContain('nav.site.sections{display:none}');
    // Nothing else outside the phone blocks styles the bar or its lists.
    expect(wide.replace('nav.site.sections{display:none}', '')).not.toMatch(
      /\.sections|\.sheet/,
    );
  });

  it('the body class the bar adds does nothing outside the phone blocks and print', () => {
    const rules = [...wide.matchAll(/[^{}]*has-bar[^{}]*\{[^}]*\}/g)].map((m) =>
      m[0].trim(),
    );
    expect(rules).toEqual(['body.has-bar main{padding-bottom:0}']);
    expect(STYLE.value).toContain('@media print{');
    expect(
      STYLE.value.slice(
        STYLE.value.indexOf('@media print{header.site.with-nav'),
      ),
    ).toContain('body.has-bar main{padding-bottom:0}');
  });
});

describe('the staff bar on a phone', () => {
  const css = STYLE.value;
  const block =
    /@media screen and \(max-width:799\.98px\)\{([\s\S]*?)\}\}/.exec(
      css,
    )?.[1] ?? '';
  const hostBlock =
    /@media \(max-width:799\.98px\)\{([\s\S]*?)\}\}/.exec(css)?.[1] ?? '';

  it('uses the host site bar rules, not a copy of them', () => {
    expect(hostBlock).toContain(
      'body.has-bar>nav.site.sections,header.site.with-nav nav.site{position:fixed;left:0;right:0;bottom:0',
    );
    expect(hostBlock).toMatch(
      /body\.has-bar>nav\.site\.sections \.tabs>a,body\.has-bar>nav\.site\.sections summary,header\.site\.with-nav nav\.site a\{flex:1 1 0/,
    );
    expect(css.match(/position:fixed;left:0;right:0;bottom:0/g)).toHaveLength(
      1,
    );
  });

  it('keeps clear of the home indicator and never covers the page', () => {
    expect(hostBlock).toContain('env(safe-area-inset-bottom');
    expect(hostBlock).toMatch(/body\.has-bar main\{padding-bottom:calc\(88px/);
  });

  it('shows the bar, with one line above it and none below', () => {
    expect(block).toMatch(
      /^body\.has-bar>nav\.site\.sections\{display:flex;border-bottom:0\}/,
    );
    // The rule shared with the host site: the line above, and the room for the home indicator.
    const shared =
      /body\.has-bar>nav\.site\.sections,header\.site\.with-nav nav\.site\{([^}]*)\}/.exec(
        hostBlock,
      )?.[1];
    expect(shared).toContain('border-top:1px solid var(--line);');
    expect(shared).toContain(
      'padding:var(--s1) var(--s1) calc(var(--s1) + env(safe-area-inset-bottom,0px))',
    );
  });

  it('opens a list upward from the bar, never taller than the screen has room for', () => {
    const sheet = /body\.has-bar>nav\.site\.sections \.sheet\{([^}]*)\}/.exec(
      block,
    )?.[1];
    expect(sheet).toMatch(/^position:absolute;left:0;right:0;bottom:100%;/);
    expect(sheet).toContain('max-height:calc(100dvh - 120px);overflow-y:auto');
  });

  it('labels stop growing before they touch, and keep their usual size', () => {
    const cap = /font-size:min\(\.6875rem,([\d.]+)vw\)/.exec(block);
    // Usual size is 11px from 360px up and 9px below it, so the cap must be above both.
    expect((Number(cap?.[1]) * 360) / 100).toBeGreaterThan(11);
    const small = /font-size:min\(\.5625rem,([\d.]+)vw\)/.exec(css);
    expect((Number(small?.[1]) * 320) / 100).toBeGreaterThan(9);
  });

  it('a field reached by keyboard stops clear of the bar, on the staff site only', () => {
    expect(block).toContain(
      'html:has(body.has-bar>nav.site.sections){scroll-padding-bottom:calc(124px + env(safe-area-inset-bottom,0px))}',
    );
  });

  it('takes the menu rows away and leaves one row: the pages of the section you are in', () => {
    expect(block).toContain(
      'body.has-bar>nav.site:not(.sections) .tabs>a,body.has-bar>nav.site:not(.sections) summary,',
    );
    expect(block).toContain(
      'body.has-bar>nav.site:not(.sections):not(:has(summary.here)){display:none}',
    );
  });

  it('opening a list moves nothing on the page: no rule depends on a list being open elsewhere', () => {
    expect(css).not.toContain(':has(details[open])');
  });

  it('buttons and list rows are at least 44px tall', () => {
    expect(hostBlock).toMatch(/min-height:52px/);
    expect(block).toMatch(
      /body\.has-bar>nav\.site\.sections \.sheet a\{[^}]*min-height:48px/,
    );
  });
});
