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

  it('with check-in Off every route is an unknown address, for leadership too', async () => {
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

  it('is in the menu under Member moderation, for leadership while check-in is on', () => {
    const menu = (user: Partial<PageUser>) =>
      layout({
        title: 'T',
        nonce: 'n',
        user: { username: 'Sample', csrfToken: 't', ...user },
        body: html`<p>x</p>`,
      });
    const ITEM = '<a href="/dashboard/photo-checks">Photo checks</a>';
    const on = menu({ staffRoles: ['leadership'], photoChecksNav: true });
    expect(on).toContain(ITEM);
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
    expect(page.text).toContain('1 person here left the group');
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
    expect(again.text).toMatch(/Sample Person 3<\/bdi><\/a ?>: left the group/);
    expect(ids(again)).toHaveLength(48);
    expect(ids(again)).not.toContain('1051');
    expect(tickedIds(again)).toHaveLength(47);
    expect(tickedIds(again)).not.toContain('1005');
    expect(again.text).toContain('Your other 47 ticks are still here.');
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
    expect(res.text).toContain('This page was open for too long');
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

  it('says what was saved, with Undo and the next 50', async () => {
    const app = await savedApp();
    const { text } = read((await app.get(app.location)).text);
    expect(text).toContain('3 people are now photo-checked.');
    expect(text).toContain('3 people marked by you');
    expect(text).toContain('Sample Person 2');
    expect(text).toContain('Undo all 3');
    expect(text.match(/name="member"/g)).toHaveLength(3);
    expect(text).toContain('href="/dashboard/photo-checks/people"');
    expect(text).toContain('Show the next 50');
    // Reading a save asks Meetup nothing.
    expect(app.checks.membersInGroup).toHaveBeenCalledTimes(2);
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
