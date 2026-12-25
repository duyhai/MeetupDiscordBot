import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from 'tslog';

import type { PersonFacts } from '../../../src/lib/photoBackfill/types.js';
import { SEEN_PHOTO_TTL_MS } from '../../../src/lib/photoBackfill/seenPhotos.js';
import type { PageUser } from '../../../src/web/pages.js';
import { layout } from '../../../src/web/pages.js';
import { html } from '../../../src/web/html.js';
import { registerDashboardPages } from '../../../src/web/routes/dashboardPages.js';
import { PHOTO_VIEWS_PER_MINUTE } from '../../../src/web/routes/photoChecks.js';
import {
  ORIGIN,
  USER,
  closeServers,
  makeApp,
  signIn,
} from '../dashboardHarness.js';
import { PAGE_NOW, fakePageDeps } from './pageFakes.js';
import { photoCheckWorld, pngOf, samplePerson } from './photoCheckFakes.js';

/** How long a save step may take; the real limit unless a test sets it. */
const limit = vi.hoisted((): { ms?: number } => ({}));
vi.mock('../../../src/util/deadline.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/util/deadline.js')>();
  const withDeadline: typeof actual.withDeadline = (ms, fn) =>
    actual.withDeadline(limit.ms ?? ms, fn);
  return { ...actual, withDeadline };
});

const BASE = '/dashboard/photo-checks';
const PEOPLE = `${BASE}/people`;

/** Every log line of the app, as text. */
let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ['warn', 'info', 'error', 'debug'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation(((
      ...args: unknown[]
    ) => {
      logged.push(JSON.stringify(args));
      return undefined;
    }) as never);
  }
});
afterEach(async () => {
  limit.ms = undefined;
  vi.restoreAllMocks();
  await closeServers();
});

const many = (count: number) =>
  Array.from({ length: count }, (_, i) => samplePerson(i + 1));

async function setup(
  options: {
    people?: PersonFacts[];
    leader?: boolean | Error;
    linked?: boolean;
  } = {},
) {
  let at = PAGE_NOW.getTime();
  const world = photoCheckWorld(options.people ?? many(3));
  const isLeadership = vi.fn(async () => {
    const answer = options.leader ?? true;
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
  const viewerMeetupId = vi.fn(async () => {
    return options.linked === false ? undefined : '5001';
  });
  const pages = fakePageDeps({
    now: () => new Date(at),
    isLeadership,
    viewerMeetupId,
    photoChecks: world.checks,
    staffNames: async () => ({}),
  });
  const { req } = await makeApp({
    now: () => at,
    protectedRoutes: (router) => registerDashboardPages(router, pages),
  });
  const cookie = await signIn(req);
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  /** Opens a page and fetches its photos, as a browser does. */
  const open = async (
    path = PEOPLE,
    but: (memberId: string) => boolean = () => false,
  ) => {
    const res = await get(path);
    const page = read(res.text);
    for (const row of page.rows) {
      if (row.src && !but(row.memberId)) {
        // eslint-disable-next-line no-await-in-loop
        await get(row.src);
      }
    }
    return { res, ...page };
  };
  const post = (path: string, body: Record<string, string | string[]>) => {
    const form = new URLSearchParams();
    Object.entries(body).forEach(([key, value]) =>
      [value].flat().forEach((one) => form.append(key, one)),
    );
    return req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send(form.toString());
  };
  /** Sends the page's own form, with these people unticked. */
  const save = (page: Page, without: string[] = []) =>
    post(PEOPLE, {
      _csrf: page.csrf,
      skip: page.skip,
      covers: page.covers,
      ...(page.blank ? { blank: page.blank } : {}),
      shown: page.rows.map((row) => row.value),
      known: page.rows
        .filter((row) => row.ticked && !without.includes(row.memberId))
        .map((row) => row.value),
    });
  return {
    ...world,
    req,
    cookie,
    get,
    open,
    post,
    save,
    isLeadership,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

type Page = ReturnType<typeof read>;

/** What a page's own markup says, row by row. */
function read(text: string) {
  const field = (name: string) =>
    new RegExp(`name="${name}" value="([^"]*)"`).exec(text)?.[1] ?? '';
  return {
    text: text.replace(/\s+/g, ' '),
    csrf: field('_csrf'),
    skip: field('skip'),
    covers: field('covers'),
    blank: field('blank'),
    rows: [...text.matchAll(/<li data-kp-key="[^]*?<\/li>/g)].map(([row]) => {
      const value = /name="shown" value="([^"]*)"/.exec(row)?.[1] ?? '';
      return {
        row,
        value,
        memberId: value.split('.')[0],
        src: /<img[^>]*?src="([^"]*)"/.exec(row)?.[1],
        ticked: /name="known"[^>]*\schecked/.test(row),
        canTick: row.includes('name="known"'),
      };
    }),
  };
}
const ids = (page: Page) => page.rows.map((row) => row.memberId);
const tickedIds = (page: Page) =>
  page.rows.filter((row) => row.ticked).map((row) => row.memberId);

describe('who reaches Photo checks', () => {
  /** Every route, with a photo address and a save that exist. */
  async function everyRoute(app: Awaited<ReturnType<typeof setup>>) {
    const page = await app.open();
    await app.save(page);
    app.isLeadership.mockClear();
    const csrf = page.csrf;
    return [
      () => app.get(BASE),
      () => app.get(PEOPLE),
      () => app.get(page.rows[0].src ?? ''),
      () => app.get(`${BASE}/saves/1`),
      () => app.post(PEOPLE, { _csrf: csrf, known: page.rows[0].value }),
      () => app.post(`${BASE}/saves/1/undo`, { _csrf: csrf }),
    ];
  }
  const touched = (app: Awaited<ReturnType<typeof setup>>) =>
    [
      app.store.activePeople,
      app.store.peopleById,
      app.store.photoPrints,
      app.store.save,
      app.store.savedBatches,
      app.store.savedBatch,
      app.store.undoSave,
      app.store.undoPerson,
      app.checks.membersInGroup,
      app.checks.photo,
    ].reduce((sum, fn) => sum + fn.mock.calls.length, 0);

  it('asks Discord on every request, photos and undo included', async () => {
    const app = await setup();
    for (const route of await everyRoute(app)) {
      app.isLeadership.mockClear();
      // eslint-disable-next-line no-await-in-loop
      await route();
      expect(app.isLeadership).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ['a Moderator', false, 403],
    ['anyone while Discord cannot say', new Error('down'), 503],
  ])('%s gets nothing, and nothing is read', async (_who, answer, status) => {
    const app = await setup();
    const routes = await everyRoute(app);
    app.isLeadership.mockImplementation(async () => {
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    });
    const before = touched(app);
    for (const [i, route] of routes.entries()) {
      // eslint-disable-next-line no-await-in-loop
      const res = await route();
      // The photo address gives one answer to every refusal.
      expect(res.status).toBe(i === 2 ? 404 : status);
      expect(res.text).not.toContain('Sample Person');
    }
    expect(touched(app)).toBe(before);
  });

  it('a photo address made for a leader gives no picture once Discord does not say they are one', async () => {
    const app = await setup();
    // Not saved: a save ends the page's photo addresses for everyone.
    const [row] = (await app.open()).rows;
    const photo = () => app.get(row.src ?? '');
    const shown = await photo();
    expect(shown.status).toBe(200);
    expect(shown.headers['content-type']).toMatch(/^image\//);
    app.checks.photo.mockClear();
    app.isLeadership.mockResolvedValue(false);
    expect((await photo()).status).toBe(404);
    app.isLeadership.mockRejectedValue(new Error('down'));
    expect((await photo()).status).toBe(404);
    expect(app.checks.photo).not.toHaveBeenCalled();
    // It was the answer about the leader, not the address.
    app.isLeadership.mockResolvedValue(true);
    expect((await photo()).status).toBe(200);
  });

  it('with its switch Off every route is an unknown address, for leadership too', async () => {
    const app = await setup();
    const routes = await everyRoute(app);
    app.checks.on.mockResolvedValue(false);
    const before = touched(app);
    for (const route of routes) {
      // eslint-disable-next-line no-await-in-loop
      expect((await route()).status).toBe(404);
    }
    expect(touched(app)).toBe(before);
    expect(app.isLeadership).not.toHaveBeenCalled();
  });

  it('is in the menu under Member moderation, for leadership while its switch is on', () => {
    const menu = (user: Partial<PageUser>) =>
      layout({
        title: 'T',
        nonce: 'n',
        user: { username: 'Sample', csrfToken: 't', ...user },
        body: html`<p>x</p>`,
      });
    const ITEM = '<a href="/dashboard/photo-checks">Photo checks</a>';
    // One menu of the page: it may be drawn more than once.
    const on =
      /<nav class="site" aria-label="Dashboard pages"[^]*?<\/nav>/.exec(
        menu({ staffRoles: ['leadership'], photoChecksNav: true }),
      )?.[0] ?? '';
    expect(on).toContain(ITEM);
    expect(on.indexOf('Member moderation')).toBeLessThan(on.indexOf(ITEM));
    expect(on.indexOf(ITEM)).toBeLessThan(on.indexOf('Hosts &amp; events'));
    expect(menu({ staffRoles: ['leadership'] })).not.toContain(ITEM);
    expect(
      menu({ staffRoles: ['moderator'], photoChecksNav: true }),
    ).not.toContain(ITEM);
  });

  it('photos asked for together share one question to Discord', async () => {
    const app = await setup({ people: many(50) });
    const page = read((await app.get(PEOPLE)).text);
    let answer: (leader: boolean) => void = () => undefined;
    app.isLeadership.mockClear();
    app.isLeadership.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );
    const photos = Promise.all(
      page.rows
        .slice(0, 20)
        .map((row) => app.get(row.src ?? '').then((r) => r)),
    );
    await vi.waitFor(() => expect(app.checks.on.mock.calls.length).toBe(21));
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    answer(true);
    expect((await photos).map((r) => r.status)).toEqual(Array(20).fill(200));
    expect(app.isLeadership).toHaveBeenCalledTimes(1);
  });
});

describe('the start page', () => {
  it('says about how many, from our own records, and asks Meetup nothing', async () => {
    const app = await setup({
      people: [...many(7), samplePerson(8, { hasPhoto: false })],
    });
    const { text } = read((await app.get(BASE)).text);
    expect(text).toContain('About 7 people are on the list.');
    expect(text).toContain('About 1 more came but has no Meetup photo');
    expect(text).toContain('Start marking');
    expect(app.checks.membersInGroup).not.toHaveBeenCalled();
  });

  it('tells a leader without a linked Meetup account at once, here and on the list', async () => {
    const app = await setup({ linked: false });
    for (const path of [BASE, PEOPLE]) {
      // eslint-disable-next-line no-await-in-loop
      const { text } = read((await app.get(path)).text);
      expect(text).toContain('Link your Meetup account first');
      expect(text).not.toContain('Start marking');
      expect(text).not.toContain('Sample Person');
    }
    expect(app.checks.membersInGroup).not.toHaveBeenCalled();
  });

  it('503 and nothing half drawn when the store cannot be read', async () => {
    const app = await setup();
    app.store.activePeople.mockRejectedValue(new Error('Sample Person 1'));
    const res = await app.get(BASE);
    expect(res.status).toBe(503);
    expect(logged.join()).not.toContain('Sample Person');
  });
});

describe('the marking page', () => {
  it('shows 50 people, most events first, all ticked, and asks Meetup only about them', async () => {
    const app = await setup({ people: many(120) });
    const page = await app.open();
    expect(ids(page)).toEqual(many(50).map((p) => p.memberId));
    expect(tickedIds(page)).toEqual(ids(page));
    expect(app.checks.membersInGroup.mock.calls).toEqual([[ids(page)]]);
    expect(page.text).toContain('People 1 to 50 of about 120');
    const second = await app.open(`${PEOPLE}?skip=50`);
    expect(ids(second)).toEqual(
      many(120)
        .slice(50, 100)
        .map((p) => p.memberId),
    );
  });

  it('each with a photo, a profile link, the number of events and the last one', async () => {
    const app = await setup({
      people: [
        samplePerson(1, { name: '<b>Sample</b> Ana', events: 14 }),
        samplePerson(2, { name: null, events: 1 }),
      ],
    });
    const [ana, nameless] = (await app.open()).rows;
    expect(ana.row).toContain('href="https://www.meetup.com/members/1001/"');
    expect(ana.row).toContain('&lt;b&gt;Sample&lt;/b&gt; Ana');
    expect(ana.row).toContain('14 events, last Sep 12, 2026');
    expect(ana.src).toMatch(
      /^\/dashboard\/photo-checks\/photo\/[A-Za-z0-9_-]{22}$/,
    );
    // Never waiting for a scroll: with scripts off that would refuse them.
    expect(ana.row).not.toContain('loading=');
    expect(nameless.row).toContain('No name on file');
    expect(nameless.row).toContain('1 event, last');
  });

  it('the only member ids in addresses are the Meetup profile links', async () => {
    const app = await setup({ people: many(3) });
    const page = await app.open();
    const addresses = [
      ...page.text.matchAll(/(?:href|src|action)="([^"]*)"/g),
    ].map((m) => m[1]);
    expect(
      addresses.filter(
        (a) => /100[1-3]/.test(a) && !a.startsWith('https://www.meetup.com/'),
      ),
    ).toEqual([]);
  });

  it('someone whose photo cannot be shown has no box at all; "Untick all" works with scripts off', async () => {
    const app = await setup();
    app.photos.delete('1002');
    const page = await app.open();
    expect(page.rows.map((row) => row.canTick)).toEqual([true, false, true]);
    expect(page.rows[1].row).toContain("so they can't be marked");
    const none = await app.open(`${PEOPLE}?ticks=none`);
    expect(tickedIds(none)).toEqual([]);
    expect(page.text).toContain('Everyone here starts ticked.');
    expect(none.text).not.toContain('starts ticked');
    expect(page.text).toContain(
      'href="/dashboard/photo-checks/people?ticks=none"',
    );
  });

  it('leaves out who left the group and says so', async () => {
    const app = await setup();
    app.gone.add('1002');
    const page = await app.open();
    expect(ids(page)).toEqual(['1001', '1003']);
    expect(page.text).toContain(
      '1 person is not shown, because Meetup does not list them in the group any more.',
    );
    expect(page.text).not.toContain('Sample Person 2');
  });

  it('shows nobody when Meetup cannot be read', async () => {
    const app = await setup();
    app.checks.membersInGroup.mockRejectedValue(new Error('Sample Person 1'));
    const res = await app.get(PEOPLE);
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('Sample Person');
    expect(logged.join()).not.toContain('Sample Person');
  });

  it('past the end it says so and leads back to the top', async () => {
    const app = await setup();
    const { text } = await app.open(`${PEOPLE}?skip=900`);
    expect(text).toContain('You are at the end of the list.');
    expect(text).toContain('Start again from the top');
  });
});

describe('a photo', () => {
  it('is the stored bytes, for this leader, never kept by a browser', async () => {
    const app = await setup();
    const page = read((await app.get(PEOPLE)).text);
    const res = await app.get(page.rows[0].src ?? '');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(app.checks.photo.mock.calls).toEqual([['1001']]);
  });

  it('is nothing under a made-up address, and not the new one when it changed', async () => {
    const app = await setup();
    const page = read((await app.get(PEOPLE)).text);
    expect((await app.get(`${BASE}/photo/${'x'.repeat(22)}`)).status).toBe(404);
    expect((await app.get(`${BASE}/photo/1001`)).status).toBe(404);
    expect(app.checks.photo).not.toHaveBeenCalled();
    app.photos.set('1001', pngOf('another'));
    expect((await app.get(page.rows[0].src ?? '')).status).toBe(404);
    app.photos.set('1002', Buffer.from('<svg onload=alert(1)>'));
    expect((await app.get(page.rows[1].src ?? '')).status).toBe(404);
  });

  it('is an unknown address while its switch is Off, however often it is asked for', async () => {
    const app = await setup();
    app.checks.on.mockResolvedValue(false);
    const answers = new Set<number>();
    for (let i = 0; i < PHOTO_VIEWS_PER_MINUTE + 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      answers.add((await app.get(`${BASE}/photo/${'x'.repeat(22)}`)).status);
    }
    expect([...answers]).toEqual([404]);
  });

  it('is limited per leader', async () => {
    const app = await setup();
    const page = read((await app.get(PEOPLE)).text);
    const src = page.rows[0].src ?? '';
    for (let i = 0; i < PHOTO_VIEWS_PER_MINUTE; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await app.get(src);
    }
    expect((await app.get(src)).status).toBe(429);
    expect(app.checks.photo).toHaveBeenCalledTimes(PHOTO_VIEWS_PER_MINUTE);
  });
});

describe('a save', () => {
  it('marks the ticked people of this page, and nobody else', async () => {
    const app = await setup({ people: many(120) });
    const page = await app.open();
    const res = await app.save(page, ['1003', '1004', '1005']);
    expect(res.status).toBe(303);
    // 47 of the 50 leave the list, so the next person is number 4.
    expect(res.headers.location).toBe(`${BASE}/saves/1?did=saved&next=3`);
    const marked = app.batches[0].people.map((p) => p.memberId);
    expect(marked).toHaveLength(47);
    expect(marked).not.toContain('1003');
    expect(marked.every((id) => ids(page).includes(id))).toBe(true);
    // The list, then the people being saved: never anyone else.
    expect(
      app.checks.membersInGroup.mock.calls.map((c) => c[0].length),
    ).toEqual([50, 47]);
    const next = await app.open(`${PEOPLE}?skip=3`);
    expect(ids(next)[0]).toBe('1051');
    expect(ids(next)).toHaveLength(50);
  });

  it('people on a page nobody opened cannot be saved, by any form', async () => {
    const app = await setup({ people: many(120) });
    const page = await app.open();
    const token = page.rows[0].value.split('.')[1];
    for (const known of [
      `1051.${'x'.repeat(22)}`, // a made-up photo token
      `1051.${token}`, // someone else's photo
      '1051.', // no photo at all
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(PEOPLE, {
        _csrf: page.csrf,
        skip: '0',
        covers: '50',
        shown: known,
        known: [page.rows[0].value, known],
      });
      expect(res.status).toBe(409);
    }
    const everyone = await app.post(PEOPLE, {
      _csrf: page.csrf,
      known: many(51).map((p) => `${p.memberId}.${token}`),
    });
    expect(everyone.status).toBe(400);
    expect(app.batches).toEqual([]);
    expect([...app.facts.values()].some((p) => p.photoChecked)).toBe(false);
  });

  it('someone whose photo did not load is not saved: named, unticked, the other ticks kept', async () => {
    const app = await setup();
    // As with scripts off: the box is still ticked when the form is sent.
    const page = await app.open(PEOPLE, (id) => id === '1002');
    const res = await app.save(page, ['1003']);
    expect(res.status).toBe(409);
    const again = read(res.text);
    expect(again.text).toContain('Nothing was saved yet.');
    expect(again.text).toMatch(
      /Sample Person 2<\/bdi><\/a ?>: their photo did not load for you/,
    );
    expect(tickedIds(again)).toEqual(['1001']);
    expect(ids(again)).toEqual(['1001', '1002', '1003']);
    expect(again.text).toContain('Your other tick is still here.');
    expect(app.batches).toEqual([]);
  });

  it('a HEAD request for a photo shows nobody anything', async () => {
    const app = await setup({ people: many(1) });
    const page = read((await app.get(PEOPLE)).text);
    await app.req.head(page.rows[0].src ?? '').set('Cookie', app.cookie);
    expect((await app.save(page)).status).toBe(409);
    expect(app.batches).toEqual([]);
  });

  it('someone whose photo changed since is not saved, and is shown again with the new one', async () => {
    const app = await setup();
    const page = await app.open();
    app.photos.set('1002', pngOf('someone new'));
    // Even when another tab was sent the new photo meanwhile.
    await app.open();
    const res = await app.save(page);
    expect(res.status).toBe(409);
    const again = read(res.text);
    expect(again.text).toContain(
      'they have a new Meetup photo since you opened',
    );
    expect(tickedIds(again)).toEqual(['1001', '1003']);
    expect(app.batches).toEqual([]);
    // Looked at again and ticked, they can be saved.
    for (const row of again.rows) {
      // eslint-disable-next-line no-await-in-loop
      await app.get(row.src ?? '');
    }
    again.rows[1].ticked = true;
    expect((await app.save(again)).status).toBe(303);
    expect(app.batches[0].people).toHaveLength(3);
  });

  it('someone who dropped off the list is named with the reason, and nobody new slips in', async () => {
    const app = await setup({ people: many(60) });
    const page = await app.open();
    app.facts.get('1002').notSureAt = new Date('2026-10-04T02:00:00Z');
    app.gone.add('1003');
    const res = await app.save(page, ['1005']);
    expect(res.status).toBe(409);
    const again = read(res.text);
    expect(again.text).toContain(
      'a host was not sure about their photo on Oct 3, 2026. Talk to that host first.',
    );
    expect(again.text).toMatch(
      /Sample Person 3<\/bdi><\/a ?>: Meetup does not list them in the group any more/,
    );
    expect(ids(again)).toHaveLength(48);
    expect(ids(again)).not.toContain('1051');
    expect(tickedIds(again)).toHaveLength(47);
    expect(tickedIds(again)).not.toContain('1005');
    expect(again.text).toContain('Your other 47 ticks are still here.');
  });

  it('starts the next page right after this one, whoever dropped off meanwhile', async () => {
    const app = await setup({ people: many(120) });
    const page = await app.open();
    app.facts.get('1002').notSureAt = PAGE_NOW;
    app.facts.get('1003').banned = true;
    // Still on our own list, which does not know who left.
    app.gone.add('1004');
    const again = read((await app.save(page)).text);
    for (const row of again.rows) {
      // eslint-disable-next-line no-await-in-loop
      await app.get(row.src ?? '');
    }
    const saved = await app.save(again);
    expect(app.batches[0].people).toHaveLength(47);
    expect(saved.headers.location).toBe(`${BASE}/saves/1?did=saved&next=1`);
    expect(ids(await app.open(`${PEOPLE}?skip=1`))[0]).toBe('1051');
  });

  it('many photos that did not load are one line', async () => {
    const app = await setup({ people: many(50) });
    const page = await app.open(PEOPLE, (id) => Number(id) > 1002);
    const again = read((await app.save(page)).text);
    expect(again.text).toContain(
      '48 photos had not loaded for you. Those people are below, not ticked.',
    );
    expect(again.text).not.toContain('their photo did not load for you');
    expect(tickedIds(again)).toEqual(['1001', '1002']);
  });

  it('pressing Enter in a box saves nothing and keeps the ticks', async () => {
    // Enter presses the first button of the form that is on and drawn.
    // Chromium passes over one that is off, WebKit over one that is hidden.
    const app = await setup();
    const page = await app.open();
    const form = /<form method="post"[^]*?<\/form>/.exec(
      page.text.slice(page.text.indexOf('data-kp-shown')),
    )?.[0];
    const buttons = [...(form ?? '').matchAll(/<button[^>]*>/g)].map(
      ([tag]) => tag,
    );
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toContain('name="enter" value="1"');
    expect(buttons[0]).toContain('tabindex="-1"');
    expect(buttons[0]).not.toMatch(/disabled|hidden(?!=)/);
    expect(buttons[1]).toContain('data-kp-save');
    // After the last person, and not in the bar that stays in view.
    const bar = /<div class="kp-foot">.*?<\/div>/.exec(form ?? '')?.[0];
    expect(bar).toContain('Nothing is saved yet.');
    expect(bar).not.toContain('<button');
    expect(form?.indexOf('data-kp-save')).toBeGreaterThan(
      form?.lastIndexOf('</ul>') ?? Infinity,
    );
    const res = await app.post(PEOPLE, {
      _csrf: page.csrf,
      enter: '1',
      shown: page.rows.map((row) => row.value),
      known: [page.rows[0].value, page.rows[2].value],
    });
    expect(res.status).toBe(422);
    const again = read(res.text);
    expect(again.text).toContain('Press the button to save.');
    expect(tickedIds(again)).toEqual(['1001', '1003']);
    expect(app.store.save).not.toHaveBeenCalled();
  });

  describe('after a save that was refused', () => {
    const none = (page: Page) => expect(tickedIds(page)).toEqual([]);

    /** Four unticked and one with a new photo, of 120; then the refusal. */
    async function refused() {
      const app = await setup({ people: many(120) });
      const page = await app.open();
      app.photos.set('1005', pngOf('someone new'));
      const res = await app.save(page, ['1001', '1002', '1003', '1004']);
      expect(res.status).toBe(409);
      const again = read(res.text);
      const link = (from: Page, label: string) =>
        new RegExp(`href="([^"]*)" ?>${label}`)
          .exec(from.text)?.[1]
          .replace(/&amp;/g, '&') ?? '';
      const address =
        /data-address="([^"]*)"/.exec(res.text)?.[1].replace(/&amp;/g, '&') ??
        '';
      return { app, again, link, address };
    }
    const LEFT = ['1001', '1002', '1003', '1004', '1005'];
    const unticked = (page: Page) =>
      page.rows.filter((row) => !row.ticked).map((row) => row.memberId);

    it('nobody unticked is ticked again by a reload, by Next and Previous, or by Back', async () => {
      const { app, again, link, address } = await refused();
      expect(unticked(again)).toEqual(LEFT);
      const reloaded = await app.open(address);
      expect(unticked(reloaded)).toEqual(LEFT);
      expect(reloaded.text).not.toContain('Everyone here starts ticked');
      expect(reloaded.text).toContain('Who you unticked before is still not');
      const next = await app.open(link(again, 'Next people'));
      expect(ids(next)[0]).toBe('1051');
      expect(unticked(next)).toEqual([]);
      expect(unticked(await app.open(link(next, 'Previous people')))).toEqual(
        LEFT,
      );
      // The address the page had before the save was sent.
      expect(unticked(await app.open())).toEqual(LEFT);
    });

    it('someone ticked again before the next refusal is ticked', async () => {
      const { app, again } = await refused();
      for (const row of again.rows) {
        // eslint-disable-next-line no-await-in-loop
        await app.get(row.src ?? '');
      }
      app.gone.add('1009');
      again.rows[0].ticked = true;
      expect((await app.save(again)).status).toBe(409);
      expect(unticked(await app.open())).toEqual(LEFT.slice(1));
    });

    it('nobody at all is ticked when the site no longer knows who was unticked', async () => {
      const { app, again, link, address } = await refused();
      const next = link(again, 'Next people');
      for (const row of again.rows) {
        // eslint-disable-next-line no-await-in-loop
        await app.get(row.src ?? '');
      }
      // A save that goes through ends what was kept, as a restart does.
      expect((await app.save(again)).status).toBe(303);
      none(await app.open(address));
      none(await app.open(next));
    });

    it('also when we could not tell whether it was saved', async () => {
      const app = await setup();
      const page = await app.open();
      app.store.save.mockRejectedValueOnce(new Error('down'));
      expect((await app.save(page, ['1002'])).status).toBe(503);
      expect(unticked(await app.open())).toEqual(['1002']);
    });
  });

  describe('people left out of a save', () => {
    const LINE = 'People you left out last time start unticked.';
    const TICK = 'Tick the people you have met and would recognize';
    const UNTICK = 'Untick anyone';
    const unticked = (page: Page) =>
      page.rows.filter((row) => !row.ticked).map((row) => row.memberId);
    /** 1001 and 1003 left out of the first page of 120, which was saved. */
    async function saved() {
      const app = await setup({ people: many(120) });
      const page = await app.open();
      expect(page.text).not.toContain(LINE);
      expect((await app.save(page, ['1001', '1003'])).status).toBe(303);
      return app;
    }

    it('start unticked the next time, with one line that says so', async () => {
      const app = await saved();
      const page = await app.open();
      expect(unticked(page)).toEqual(['1001', '1003']);
      expect(page.text).toContain(LINE);
      expect(page.text).not.toContain('Everyone here starts ticked');
      const further = await app.open(`${PEOPLE}?skip=50`);
      expect(unticked(further)).toEqual([]);
      expect(further.text).not.toContain(LINE);
    });

    it('ticked by hand and saved, they are not left out any more', async () => {
      const app = await saved();
      const page = await app.open();
      page.rows[0].ticked = true;
      expect((await app.save(page)).status).toBe(303);
      expect([...app.leftOut.values()].map((mine) => [...mine])).toEqual([
        ['1003'],
      ]);
    });

    it('only for people whose photo reached the leader', async () => {
      const app = await setup();
      const page = await app.open(PEOPLE, (id) => id === '1002');
      await app.save(page, ['1002', '1003']);
      expect(app.store.save.mock.calls[0][0].leftOut).toEqual(['1003']);
    });

    it('a forged form cannot leave out someone who was not shown', async () => {
      const app = await setup();
      const page = await app.open();
      await app.post(PEOPLE, {
        _csrf: page.csrf,
        shown: [page.rows[1].value, `1003.${page.rows[1].value.split('.')[1]}`],
        known: page.rows[0].value,
      });
      expect(app.store.save.mock.calls[0][0].leftOut).toEqual(['1002']);
    });

    it('is read for the leader who asks, and shown to no other', async () => {
      const app = await saved();
      app.store.leftOutBy.mockClear();
      const mine = app.store.save.mock.calls[0][0].leaderDiscordId;
      const page = await app.open();
      expect(app.store.leftOutBy).toHaveBeenCalledTimes(1);
      expect(app.store.leftOutBy.mock.calls[0][0]).toMatchObject({
        leaderDiscordId: mine,
        memberIds: ids(page),
      });
      const set = app.leftOut.get(mine);
      app.leftOut.delete(mine);
      app.leftOut.set('700000000000000009', set);
      expect(unticked(await app.open())).toEqual([]);
      expect((await app.get(BASE)).text).not.toContain('left out');
      expect((await app.get(`${BASE}/saves/1`)).text).not.toMatch(
        /left out|Sample Person 1</,
      );
    });

    it('stays out of the moderation log and our own', async () => {
      const app = await saved();
      expect(app.checks.moderationLog).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(app.checks.moderationLog.mock.calls)).not.toMatch(
        /left out|unticked|1001|1003/i,
      );
      expect(logged.join()).not.toMatch(/1001|1003/);
    });

    it('when it cannot be read nobody is ticked, and the page says so', async () => {
      const app = await saved();
      app.store.leftOutBy.mockRejectedValue(new Error('down 1001'));
      const page = await app.open();
      expect(page.res.status).toBe(200);
      expect(ids(page)).toHaveLength(50);
      expect(tickedIds(page)).toEqual([]);
      expect(page.text).toContain(
        'We could not look up who you left out before, so nobody is ticked.',
      );
      expect(page.text).not.toContain('Everyone here starts ticked');
      expect(page.text).toContain(TICK);
      expect(page.text).not.toContain(UNTICK);
      expect(logged.join()).not.toContain('1001');
    });

    describe('on a page where nobody started ticked', () => {
      /** The look-up failed, and the leader ticked these. */
      async function blank(app: Awaited<ReturnType<typeof saved>>) {
        app.store.leftOutBy.mockRejectedValueOnce(new Error('down'));
        const page = await app.open();
        page.rows
          .filter((row) =>
            ['1001', '1052', '1054', '1055'].includes(row.memberId),
          )
          .forEach((row) => {
            row.ticked = true;
          });
        app.store.save.mockClear();
        return page;
      }
      const lastLeftOut = (app: Awaited<ReturnType<typeof saved>>) =>
        app.store.save.mock.calls.at(-1)?.[0].leftOut;

      it('a save leaves nobody out, and keeps who was left out before', async () => {
        const app = await saved();
        expect((await app.save(await blank(app))).status).toBe(303);
        expect(lastLeftOut(app)).toEqual([]);
        // 1001 was ticked now; the others are as before.
        expect([...app.leftOut.values()].map((mine) => [...mine])).toEqual([
          ['1003'],
        ]);
        expect(unticked(await app.open())).toEqual(['1003']);
      });

      it('also after a refusal, and after that page is opened again', async () => {
        const app = await saved();
        const page = await blank(app);
        app.gone.add('1052');
        const again = read((await app.save(page)).text);
        expect(tickedIds(again)).toEqual(['1001', '1054', '1055']);
        expect(again.text).toContain(TICK);
        expect(again.text).not.toContain(UNTICK);
        const reloaded = await app.open();
        // 1001 was left out of an earlier save, and that stands.
        expect(tickedIds(reloaded)).toEqual(['1054', '1055']);
        expect(reloaded.text).toContain(TICK);
        expect((await app.save(reloaded)).status).toBe(303);
        expect(lastLeftOut(app)).toEqual([]);
      });

      it('who the leader unticked themselves before that is still left out', async () => {
        const app = await saved();
        const page = await app.open();
        app.gone.add('1052');
        expect((await app.save(page, ['1053'])).status).toBe(409);
        const now = await blank(app);
        app.gone.add('1054');
        expect((await app.save(now)).status).toBe(409);
        expect((await app.save(await app.open())).status).toBe(303);
        // 1003 by an earlier save, and still unticked on that first page.
        expect(lastLeftOut(app)).toEqual(['1003', '1053']);
      });

      it('also when a restart lost who was unticked', async () => {
        const app = await setup();
        const page = await app.open(`${PEOPLE}?kept=1`);
        expect(tickedIds(page)).toEqual([]);
        expect(page.text).toContain(TICK);
        page.rows[0].ticked = true;
        expect((await app.save(page)).status).toBe(303);
        expect(lastLeftOut(app)).toEqual([]);
      });

      it('"Untick all" is the choice of the leader: who stays unticked is left out', async () => {
        const app = await setup();
        const page = await app.open(`${PEOPLE}?ticks=none`);
        page.rows[0].ticked = true;
        expect((await app.save(page)).status).toBe(303);
        expect(lastLeftOut(app)).toEqual(['1002', '1003']);
      });
    });

    it('ends for someone who left the group; if that fails, the page still opens', async () => {
      const app = await saved();
      app.gone.add('1001');
      app.store.forgetLeftOut.mockRejectedValueOnce(new Error('down'));
      expect(unticked(await app.open())).toEqual(['1003']);
      await app.open();
      expect(app.store.forgetLeftOut.mock.calls.at(-1)?.[0].goneIds).toEqual([
        '1001',
      ]);
      app.gone.delete('1001');
      expect(unticked(await app.open())).toEqual(['1003']);
    });

    it('ends for someone the list cannot show any more, and never on a failed read', async () => {
      const app = await saved();
      const mine = () => [...app.leftOut.values()].flatMap((ids) => [...ids]);
      Object.assign(app.facts.get('1003'), {
        hasPhoto: false,
        photoOnMeetup: false,
      });
      app.store.forgetLeftOut.mockClear();
      app.store.activePeople.mockRejectedValueOnce(new Error('down'));
      expect((await app.open()).res.status).toBe(503);
      app.checks.membersInGroup.mockRejectedValueOnce(new Error('down'));
      expect((await app.open()).res.status).toBe(503);
      expect(app.store.forgetLeftOut).not.toHaveBeenCalled();
      expect(mine()).toEqual(['1001', '1003']);
      expect(unticked(await app.open())).toEqual(['1001']);
      expect(mine()).toEqual(['1001']);
    });

    it('stays for who came to no recent event while the events were being read', async () => {
      const app = await saved();
      const people = await app.store.activePeople();
      const without = people.filter((p) => p.memberId !== '1003');
      app.store.activePeople.mockResolvedValueOnce(without);
      app.store.eventsRead.mockResolvedValueOnce(null);
      expect(unticked(await app.open())).toEqual(['1001']);
      expect(unticked(await app.open())).toEqual(['1001', '1003']);
      app.store.activePeople.mockResolvedValueOnce(without);
      await app.open();
      expect(unticked(await app.open())).toEqual(['1001']);
    });

    it('stays for someone whose stored photo is missing, until it is back', async () => {
      const app = await saved();
      app.facts.get('1003').hasPhoto = false;
      expect(unticked(await app.open())).toEqual(['1001']);
      app.facts.get('1003').hasPhoto = true;
      expect(unticked(await app.open())).toEqual(['1001', '1003']);
    });

    it('nothing is deleted when Meetup finds nobody of the page', async () => {
      const app = await saved();
      app.store.forgetLeftOut.mockClear();
      app.checks.membersInGroup.mockResolvedValueOnce(new Set());
      const page = await app.open();
      expect(page.res.status).toBe(200);
      expect(page.rows).toEqual([]);
      expect(app.store.forgetLeftOut).not.toHaveBeenCalled();
      expect(unticked(await app.open())).toEqual(['1001', '1003']);
      expect(app.store.forgetLeftOut).toHaveBeenCalledTimes(1);
    });

    it('is not remembered from a page that was not saved', async () => {
      const app = await setup();
      const page = await app.open();
      app.gone.add('1002');
      expect((await app.save(page, ['1001'])).status).toBe(409);
      expect((await app.save(page, ids(page))).status).toBe(422);
      expect([...app.leftOut.values()].flatMap((mine) => [...mine])).toEqual(
        [],
      );
    });
  });

  it('a save of one page keeps who was unticked on another, refused one', async () => {
    const app = await setup({ people: many(120) });
    const first = await app.open();
    app.gone.add('1005');
    expect((await app.save(first, ['1001'])).status).toBe(409);
    const second = await app.open(`${PEOPLE}?skip=50`);
    expect((await app.save(second)).status).toBe(303);
    const again = await app.open();
    expect(again.rows.find((r) => r.memberId === '1001')?.ticked).toBe(false);
    expect(again.rows.find((r) => r.memberId === '1002')?.ticked).toBe(true);
  });

  it('never names someone banned meanwhile', async () => {
    const app = await setup();
    const page = await app.open();
    app.facts.get('1002').banned = true;
    const again = read((await app.save(page)).text);
    expect(again.text).toContain(
      "1 person can't be marked, because they are on the Banned list.",
    );
    expect(again.text).not.toContain('Sample Person 2');
    expect(again.text).not.toContain('1002');
  });

  it('nobody ticked, or everyone checked meanwhile: said, and nothing is written', async () => {
    const app = await setup();
    const page = await app.open();
    const none = await app.save(page, ids(page));
    expect(none.status).toBe(422);
    expect(none.text).toContain('Nobody is ticked.');
    app.facts.forEach((p) => {
      p.photoChecked = true;
    });
    const late = await app.save(page);
    expect(late.status).toBe(409);
    expect(late.text).toContain('photo-checked in the meantime');
    expect(app.batches).toEqual([]);
  });

  it('a page left open too long comes back with its ticks', async () => {
    const app = await setup();
    const page = await app.open();
    // The session is kept alive; only what was shown is forgotten.
    for (let i = 0; i < 24; i += 1) {
      app.advance(SEEN_PHOTO_TTL_MS / 24);
      // eslint-disable-next-line no-await-in-loop
      await app.get(BASE);
    }
    const res = await app.save(page, ['1003']);
    expect(res.status).toBe(409);
    expect(res.text).toContain('it was open for too long');
    expect(tickedIds(read(res.text))).toEqual(['1001', '1002']);
    expect(app.batches).toEqual([]);
  });

  it('when Meetup cannot be read nothing is saved and the ticks stay', async () => {
    const app = await setup();
    const page = await app.open();
    app.checks.membersInGroup.mockRejectedValue(new Error('Sample Person 1'));
    const res = await app.save(page, ['1003']);
    expect(res.status).toBe(503);
    expect(tickedIds(read(res.text))).toEqual(['1001', '1002']);
    expect(app.store.save).not.toHaveBeenCalled();
    expect(logged.join()).not.toContain('Sample Person');
  });

  it('a store that fails never claims an outcome, and logs no details', async () => {
    const app = await setup();
    const page = await app.open();
    app.store.save.mockRejectedValue(new Error('member 1001'));
    const res = await app.save(page);
    expect(res.status).toBe(503);
    expect(res.text).toContain('We could not tell whether that was saved.');
    expect(logged.join()).not.toContain('1001');
  });

  it('tells the moderation log who and how many, never whom', async () => {
    const app = await setup();
    await app.save(await app.open());
    await app.post(`${BASE}/saves/1/undo`, {
      _csrf: read((await app.get(BASE)).text).csrf,
    });
    const said = app.checks.moderationLog.mock.calls.map(([entry]) => entry);
    expect(said).toHaveLength(2);
    expect(said[0].description).toContain(
      `<@${USER.id}> marked 3 people as photo-checked.`,
    );
    expect(said[1].description).toContain('took back the mark of 3 people');
    expect(JSON.stringify(said)).not.toMatch(/Sample|100[1-3]/);
    expect(logged.join()).not.toMatch(/Sample|100[1-3]/);
  });
});

describe('an old form', () => {
  it('ends with its save: sent again after an undo it saves nobody', async () => {
    const app = await setup();
    const page = await app.open();
    await app.save(page, ['1003']);
    const twice = await app.save(page, ['1003']);
    expect(twice.status).toBe(409);
    expect(twice.text).toContain('This page is out of date.');
    expect(twice.text).not.toContain('press the button again');
    await app.post(`${BASE}/saves/1/undo`, { _csrf: page.csrf });
    const res = await app.save(page, ['1003']);
    expect(res.status).toBe(409);
    const again = read(res.text);
    expect(again.text).toContain('This page is out of date.');
    expect(tickedIds(again)).toEqual(['1001', '1002']);
    expect(app.batches).toHaveLength(1);
  });

  it('that was open elsewhere still saves who is left, until somebody on it is undone', async () => {
    const app = await setup({ people: many(4) });
    const [one, two, three] = [
      await app.open(),
      await app.open(),
      await app.open(),
    ];
    await app.save(one, ['1003', '1004']);
    expect((await app.save(two, ['1004'])).status).toBe(303);
    expect(app.batches[1].people.map((p) => p.memberId)).toEqual(['1003']);
    await app.post(`${BASE}/saves/1/undo`, {
      _csrf: one.csrf,
      member: '1001',
    });
    expect((await app.save(three)).status).toBe(409);
    expect(app.batches).toHaveLength(2);
  });
});

describe('a save or undo that ends after the page stopped waiting', () => {
  it('still reaches the moderation log, and ends the form', async () => {
    const app = await setup();
    const page = await app.open();
    /** Runs once the test lets it, long after the page has answered. */
    const later = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => {
      let go: () => void = () => undefined;
      const wait = new Promise<void>((resolve) => {
        go = resolve;
      });
      return {
        run: async (...args: A) => {
          await wait;
          return run(...args);
        },
        go: () => go(),
      };
    };
    limit.ms = 300;
    const save = later(app.store.save.getMockImplementation());
    app.store.save.mockImplementationOnce(save.run);
    expect((await app.save(page)).status).toBe(503);
    expect(app.checks.moderationLog).not.toHaveBeenCalled();
    save.go();
    await vi.waitFor(() =>
      expect(app.checks.moderationLog).toHaveBeenCalledTimes(1),
    );
    expect((await app.save(page)).text).toContain('This page is out of date.');

    const undo = later(app.store.undoSave.getMockImplementation());
    app.store.undoSave.mockImplementationOnce(undo.run);
    const res = await app.post(`${BASE}/saves/1/undo`, { _csrf: page.csrf });
    expect(res.status).toBe(503);
    expect(app.checks.moderationLog).toHaveBeenCalledTimes(1);
    undo.go();
    await vi.waitFor(() =>
      expect(app.checks.moderationLog).toHaveBeenCalledTimes(2),
    );
  });
});

describe('after a save', () => {
  async function savedApp() {
    const app = await setup();
    const page = await app.open();
    const res = await app.save(page);
    const undo = (member?: string) =>
      app.post(`${BASE}/saves/1/undo`, {
        _csrf: page.csrf,
        ...(member ? { member } : {}),
      });
    return { ...app, undo, location: res.headers.location };
  }

  it('says what was saved, with Undo', async () => {
    const app = await savedApp();
    const { text } = read((await app.get(app.location)).text);
    expect(text).toContain('3 people are now photo-checked.');
    expect(text).toContain('3 people marked by you');
    expect(text).toContain('Sample Person 2');
    expect(text).toContain('Undo all 3');
    expect(text.match(/name="member"/g)).toHaveLength(3);
    // Reading a save asks Meetup nothing.
    expect(app.checks.membersInGroup).toHaveBeenCalledTimes(2);
  });

  it('offers the next people only when there are some', async () => {
    const few = await savedApp();
    const last = read((await few.get(few.location)).text);
    expect(last.text).not.toContain('Show the next people');
    expect(last.text).toContain('You are at the end of the list.');

    const app = await setup({ people: many(51) });
    const res = await app.save(await app.open(), ['1001']);
    const { text } = read((await app.get(res.headers.location)).text);
    expect(text).toMatch(
      /href="\/dashboard\/photo-checks\/people\?skip=1" ?>Show the next people/,
    );
    // Who came by now is not known: the button is there, and safe to press.
    app.store.activePeople.mockRejectedValue(new Error('down'));
    expect((await app.get(res.headers.location)).text).toContain(
      'Show the next people',
    );
  });

  it('one person can be undone, by a form and not an address', async () => {
    const app = await savedApp();
    const res = await app.undo('1002');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      `${BASE}/saves/1?did=undone&removed=1&kept=0`,
    );
    expect(app.facts.get('1002')?.photoChecked).toBe(false);
    expect(app.facts.get('1001')?.photoChecked).toBe(true);
    const { text } = read((await app.get(res.headers.location)).text);
    expect(text).toContain('Hosts will be asked about 1 person again.');
    expect(text).toContain('Undo all 2');
    expect(text.match(/name="member"/g)).toHaveLength(2);
  });

  it('the whole save can be undone, once', async () => {
    const app = await savedApp();
    await app.undo();
    expect([...app.facts.values()].some((p) => p.photoChecked)).toBe(false);
    const again = await app.undo();
    const { text } = read((await app.get(again.headers.location)).text);
    expect(text).toContain('That was already undone.');
    expect(text).not.toContain('Undo all');
    const start = read((await app.get(BASE)).text);
    expect(start.text).toMatch(/Undone by you,/);
    expect(start.text).not.toContain('Undo all');
  });

  it('someone a host matched at the door stays photo-checked, and the page says so', async () => {
    const app = await savedApp();
    app.matchedAtDoor.add('1002');
    const res = await app.undo();
    const { text } = read((await app.get(res.headers.location)).text);
    expect(text).toContain('Hosts will be asked about 2 people again.');
    expect(text).toContain('1 person is still photo-checked,');
    expect(text).toMatch(
      /Sample Person 2(?:(?!<li>).)*Photo-checked by a host at the door/,
    );
  });

  it('a host who was not sure after the save is shown to leadership', async () => {
    const app = await savedApp();
    const person = app.batches[0].people[1];
    person.state = 'not-sure';
    app.batches[0].batch.stillMarked = 2;
    const { text } = read((await app.get(`${BASE}/saves/1`)).text);
    expect(text).toContain(
      'A host was not sure about their photo after this save',
    );
    expect(text).toContain('2 of them still marked by this save');
  });

  it('a banned person in an old save has no name and no link', async () => {
    const app = await savedApp();
    Object.assign(app.batches[0].people[1], { name: null, nameHidden: true });
    const { text } = read((await app.get(`${BASE}/saves/1`)).text);
    expect(text).toContain('Name not shown');
    expect(text).not.toContain('members/1002');
  });

  it('404 for a save that is not there, or an address that is not a number', async () => {
    const app = await savedApp();
    for (const id of ['2', '0', 'abc', '99999999999']) {
      // eslint-disable-next-line no-await-in-loop
      expect((await app.get(`${BASE}/saves/${id}`)).status).toBe(404);
    }
    expect((await app.undo('abc')).status).toBe(404);
    expect((await app.undo('1999')).status).toBe(404);
  });
});
