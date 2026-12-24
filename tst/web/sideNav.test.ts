import { describe, expect, it } from 'vitest';

import { PAGE_PREVIEWS_URL, html } from '../../src/web/html.js';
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
    ...SHARED.slice(5, 7),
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
    ['a moderator while both are on', { ...LEAD, ...MOD }, SHARED],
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
    expect(wide).toContain('body.has-bar>nav.side{display:block');
    expect(wide).toContain(
      'body.has-bar>nav.site:not(.sections){display:none}',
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
      'body.has-bar>main{container:staff-main/inline-size}',
    );
    expect(css).toContain(
      '@container staff-main (max-width:43em){nav.side~main table.voided,nav.side~main table.voided tbody{display:block}',
    );
  });

  it('with little room the Banned rows, and with very little every table, take their phone layout', () => {
    const css = STYLE.value;
    expect(css).toContain(
      '@container staff-main (max-width:47em){nav.side~main .ban-list>li.hd{display:none}',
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

  it('Potluck, whose letters are the widest, drops the letter spacing of its headings where room is short', () => {
    expect(STYLE.value).toContain(
      '@container staff-main (max-width:37.98em){:root[data-palette="potluck"] nav.side~main table.stack th{letter-spacing:0}',
    );
  });

  it("a pop-up's text is its own size, wherever its button sits", () => {
    expect(/\n\.ui-dialog\{([^}]*)\}/.exec(STYLE.value)?.[1]).toMatch(
      /(?:^|;)font-size:var\(--t-base\)(?:;|$)/,
    );
  });
});
