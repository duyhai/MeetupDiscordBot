import { describe, expect, it } from 'vitest';

import { PAGE_PREVIEWS_URL, html } from '../../src/web/html.js';
import { hostLayout, hostLoginPage } from '../../src/web/host/hostLayout.js';
import { PageUser, STYLE, layout, loginPage } from '../../src/web/pages.js';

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
  newMembersNav: true,
  photoChecksNav: true,
};

const page = (
  user: PageUser,
  current: Parameters<typeof layout>[0]['current'] = 'home',
) => layout({ title: 'T', nonce: 'n', user, current, body: html`<p>x</p>` });

const sideOf = (doc: string) =>
  /<nav class="side"[\s\S]*?<\/nav>/.exec(doc)?.[0] ?? '';
const menuOf = (doc: string) =>
  /<nav class="site" aria-label="Dashboard pages"[\s\S]*?<\/nav>/.exec(
    doc,
  )?.[0] ?? '';
const hrefs = (part: string) =>
  [...part.matchAll(/<a href="([^"]*)"/g)].map((m) => m[1]);
/** One link of the side list, as the text a screen reader meets. */
const item = (doc: string, href: string) =>
  (
    new RegExp(`<a href="${href}"[^>]*>([\\s\\S]*?)</a>`).exec(
      sideOf(doc),
    )?.[1] ?? ''
  )
    .replace(/<span class="count[^"]*" aria-hidden="true">[^<]*<\/span>/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('the staff side list on a computer', () => {
  /** What each role's menu linked to before the side list, in order. */
  const SHARED = [
    '/dashboard',
    '/dashboard/no-shows',
    '/dashboard/no-show-history',
    '/dashboard/suspensions',
    '/dashboard/bans',
    '/dashboard/identity',
    '/dashboard/hosts/requests',
    '/dashboard/hosts/promotion',
    '/dashboard/hall-of-fame',
    '/dashboard/events',
    '/dashboard/trends',
    '/dashboard/retention',
    '/dashboard/top-hosts',
    '/dashboard/settings',
    '/dashboard/sessions',
    '/dashboard/features',
  ];
  const LEADERS = [
    ...SHARED.slice(0, 5),
    '/dashboard/members/new',
    '/dashboard/identity',
    '/dashboard/photo-checks',
    '/dashboard/hosts/requests',
    '/dashboard/hosts/new',
    '/dashboard/hosts/cohosting',
    ...SHARED.slice(7),
    PAGE_PREVIEWS_URL,
  ];

  it.each([
    ['a moderator', MOD, SHARED],
    ['the leadership team', LEAD, LEADERS],
    [
      'leadership while New hosts is off',
      { ...LEAD, newHostsNav: false },
      LEADERS.filter((h) => !/\/hosts\/(new|cohosting)$/.test(h)),
    ],
    [
      'leadership while ban-watch is off',
      { ...LEAD, newMembersNav: false },
      LEADERS.filter((h) => h !== '/dashboard/members/new'),
    ],
    [
      'leadership while photo-checks is off',
      { ...LEAD, photoChecksNav: false },
      LEADERS.filter((h) => h !== '/dashboard/photo-checks'),
    ],
    ['a moderator while all are on', { ...LEAD, ...MOD }, SHARED],
    [
      'someone with no role on record',
      { username: 'Sample', csrfToken: 't' },
      SHARED,
    ],
  ])('links %s to exactly the pages they had', (_who, user, expected) => {
    const doc = page(user);
    expect(hrefs(sideOf(doc))).toEqual(expected);
    expect(hrefs(sideOf(doc))).toEqual(hrefs(menuOf(doc)));
  });

  it('counts change no link', () => {
    const counted = page({
      ...MOD,
      menuCounts: { workspace: 4, hostPromotion: 2, bans: 'unknown' },
    });
    expect(hrefs(sideOf(counted))).toEqual(SHARED);
  });

  it('names each group once and ties its list to the name', () => {
    const side = sideOf(page(MOD));
    [
      'Member moderation',
      'Hosts &amp; events',
      'Analytics',
      'Settings',
    ].forEach((group) => {
      expect(side).toContain(`<ul role="list" aria-label="${group}">`);
      expect(side).toMatch(
        new RegExp(`<p class="side-group" aria-hidden="true">${group}</p>`),
      );
    });
  });

  it('marks the page you are on, and only it', () => {
    const side = sideOf(page(MOD, 'suspensions'));
    expect(side.match(/aria-current/g)).toHaveLength(1);
    expect(side).toMatch(
      /<a href="\/dashboard\/suspensions" aria-current="page"/,
    );
  });

  it('opens the page previews, another site, in a new tab', () => {
    expect(sideOf(page(LEAD))).toContain(
      `<a href="${PAGE_PREVIEWS_URL}" rel="noopener noreferrer" target="_blank"><span>Page previews (Storybook)</span></a>`,
    );
  });

  it('comes before the content', () => {
    const doc = page(MOD);
    expect(doc.indexOf('<nav class="side"')).toBeLessThan(doc.indexOf('<main'));
  });

  it('calls the workspace by its full name; the phone keeps the short one', () => {
    expect(item(page(MOD), '/dashboard/no-shows')).toBe('No-show workspace');
    expect(menuOf(page(MOD))).toContain('>Workspace</a>');
  });

  it('says what each count counts', () => {
    const doc = page({
      ...MOD,
      menuCounts: {
        workspace: 4,
        suspensions: 1,
        identity: 3,
        hostRequests: 50,
        hostPromotion: 2,
      },
    });
    expect(item(doc, '/dashboard/no-shows')).toBe(
      'No-show workspace, 4 to review, this month and last',
    );
    expect(item(doc, '/dashboard/suspensions')).toBe(
      'Suspensions, 1 ending this week',
    );
    expect(item(doc, '/dashboard/identity')).toBe(
      'Identity changes, 3 since yesterday',
    );
    expect(item(doc, '/dashboard/hosts/requests')).toBe(
      'Requests, 50+ waiting',
    );
    expect(item(doc, '/dashboard/hosts/promotion')).toBe('Promotion, 2 ready');
    // Red is for work that waits on staff.
    const side = sideOf(doc);
    expect(side.match(/class="count due"/g)).toHaveLength(2);
    expect(side.match(/class="count"/g)).toHaveLength(3);
    // The phone's rows and bar carry none.
    expect(menuOf(doc)).not.toContain('count');
  });

  it('shows no count for zero, and never a 0 for one that failed', () => {
    const doc = page({
      ...MOD,
      menuCounts: { workspace: 0, hostRequests: 'unknown' },
    });
    expect(item(doc, '/dashboard/no-shows')).toBe('No-show workspace');
    expect(item(doc, '/dashboard/hosts/requests')).toBe(
      'Requests, count unavailable',
    );
    expect(sideOf(doc)).toContain('>?</span>');
    expect(sideOf(doc)).not.toMatch(/>0</);
  });

  it('is not on a signed-out page', () => {
    expect(loginPage('n')).not.toContain('class="side"');
  });

  it('is drawn from 800px up on a screen only, where the old menu steps aside', () => {
    const css = STYLE.value;
    expect(css).toMatch(/(?:^|\n)nav\.side\{display:none\}/);
    const wide =
      /@media screen and \(min-width:800px\)\{([\s\S]*?)\}\}/.exec(css)?.[1] ??
      '';
    expect(wide).toContain('body.has-side>nav.side{display:block');
    expect(wide).toContain(
      'body.has-side>nav.site:not(.sections){display:none}',
    );
  });

  it('grows with the text, and marks what waits in the attention colour', () => {
    const css = STYLE.value;
    expect(css).toContain(
      'grid-template-columns:minmax(0,1fr) 12.5rem minmax(0,1056px) minmax(0,1fr)',
    );
    expect(css).toContain('14.5rem minmax(0,1056px)');
    expect(css).toMatch(/nav\.side a\{display:flex;flex-wrap:wrap;/);
    expect(css).toContain(
      'nav.side .count.due{background:var(--attn);color:var(--bg)}',
    );
  });

  it('beside it a table is measured by its own room: voided records are cards until they fit', () => {
    const css = STYLE.value;
    expect(css).toContain(
      'body.has-side>main{container:staff-main/inline-size}',
    );
    expect(css).toContain(
      '@container staff-main (max-width:46em){nav.side~main table.voided,nav.side~main table.voided tbody{display:block}',
    );
  });

  it('a small tablet, which has no side menu, measures its tables the same way', () => {
    expect(STYLE.value).toContain(
      '@media screen and (min-width:640px){body.has-side>main{container:staff-main/inline-size}',
    );
  });

  it('the suspension records are cards too where their columns do not fit, and no word is broken to squeeze in', () => {
    const css = STYLE.value;
    expect(css).toContain(
      '@container staff-main (max-width:34.98em){nav.side~main table.records,nav.side~main table.records tbody{display:block}',
    );
    expect(css).not.toContain('table.records:not(.voided)');
  });

  it('with little room the Banned rows, and with very little every table, take their phone layout', () => {
    const css = STYLE.value;
    expect(css).toContain(
      '@container staff-main (max-width:50em){nav.side~main .ban-list>li.hd{display:none}',
    );
    expect(css).toContain(
      '@container staff-main (max-width:24em){nav.side~main table.stack,nav.side~main table.stack tbody{display:block}',
    );
    expect(css).toContain(
      '@container staff-main (max-width:38em){nav.side~main .nm-checks{grid-template-columns:minmax(0,1fr)}',
    );
    expect(css).toContain(
      'nav.side~main .ft-list>li{grid-template-columns:minmax(0,1fr) auto}',
    );
    expect(css).toContain('nav.side~main table.changes tr{display:grid;');
    expect(css).toContain(
      'nav.side~main form.filters:not(.pick) :is(input,select,button){width:100%}',
    );
  });

  it("where room is short columns come closer, and Potluck's wide headings lose their spacing", () => {
    expect(STYLE.value).toContain(
      '@container staff-main (max-width:40.98em){nav.side~main table.stack :is(th,td){padding-left:2px;padding-right:2px}',
    );
    expect(STYLE.value).toContain(
      ':root[data-palette="potluck"] nav.side~main table.stack th{letter-spacing:0}}',
    );
  });

  it("Event changes' Details has room for the word CANCELLED in Potluck, the widest letters", () => {
    expect(STYLE.value).toContain(
      ':root[data-palette="potluck"] nav.side~main td[data-label="Details"]{min-width:6rem}',
    );
  });

  it("a month's no-shows are cards until the widest style's columns fit", () => {
    expect(STYLE.value).toContain(
      '@container staff-main (max-width:46em){nav.side~main table.cases,nav.side~main table.cases tbody{display:block}',
    );
  });

  it("who did it ('profile') keeps its word whole", () => {
    expect(STYLE.value).toContain(
      'nav.side~main td[data-label="By"]{overflow-wrap:break-word}',
    );
  });

  it("the group's tiles go under each other when their words do not fit", () => {
    expect(STYLE.value).toContain(
      '.home-group dl.stats{grid-template-columns:repeat(auto-fill,minmax(min(100%,max(4.5rem,30%)),1fr))}',
    );
  });

  it("a pop-up's text is its own size, wherever its button sits", () => {
    expect(/\n\.ui-dialog\{([^}]*)\}/.exec(STYLE.value)?.[1]).toMatch(
      /(?:^|;)font-size:var\(--t-base\)(?:;|$)/,
    );
  });
});

describe('a page without the side menu is not laid out for one', () => {
  const classes = (doc: string) =>
    /<body(?: class="([^"]*)")?>/.exec(doc)?.[1]?.split(' ') ?? [];
  const body = html`<p>x</p>`;
  const host = (role: 'host' | 'member', staffRoles: PageUser['staffRoles']) =>
    hostLayout({
      title: 'T',
      nonce: 'n',
      showPath: true,
      current: 'home',
      user: { username: 'Sample Host', csrfToken: 't', role, staffRoles },
      body,
    });

  it.each([
    ['a host page', host('host', [])],
    ['a member page', host('member', [])],
    ["a leader's host page", host('host', ['leadership'])],
    ['a signed-out host page', hostLayout({ title: 'T', nonce: 'n', body })],
    ['the host sign-in page', hostLoginPage('n')],
    ['the staff sign-in page', loginPage('n')],
  ])('%s has neither the menu nor its class', (_which, doc) => {
    expect(doc).not.toContain('class="side"');
    expect(classes(doc)).not.toContain('has-side');
  });

  it('every signed-in staff page has both', () => {
    for (const user of [MOD, LEAD]) {
      expect(sideOf(page(user))).not.toBe('');
      expect(classes(page(user))).toEqual(['has-bar', 'has-side']);
    }
  });

  it('and every rule for a wide screen is for a page with the menu only', () => {
    const css = STYLE.value.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors: string[] = [];
    for (const open of css.matchAll(
      /@media screen and \(min-width:(?:640|800|1200)px\)\{/g,
    )) {
      let depth = 1;
      let at = open.index + open[0].length;
      let from = at;
      for (; depth > 0; at += 1) {
        if (css[at] === '{') {
          const before = css.slice(from, at).trim();
          if (!before.startsWith('@')) {
            selectors.push(before);
          }
          depth += 1;
          from = at + 1;
        } else if (css[at] === '}') {
          depth -= 1;
          from = at + 1;
        }
      }
    }
    expect(selectors.length).toBeGreaterThan(50);
    // A list's parts after the first may start with the same scope only.
    const parts = selectors.flatMap((s) => s.split(/,(?![^(]*\))/));
    expect(
      parts
        .map((s) => s.trim())
        .filter(
          (s) =>
            !/^(?::root\[data-palette="\w+"\] )?(?:body\.has-side\b|nav\.side\b)/.test(
              s,
            ),
        ),
    ).toEqual([]);
  });
});
