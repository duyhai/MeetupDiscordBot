import { describe, expect, it } from 'vitest';

import {
  ANY_QUERY,
  FETCHES,
  LinkTargets,
  STORY_LINKS,
  noteLink,
  pageFile,
  previewScript,
  rewriteLinks,
  storyFor,
} from '../../storybook/links.js';
import { findLeaks, strayLinks } from '../../storybook/checks.js';
import { Site, renderPage } from '../../storybook/render.js';

const to: LinkTargets = {
  who: 'host',
  storyHref: (id) => `../stories/${id}.html`,
  noteHref: '../note/default.html',
};
const hrefs = (page: string) =>
  [...page.matchAll(/<a\b[^>]*\shref="([^"]*)"/g)].map((m) => m[1]);

describe('page previews: which story a link opens', () => {
  it('the host bar and account menu each have a story', () => {
    for (const path of [
      '/host',
      '/host/calendar',
      '/host/path/cohost',
      '/host/history',
      '/host/leaderboard',
      '/host/path',
      '/host/wrapped',
    ]) {
      expect(storyFor('host', path), path).toMatch(
        /^host-[a-z0-9-]+--[a-z0-9-]+$/,
      );
    }
  });

  it('a member is kept on the member stories where there is one', () => {
    expect(storyFor('host', '/host')).toBe('host-home--busy');
    expect(storyFor('member', '/host')).toBe('host-home-as-a-member--member');
    expect(storyFor('member', '/host/path/cohost')).toBe(
      'host-co-host-events--as-a-member',
    );
    // No member story of its own: the host's.
    expect(storyFor('member', '/host/wrapped')).toBe(
      storyFor('host', '/host/wrapped'),
    );
  });

  it('a query picks the story, and an unknown query has none', () => {
    expect(storyFor('host', '/host/leaderboard?view=all&hosts=all')).toBe(
      'host-leaderboard--all-hosts',
    );
    expect(storyFor('host', '/host/calendar?month=2027-01&view=tiles')).toBe(
      undefined,
    );
    expect(storyFor('host', '/host/history?type=games&year=2026')).toBe(
      undefined,
    );
  });

  it('only the pages named in ANY_QUERY ignore their query', () => {
    expect(ANY_QUERY).toEqual(['/host/create', '/host/wrapped']);
    expect(storyFor('host', '/host/create?day=2026-12-05')).toBe(
      'host-host-an-event--form',
    );
    expect(storyFor('host', '/host/wrapped?year=2025')).toBe(
      'host-wrapped--this-year',
    );
  });

  it('nothing outside the host pages and the staff dashboard has a story', () => {
    for (const path of ['/dashboards', '/guest-host', '/', '/hostile', '']) {
      for (const who of ['host', 'leadership'] as const) {
        expect(storyFor(who, path), path).toBe(undefined);
      }
    }
  });

  it('the host menu opens the staff Home, and the staff menu the host Home', () => {
    expect(storyFor('host', '/dashboard')).toBe('staff-home--leadership');
    expect(storyFor('leadership', '/host')).toBe('host-home--busy');
    expect(storyFor('moderator', '/host')).toBe('host-home--busy');
    expect(storyFor('leadership', '/dashboard/bans')).toBe(
      'staff-banned--leadership',
    );
    expect(storyFor('moderator', '/dashboard/bans')).toBe(
      'staff-banned--moderator',
    );
  });
});

describe('page previews: rewriting a page', () => {
  it('a link with a story goes to its file and names the story', () => {
    const out = rewriteLinks(
      '<a class="x" href="/host/calendar">Calendar</a>',
      to,
    );
    expect(out).toBe(
      '<a class="x" data-preview-story="host-calendar--tiles" href="../stories/host-calendar--tiles.html">Calendar</a>',
    );
  });

  it('keeps the real query at the end, for page scripts that look for it', () => {
    const out = rewriteLinks(
      '<a href="/host/leaderboard?view=all&amp;hosts=all">Show all</a>',
      to,
    );
    expect(hrefs(out)).toEqual([
      '../stories/host-leaderboard--all-hosts.html?view=all&amp;hosts=all',
    ]);
    expect(out).toMatch(/href="[^"]*hosts=all"/);
  });

  it('a link with no story goes to the note page, with the real path in the fragment', () => {
    const out = rewriteLinks(
      '<a href="/host/calendar?month=2027-01&amp;view=tiles">Next</a>',
      to,
    );
    expect(out).toContain('data-preview-note="link"');
    expect(hrefs(out)).toEqual([
      '../note/default.html#kind=link&amp;path=%2Fhost%2Fcalendar%3Fmonth%3D2027-01%26view%3Dtiles',
    ]);
  });

  it.each([
    'https://www.meetup.com/g/events/101/',
    '//evil.example/x',
    'mailto:someone',
    'javascript:alert(1)',
    'relative/page',
    '',
  ])(
    'a link to anywhere else (%s) goes to the note page as an outside link',
    (href) => {
      const out = rewriteLinks(`<a href="${href}" target="_blank">x</a>`, to);
      expect(out).toContain('data-preview-note="out"');
      expect(hrefs(out)).toHaveLength(1);
      expect(
        hrefs(out)[0].startsWith('../note/default.html#kind=out&amp;path='),
      ).toBe(true);
    },
  );

  it('leaves a link within the page alone', () => {
    const page = '<a class="skip" href="#main">Skip</a>';
    expect(rewriteLinks(page, to)).toBe(page);
  });

  it('without a known file (the dev server) a story link falls back to the note page but still names its story', () => {
    const out = rewriteLinks('<a href="/host">Home</a>', {
      ...to,
      storyHref: () => undefined,
    });
    expect(out).toContain('data-preview-story="host-home--busy"');
    expect(hrefs(out)[0].startsWith('../note/default.html#kind=link')).toBe(
      true,
    );
  });

  it('a form is sent nowhere: a GET to the note page, saying what it was', () => {
    const out = rewriteLinks(
      '<form method="post" action="/host/logout"><button>Sign out</button></form>',
      to,
    );
    expect(out).toBe(
      '<form method="get" data-preview-form="POST /host/logout" ' +
        'action="../note/default.html#kind=form&amp;path=POST%20%2Fhost%2Flogout">' +
        '<button>Sign out</button></form>',
    );
    expect(rewriteLinks('<form class="f">', to)).toContain(
      'data-preview-form="GET this page"',
    );
  });

  it('a dialog form is the page own business', () => {
    const page = '<form method="dialog"><button>Close</button></form>';
    expect(rewriteLinks(page, to)).toBe(page);
  });

  it('text from the page cannot break out of the attribute', () => {
    const out = rewriteLinks('<a href="/host/x?a=&quot;&gt;&lt;b">x</a>', to);
    expect(out).not.toMatch(/href="[^"]*[<>]/);
    expect(out.match(/"/g)).toHaveLength(4);
  });
});

describe('page previews: what a built page may link to', () => {
  const exists = (file: string) => file.startsWith('../');

  it('finds a link to the real site, another site, or a file that is not there', () => {
    expect(
      strayLinks(
        '<a href="/host/calendar">a</a><a href="https://x.example/">b</a>' +
          '<form action="/host/logout"></form><script src="/host/assets/leaflet.js"></script>' +
          '<a href="missing.html">c</a><a href="//x.example/">d</a>',
        exists,
      ),
    ).toEqual([
      'href="/host/calendar"',
      'href="https://x.example/"',
      'action="/host/logout"',
      'src="/host/assets/leaflet.js"',
      'href="missing.html"',
      'href="//x.example/"',
    ]);
  });

  it('accepts preview files (with a query or fragment), links within the page and data images', () => {
    expect(
      strayLinks(
        '<a href="../home/a.html?hosts=all">a</a><a href="../note/default.html#kind=link&amp;path=%2Fhost">b</a>' +
          '<a href="#main">c</a><img src="data:image/png;base64,AAAA"><link rel="stylesheet" href="../assets/site.css">',
        exists,
      ),
    ).toEqual([]);
  });

  it('an address on the real site or another site is stray even if a file by that name exists', () => {
    expect(
      strayLinks(
        '<a href="/host/calendar">a</a><a href="https://x.example/">b</a><a href="mailto:x">c</a>',
        () => true,
      ),
    ).toEqual([
      'href="/host/calendar"',
      'href="https://x.example/"',
      'href="mailto:x"',
    ]);
  });

  it('does not read a script own text as markup (an address to another site in it is still found: checks.test.ts)', () => {
    expect(
      strayLinks(
        '<script>var a=\'<a href="/host/calendar">\';</script>',
        exists,
      ),
    ).toEqual([]);
  });
});

describe('page previews: nothing that looks real', () => {
  it('finds a Discord-sized number and an email address', () => {
    expect(findLeaks('id 123456789012345678 here')).toEqual([
      '123456789012345678',
    ]);
    expect(findLeaks('"12345678901234567"')).toEqual(['12345678901234567']);
    expect(findLeaks('write to someone@example.org today')).toEqual([
      'someone@example.org',
    ]);
  });

  it('made-up data has neither', () => {
    expect(
      findLeaks('Sample Ann, id 5001, event 2062, 2026-12-01T18:00:00Z'),
    ).toEqual([]);
    // Too short, or part of a file name: not an id.
    expect(
      findLeaks(
        '1234567890123456 site.0ebfc65fc4247d92.css 0.1234567890123456',
      ),
    ).toEqual([]);
  });
});

describe('page previews: the script in every page', () => {
  it('carries its table as data that cannot close the script tag', () => {
    const script = previewScript({
      links: { '/host': ['host-home--busy', '../home/a.html'] },
      any: ANY_QUERY,
      note: '../note/default.html',
      fetches: { '/host/x': '</script><script>alert(1)' },
      root: '../',
    });
    expect(script).not.toContain('</script>');
    expect(script).toContain('"host-home--busy"');
  });
});

/** A made-up site: every story and page is a file one folder up. */
const site: Site = {
  storyHref: (id) => `../stories/${id}.html`,
  pageHref: (name, query) =>
    `../${pageFile(name, query).replace(/^page\//, '')}`,
  assetHref: (address) => `../assets/${address.split('?')[0].split('/').pop()}`,
  root: '../',
};
const PAGES: [string, Record<string, string>][] = [
  ['home', { case: 'busy' }],
  ['member', {}],
  ['shell', { who: 'leader', open: '1', current: 'home', name: 'Dee Sample' }],
  ['shell', { who: 'out', open: '0', current: 'home', name: 'Dee Sample' }],
  ['calendar', { view: 'tiles' }],
  ['history', {}],
  ['leaderboard', { view: 'all', hosts: 'short' }],
  ['profile', {}],
  ['path', { who: 'volunteer', attended: '5', passed: '0' }],
  ['guide', { who: 'volunteer', attended: '5', passed: '0' }],
  ['quiz', { who: 'volunteer', attended: '5', passed: '0' }],
  ['cohost', { who: 'volunteer' }],
  ['request', { who: 'host', id: '1' }],
  ['create', {}],
  ['eventrequest', { id: '31' }],
  ['wrapped', {}],
  ['signin', { next: '', notice: '' }],
  ['note', {}],
];

describe('page previews: the real pages, rendered as the build renders them', () => {
  it.each(PAGES)(
    '%s %o: every link, form and file stays inside the previews',
    async (name, query) => {
      const page = await renderPage(name, query, site);
      expect(strayLinks(page, (file) => file.startsWith('../'))).toEqual([]);
      // Every link is a story's file or the note page; every form is the note page.
      for (const tag of page.match(/<a\b[^>]*\shref="[^#][^>]*>/g) ?? []) {
        expect(tag).toMatch(
          /data-preview-story="[a-z0-9-]+" href="\.\.\/stories\/|data-preview-note="(link|out)" href="\.\.\/note\/default\.html#/,
        );
      }
      for (const tag of page.match(/<form\b[^>]*>/g) ?? []) {
        expect(tag).toMatch(
          /method="get" data-preview-form="[^"]+" action="\.\.\/note\/default\.html#kind=form/,
        );
      }
      expect(findLeaks(page, { own: true, allowed: new Set() })).toEqual([]);
      expect(page).toContain('data-preview-banner');
      expect(page).toContain('made-up data');
    },
  );

  it('event pictures on Home are drawn ones written into the page; one event has none', async () => {
    const page = await renderPage('home', { case: 'busy' }, site);
    const pictures = [
      ...page.matchAll(/<img\s+class="tile-photo ev-cover"\s+src="([^"]+)"/g),
    ].map((m) => m[1]);
    expect(pictures).toHaveLength(2);
    for (const src of pictures) {
      expect(src).toMatch(/^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+=*$/);
    }
    expect(new Set(pictures).size).toBe(2);
    expect(page.match(/No picture on Meetup yet/g)).toHaveLength(1);
    expect(page).not.toContain('meetupstatic.com');
  });

  it('the host bar on Home opens the five tab stories', async () => {
    const page = await renderPage('home', { case: 'busy' }, site);
    const nav = /<nav class="site"[\s\S]*?<\/nav>/.exec(page)?.[0] ?? '';
    expect(
      [...nav.matchAll(/data-preview-story="([^"]+)"/g)].map((m) => m[1]),
    ).toEqual([
      'host-home--busy',
      'host-calendar--tiles',
      'host-co-host-events--as-a-host',
      'host-my-hosting--this-year',
      'host-leaderboard--this-month',
    ]);
  });

  it('what a page script asks the site for is a preview file, with its links rewritten too', async () => {
    expect(Object.keys(FETCHES)).toEqual([
      '/host/leaderboard/hosts',
      '/host/leaderboard/hosts?from=20',
      '/host/leaderboard/hosts?from=40',
      '/host/leaderboard/hosts?from=60',
    ]);
    const rows = await renderPage('allhosts', {}, site);
    expect(rows.trim().startsWith('<table class="stack leaderboard"')).toBe(
      true,
    );
    expect(rows).not.toContain('data-preview-banner');
    expect(strayLinks(rows, (file) => file.startsWith('../'))).toEqual([]);
    const page = await renderPage(
      'leaderboard',
      { view: 'all', hosts: 'short' },
      site,
    );
    expect(page).toContain(
      '"/host/leaderboard/hosts":"../allhosts/default.html"',
    );
    expect(page).toContain(
      '"/host/leaderboard/hosts?from=60":"../allhosts/from-60.html"',
    );
  });

  it('every story id in the link table is well formed (the build checks each one exists)', () => {
    for (const table of Object.values(STORY_LINKS)) {
      for (const [path, id] of Object.entries(table)) {
        expect(path, path).toMatch(/^\/(host|dashboard)(\/|\?|$)/);
        expect(id, path).toMatch(
          path.startsWith('/host')
            ? /^host-[a-z0-9-]+--[a-z0-9-]+$/
            : /^staff-[a-z0-9-]+--[a-z0-9-]+$/,
        );
      }
    }
    expect(noteLink('n.html', 'out', 'a b')).toBe('n.html#kind=out&path=a%20b');
  });
});
