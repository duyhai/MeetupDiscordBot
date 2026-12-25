/**
 * The staff dashboard's previews: every page has a story or a written
 * reason, the menu moves between them, and nothing on them is real or
 * reaches anything.
 */
import type express from 'express';
import { beforeAll, describe, expect, it } from 'vitest';

import { findLeaks, strayLinks } from '../../storybook/checks.js';
import {
  BOTH_PLACES,
  DISCORD_STAND_INS,
  SUSPENSIONS,
  UPCOMING,
} from '../../storybook/fixtures/staff.js';
import { STORY_LINKS, pageFile } from '../../storybook/links.js';
import { Site, renderPage } from '../../storybook/render.js';
import {
  NO_STORY,
  STAFF_PAGES,
  StaffPage,
  staffRouter,
  withStandIns,
} from '../../storybook/staffRoutes.js';
import { protectedRouteList } from '../../src/web/dashboardRouter.js';
import { HOST_ERROR_MESSAGES } from '../../src/web/host/hostLayout.js';
import { PAGE_PREVIEWS_URL } from '../../src/web/html.js';

import { StoryFile, storyList } from './storyList.js';

const site: Site = {
  storyHref: (id) => `../stories/${id}.html`,
  pageHref: (name, query) =>
    `../${pageFile(name, query).replace(/^page\//, '')}`,
  assetHref: (address) => `../assets/${address.split('?')[0].split('/').pop()}`,
  root: '../',
};

const PAGES = STAFF_PAGES as Record<string, StaffPage>;
let stories: StoryFile[] = [];
beforeAll(async () => {
  stories = Object.values(await storyList()).filter((s) =>
    s.title.startsWith('Staff/'),
  );
});

/** Each address the dashboard answers a GET at, behind the sign-in and before it. */
function addresses(router: express.Router): string[] {
  const open = (
    router as unknown as {
      stack: {
        route?: { path: string; methods: Record<string, boolean> };
      }[];
    }
  ).stack
    .filter((l) => l.route?.methods.get)
    .map((l) => l.route.path);
  const gated = protectedRouteList(router)
    .filter((r) => r.method === 'get')
    .map((r) => r.path);
  return [...new Set([...open, ...gated])];
}

/** The addresses with neither a story nor a reason. */
function uncovered(router: express.Router): string[] {
  const shown = new Set(stories.map((s) => PAGES[s.args.show]?.route));
  return addresses(router).filter(
    (path) => !shown.has(path) && !Object.hasOwn(NO_STORY, path),
  );
}

describe('staff previews: every page is there', () => {
  it('each page of the staff dashboard has a story, or a reason it has none', () => {
    expect(
      addresses(staffRouter('leadership', 'usual')).length,
    ).toBeGreaterThan(30);
    expect(uncovered(staffRouter('leadership', 'usual'))).toEqual([]);
  });

  it('a page added tomorrow without either is named', () => {
    const router = staffRouter('leadership', 'usual');
    const gate = (
      router as unknown as {
        stack: { name: string; handle: express.Router }[];
      }
    ).stack;
    const inner =
      gate[gate.findIndex((l) => l.name === 'dashboardSessionGate') + 1].handle;
    inner.get('/brand-new', (_req, res) => {
      res.end();
    });
    router.get('/brand-new-and-open', (_req, res) => {
      res.end();
    });
    expect(uncovered(router).sort()).toEqual([
      '/brand-new',
      '/brand-new-and-open',
    ]);
  });

  it('no reason is left over: each names an address there is, with no story', () => {
    const all = addresses(staffRouter('leadership', 'usual'));
    const shown = new Set(stories.map((s) => PAGES[s.args.show]?.route));
    for (const [path, reason] of Object.entries(NO_STORY)) {
      expect(all, path).toContain(path);
      expect(shown.has(path), path).toBe(false);
      expect(reason.length, path).toBeGreaterThan(20);
    }
  });

  it('each page this can render is used by a story, and each story names one', () => {
    expect([...new Set(stories.map((s) => s.args.show))].sort()).toEqual(
      Object.keys(PAGES).sort(),
    );
  });
});

describe('staff previews: each story, rendered as the build renders it', () => {
  it('stays inside the previews, holds nothing that looks real, and says it is made up', async () => {
    expect(stories.length).toBeGreaterThan(80);
    const pages = await Promise.all(
      stories.map(async ({ id, args }) => ({
        id,
        page: await renderPage('staff', args, site),
      })),
    );
    for (const { id, page } of pages) {
      expect(
        strayLinks(page, (file) => file.startsWith('../')),
        id,
      ).toEqual([]);
      expect(findLeaks(page, { own: true, allowed: new Set() }), id).toEqual(
        [],
      );
      expect(page, id).toContain('data-preview-banner');
      // Every form is the note page's, and no session is in the page.
      for (const tag of page.match(/<form\b[^>]*>/g) ?? []) {
        expect(tag, id).toMatch(
          /method="(dialog"|get" data-preview-form="[^"]+" action="\.\.\/note\/default\.html#kind=form)/,
        );
      }
      for (const [, value] of page.matchAll(
        /name="_csrf"\s+value="([^"]*)"/g,
      )) {
        expect(value, id).toBe('x');
      }
      // The pictures the dashboard serves itself are drawn ones here.
      for (const [, src] of page.matchAll(/<img\b[^>]*\ssrc="([^"]*)"/g)) {
        expect(src, id).toMatch(/^data:image\/svg\+xml[;,]/);
      }
    }
  }, 120_000);

  it('is the same each time it is built', async () => {
    // A random value (a one-time key) would fail the leak checks now and then.
    const build = () =>
      Promise.all(
        stories.map(async ({ id, args }) => ({
          id,
          page: await renderPage('staff', args, site),
        })),
      );
    const [first, second] = [await build(), await build()];
    expect(
      first.filter(({ page }, i) => page !== second[i].page).map((s) => s.id),
    ).toEqual([]);
  }, 120_000);

  it('a real-sized Meetup number in a link is found, also when only the link has it', async () => {
    const long = '312345678';
    const [row] = SUSPENSIONS.past;
    const coming = UPCOMING.get('2002');
    const event = coming?.state === 'ok' ? coming.events[0] : undefined;
    if (!event) {
      throw new Error('the fixtures have no coming event for 2002');
    }
    const before = { memberId: row.memberId, eventUrl: event.eventUrl };
    const leaks = async (show: string, inLink: string) => {
      const page = await renderPage(
        'staff',
        { show, who: 'leadership', data: 'usual' },
        site,
      );
      expect(page).toContain(inLink);
      // The links alone: the number may be in the text of the page as well.
      const links = (page.match(/href="[^"]*"/g) ?? []).join('\n');
      return findLeaks(links, { own: true, allowed: new Set() });
    };
    try {
      row.memberId = long;
      expect(await leaks('suspensionspast', `members%2F${long}`)).toEqual([
        long,
      ]);
      event.eventUrl = event.eventUrl.replace('601', long);
      expect(await leaks('workspacemonth', `events%2F${long}`)).toEqual([long]);
    } finally {
      row.memberId = before.memberId;
      event.eventUrl = before.eventUrl;
    }
  });

  it('with the usual data nothing on a page is said to be missing', async () => {
    // A made-up store without an answer the page asks for does not fail: the
    // page says it could not read that part. These are the words it uses.
    const missing = (page: string) =>
      // eslint-disable-next-line @stylistic/max-len -- one list of words
      /unavailable|can(?:'|\u2019|&#0?39;|&rsquo;)t be (?:read|shown right now)|cannot be (?:read|loaded)|could not be (?:read|loaded|checked)/i.exec(
        page
          .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '')
          .replace(/<[^>]*>/g, ' ')
          .replace(/\s+/g, ' '),
      )?.[0];
    const said = await Promise.all(
      stories.map(async ({ id, args }) => ({
        id,
        data: args.data ?? 'usual',
        words: missing(await renderPage('staff', args, site)),
      })),
    );
    expect(said.filter((s) => s.data !== 'down' && s.words)).toEqual([]);
    // And they are the right words: each page that cannot read says one.
    const down = said.filter((s) => s.id.endsWith('--not-answering'));
    expect(down.length).toBeGreaterThan(15);
    expect(down.filter((s) => !s.words)).toEqual([]);
  }, 120_000);

  it('a page behind a switch says so in plain words, and no other page does', async () => {
    const line = async (show: string) =>
      /<p data-preview-off>([^<]*)<\/p>/.exec(
        await renderPage(
          'staff',
          { show, who: 'leadership', data: 'usual' },
          site,
        ),
      )?.[1];
    expect(await line('newmembers')).toContain(
      'only while “Ban watch” is switched on',
    );
    // Whether a switch is on today is nobody's business here.
    const lines = await Promise.all(
      ['newmembers', 'newhosts', 'cohosting', 'photochecks'].map(line),
    );
    expect(lines.join('\n')).not.toMatch(/not on|yet|\boff\b/i);
    expect(await line('newhosts')).toContain('Become a host');
    expect(await line('cohosting')).toContain('Become a host');
    expect(await line('photochecks')).toContain('Host check-in');
    expect(await line('home')).toBe(undefined);
    expect(await line('bans')).toBe(undefined);
  });
});

describe('staff previews: the menu and links move between them', () => {
  const menu = async (who: 'leadership' | 'moderator') => {
    const page = await renderPage(
      'staff',
      { show: 'home', who, data: 'usual' },
      site,
    );
    const nav = (page.match(/<nav\b[\s\S]*?<\/nav>/g) ?? []).join('');
    expect(nav).toContain('data-preview-story');
    return {
      stories: [...nav.matchAll(/data-preview-story="([^"]+)"/g)].map(
        (m) => m[1],
      ),
      notes: [...nav.matchAll(/data-preview-note="[^"]*" href="([^"]*)"/g)].map(
        (m) => decodeURIComponent(m[1]),
      ),
    };
  };

  it.each(['leadership', 'moderator'] as const)(
    'every menu entry of %s opens a story; only the link out to the previews does not',
    async (who) => {
      const { stories: opened, notes } = await menu(who);
      expect(opened.length).toBeGreaterThan(15);
      for (const note of notes) {
        expect(note).toContain(`kind=out&amp;path=${PAGE_PREVIEWS_URL}`);
      }
    },
  );

  it('a moderator stays on the moderator stories where there is one', async () => {
    const { stories: opened } = await menu('moderator');
    expect(opened).toContain('staff-banned--moderator');
    expect(opened).toContain('staff-home--moderator');
    expect(opened).not.toContain('staff-banned--leadership');
    const wrong = Object.entries(STORY_LINKS.moderator).filter(
      ([, id]) =>
        id.endsWith('--leadership') &&
        stories.some((s) => s.id === id.replace(/leadership$/, 'moderator')),
    );
    expect(wrong).toEqual([]);
  });
});

describe('staff previews: the counts in the menu', () => {
  const page = (show: string, who = 'leadership', data = 'usual') =>
    renderPage('staff', { show, who, data }, site);
  /** Each count drawn in the side menu, by the page it stands beside. */
  const counts = (text: string) =>
    Object.fromEntries(
      [
        ...(/<nav class="side"[\s\S]*?<\/nav>/.exec(text)?.[0] ?? '').matchAll(
          /<span>([^<]*)<\/span><span class="sr-only">, ([^<]*)<\/span>/g,
        ),
      ].map(([, name, say]) => [name, say]),
    );
  const USUAL = {
    'No-show workspace': '4 to review, this month and last',
    Suspensions: '1 ending this week',
    'Identity changes': '1 since yesterday',
    Requests: '2 waiting',
    Promotion: '1 ready',
  };

  it('are made up, and the same on Home as on every other page', async () => {
    const all = await Promise.all(
      ['home', 'suspensions', 'features'].map((show) => page(show)),
    );
    expect(all.map(counts)).toEqual([USUAL, USUAL, USUAL]);
    expect(counts(await page('home', 'moderator'))).toEqual(USUAL);
  });

  it('are left out when nothing waits, and a "?" when they cannot be read', async () => {
    expect(counts(await page('home', 'leadership', 'empty'))).toEqual({});
    const down = counts(await page('suspensions', 'leadership', 'down'));
    expect(Object.keys(down)).toHaveLength(4);
    expect([...new Set(Object.values(down))]).toEqual(['count unavailable']);
  });

  it('agree with what Home says needs you', async () => {
    const leader = await page('home');
    expect(leader).toContain('2 event requests waiting');
    expect(leader).toContain('1 host ready for promotion');
    expect(leader).toContain('4 no-shows left from November');
    const moderator = await page('home', 'moderator');
    expect(moderator).toContain('1 suspension ends this week');
    expect(moderator).toContain('1 name or photo change since yesterday');
  });
});

describe('staff previews: no-shows from both places, and bans', () => {
  it('a month counted from both places shows its cases, and nobody who is not one', async () => {
    const page = await renderPage(
      'staff',
      { show: 'historymonth', who: 'leadership', data: 'usual' },
      site,
    );
    // Marked on our site only, and left the list late: cases like any other.
    expect(page).toContain('Sample Dev');
    expect(page).toContain('Sample Fay');
    // Undecided or forgiven: no case.
    const others = [...BOTH_PLACES.differences, ...BOTH_PLACES.forgiven].map(
      (o) => o.member.name,
    );
    expect(others).toHaveLength(2);
    for (const name of others) {
      expect(page).not.toContain(name);
    }
  });

  it('a link to one ban has it open, with the forms for leadership only', async () => {
    const ban = (who: string) =>
      renderPage('staff', { show: 'banlink', who, data: 'usual' }, site);
    const [leader, moderator] = await Promise.all([
      ban('leadership'),
      ban('moderator'),
    ]);
    const opened = (page: string) =>
      /<details[^>]* data-modal open>[\s\S]*?<\/dialog>/.exec(page)?.[0];
    for (const page of [leader, moderator]) {
      expect(page).not.toContain('was not found');
      expect(opened(page)).toContain('Ban #3');
    }
    expect(opened(leader)).toContain('data-preview-form');
    expect(opened(moderator)).not.toContain('data-preview-form');
  });

  it('a request that was not published because of its host says so, and leadership sees why', async () => {
    const failed = (who: string) =>
      renderPage('staff', { show: 'requestsfailed', who, data: 'usual' }, site);
    const [leader, moderator] = await Promise.all([
      failed('leadership'),
      failed('moderator'),
    ]);
    for (const page of [leader, moderator]) {
      expect(page).toContain('Sample Park picnic');
      expect(page).toContain('The member may not host');
    }
    const badge = /<span class="badge attn">Banned<\/span>/g;
    expect(leader.match(badge)).toHaveLength(1);
    expect(moderator.match(badge)).toBe(null);
  });

  it('the page for an account that is not let in gives no reason', async () => {
    const page = await renderPage(
      'signin',
      { next: '', notice: '', refused: '1' },
      site,
    );
    expect(page).toContain('Unable to continue');
    expect(page).toContain(HOST_ERROR_MESSAGES[403]);
    const body = page.slice(page.indexOf('<main'), page.indexOf('</main>'));
    expect(body).not.toMatch(/\bban|blacklist|suspen/i);
  });
});

describe('staff previews: ids', () => {
  it('only the made-up ids listed in the fixtures get a stand-in', () => {
    const [[id, shown]] = [...DISCORD_STAND_INS];
    const other = '9'.repeat(18);
    expect(shown.length).toBeLessThan(8);
    const text = withStandIns(`${id} ${other}`);
    expect(text).toBe(`${shown} ${other}`);
    // So a real one typed into a fixture reaches the checks, and fails them.
    expect(findLeaks(text)).toEqual([other]);
  });

  it('a longer number that starts like one of them is not cut into', () => {
    const [[id]] = [...DISCORD_STAND_INS];
    expect(withStandIns(`${id}7`)).toBe(`${id}7`);
    expect(findLeaks(withStandIns(`${id}7`))).toHaveLength(1);
  });
});
