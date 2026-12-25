import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StaffRole } from '../../../src/lib/hosts/eligibility.js';
import { layout } from '../../../src/web/pages.js';
import { html } from '../../../src/web/html.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { missedDays } from '../../../src/web/routes/newMembers.js';
import { closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  NewMemberSample,
  PAGE_NOW,
  banRow,
  fakeBans,
  fakeNewMembers,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeServers();
});

const PAGE = '/dashboard/members/new';
const DENIED = 'Only the 1.5 Leadership Team can see this page.';
const DAY = 24 * 60 * 60 * 1000;
const dayOf = (back: number) =>
  new Date(PAGE_NOW.getTime() - back * DAY).toISOString().slice(0, 10);
const label = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

/** A check on every one of the last 30 days, so nothing is missing. */
const FULL_RUNS = Array.from({ length: 31 }, (_, back) => ({
  day: dayOf(back),
  stored: 1,
  skipped: 0,
}));

const ANN = { memberId: '7001', name: 'Sample Ann Lee', firstSeenOn: dayOf(1) };
const BEN = { memberId: '7002', name: 'Sample Ben', firstSeenOn: dayOf(2) };
const CAM = { memberId: '7003', name: 'Sample Cam', firstSeenOn: dayOf(3) };

const LIST: NewMemberSample = {
  runs: FULL_RUNS,
  sightings: [ANN, BEN, CAM],
  members: {
    7001: { name: 'Sample Ann Lee', hasPhoto: true },
    7002: { name: 'Sample Ben', hasPhoto: false },
    7003: { name: 'Sample Cam', hasPhoto: true },
  },
  bans: [
    { id: 12, memberId: '900', memberName: 'Lee Sample Ann', hasPhoto: true },
    {
      id: 15,
      memberId: '901',
      memberName: 'Quite Different',
      hasPhoto: false,
      otherMeetupIds: ['7003'],
    },
  ],
  photos: { 7001: JPEG, 9999: JPEG },
};

async function setup(
  options: {
    sample?: NewMemberSample;
    flag?: boolean;
    leader?: boolean | Error;
    roles?: StaffRole[];
    newMembers?: ReturnType<typeof fakeNewMembers>;
    now?: () => number;
  } = {},
) {
  const newMembers =
    options.newMembers ?? fakeNewMembers(options.sample ?? LIST);
  const isLeadership = vi.fn(async () => {
    if (options.leader instanceof Error) {
      throw options.leader;
    }
    return options.leader ?? true;
  });
  const banWatchOn = vi.fn(async () => options.flag ?? true);
  const now = options.now ?? (() => PAGE_NOW.getTime());
  const { req } = await makeApp({
    now,
    staffRoles: async () => options.roles ?? ['leadership'],
    banWatchOn,
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          now: () => new Date(now()),
          isLeadership,
          banWatchOn,
          newMembers,
          bans: async () =>
            fakeBans({ active: [banRow({ id: 12, memberId: '900' })] }),
        }),
      }),
  });
  const cookie = await signIn(req);
  return {
    req,
    newMembers,
    isLeadership,
    get: (path: string) => req.get(path).set('Cookie', cookie),
  };
}

/** The page as text: tags out, whitespace collapsed. */
const textOf = (page: string) =>
  page
    .slice(page.indexOf('<main'), page.indexOf('</main'))
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ');

const noReads = (made: ReturnType<typeof fakeNewMembers>) => {
  expect(made.store).not.toHaveBeenCalled();
  expect(made.watchList).not.toHaveBeenCalled();
  expect(made.members).not.toHaveBeenCalled();
  expect(made.photo).not.toHaveBeenCalled();
};

describe('who may see the New members page and its pictures', () => {
  const paths = [PAGE, `${PAGE}/1/photo`];

  it.each(paths)(
    '%s: signed out is sent to sign in, with no read',
    async (path) => {
      const { req, newMembers } = await setup();
      const res = await req.get(path);
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/dashboard/login');
      noReads(newMembers);
    },
  );

  it.each(
    paths.flatMap((path) =>
      (
        [
          ['a Moderator', ['moderator']],
          ['a host or member with no staff badge', []],
          // The badge is only a label: the live answer decides.
          ['a stale leadership badge', ['leadership']],
        ] as [string, StaffRole[]][]
      ).map(([who, roles]) => [path, who, roles] as const),
    ),
  )('%s: %s is refused before any read', async (path, _who, roles) => {
    const { get, newMembers } = await setup({
      leader: false,
      roles: [...roles],
    });
    const res = await get(path);
    expect(res.status).toBe(403);
    expect(res.text).toContain(DENIED);
    expect(res.headers['cache-control']).toContain('no-store');
    noReads(newMembers);
  });

  it.each(paths)(
    '%s: Discord not answering is refused as an outage, not as a lost role',
    async (path) => {
      const { get, newMembers } = await setup({ leader: new Error('down') });
      const res = await get(path);
      expect(res.status).toBe(503);
      expect(res.text).toContain(
        'Discord could not be reached to check your role. Try again in a minute.',
      );
      expect(res.text).not.toContain(DENIED);
      expect(res.headers['cache-control']).toContain('no-store');
      noReads(newMembers);
    },
  );

  it('asks Discord again on every view of the page', async () => {
    const { get, isLeadership } = await setup();
    expect((await get(PAGE)).status).toBe(200);
    expect(isLeadership).toHaveBeenCalledTimes(1);
    isLeadership.mockResolvedValue(false);
    expect((await get(PAGE)).status).toBe(403);
    expect(isLeadership).toHaveBeenCalledTimes(2);
  });

  it('pictures keep an answer for one minute, and no longer', async () => {
    let at = PAGE_NOW.getTime();
    const { get, isLeadership } = await setup({ now: () => at });
    const photo = `${PAGE}/1/photo`;
    expect((await get(photo)).status).toBe(200);
    isLeadership.mockResolvedValue(false);
    at += 59_000;
    expect((await get(photo)).status).toBe(200);
    expect(isLeadership).toHaveBeenCalledTimes(1);
    at += 2_000;
    expect((await get(photo)).status).toBe(403);
  });

  it.each([true, false])(
    'the menu of a real page follows the flag (ban-watch on: %s)',
    async (flag) => {
      const { get } = await setup({ flag });
      const page = (await get('/dashboard/bans')).text;
      expect(page).toContain('<nav');
      expect(page.includes(`<a href="${PAGE}"`)).toBe(flag);
    },
  );

  it.each(paths)(
    '%s: with ban-watch Off it is not found, and the role is not asked',
    async (path) => {
      const { get, newMembers, isLeadership } = await setup({ flag: false });
      expect((await get(path)).status).toBe(404);
      expect(isLeadership).not.toHaveBeenCalled();
      noReads(newMembers);
    },
  );

  it('shows the menu item only to leadership, and only with ban-watch on', () => {
    const page = (user: {
      staffRoles?: StaffRole[];
      newMembersNav?: boolean;
    }) =>
      String(
        layout({
          title: 'T',
          nonce: 'n',
          user: { username: 'U', csrfToken: 'c', ...user },
          body: html`<p>x</p>`,
        }),
      );
    const item = `<a href="${PAGE}"`;
    expect(page({ staffRoles: ['leadership'], newMembersNav: true })).toContain(
      item,
    );
    expect(page({ staffRoles: ['leadership'] })).not.toContain(item);
    expect(
      page({ staffRoles: ['moderator'], newMembersNav: true }),
    ).not.toContain(item);
    expect(page({ newMembersNav: true })).not.toContain(item);
  });
});

describe('the New members page', () => {
  it('puts people to check first, each beside the ban, then everyone else', async () => {
    const { get } = await setup();
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    const text = textOf(res.text);
    expect(text).toContain('Leadership only');
    expect(text).toContain(
      'People the bot first saw in the group in the last 30 days, to compare with the ban list .',
    );
    expect(text).toContain('To check (2)');
    expect(text).toContain('A person decides. The bot has taken no action.');
    expect(text).toContain('Check: name close to ban #12');
    expect(text).toContain(
      'Many people share a name, so this is most likely someone else. Compare first.',
    );
    // 7003 is an account staff added to that ban, not its main one.
    expect(text).toContain('Check: same as another Meetup account on ban #15');
    expect(text).toContain(
      'The account number is one of those on the ban record.',
    );
    expect(text).toContain(`New, first seen ${label(ANN.firstSeenOn)}`);
    expect(text).toContain('Everyone else, newest first (1)');
    // The rest of the list is Ben alone, after both cards.
    const rest = res.text.slice(res.text.indexOf('class="nm-list"'));
    expect(rest).toContain('Sample Ben');
    expect(rest).toContain('No photo');
    expect(rest).not.toContain('Sample Ann');
    expect(rest).not.toContain('Sample Cam');
  });

  it('links the ban to its card on the Banned page, which has that anchor', async () => {
    const { get } = await setup();
    const page = (await get(PAGE)).text;
    expect(page).toContain('href="/dashboard/bans?show=reference#ban-12"');
    expect(page).toContain('src="/dashboard/bans/12/photo"');
    expect(page).toContain('src="/dashboard/members/new/1/photo"');
    expect(page).not.toContain('src="/dashboard/bans/15/photo"');
    expect((await get('/dashboard/bans?show=reference')).text).toContain(
      'id="ban-12"',
    );
  });

  it('changes nothing: no form but the menus, and no script of its own', async () => {
    const { get } = await setup();
    const page = (await get(PAGE)).text;
    const main = page.slice(page.indexOf('<main'), page.indexOf('</main'));
    expect(main).not.toMatch(/<(form|button|input|script)\b/);
  });

  it("says so when the account is the ban's main one", async () => {
    const { get } = await setup({
      sample: {
        ...LIST,
        bans: [
          {
            id: 15,
            memberId: '7003',
            memberName: 'Quite Different',
            hasPhoto: false,
          },
        ],
      },
    });
    const text = textOf((await get(PAGE)).text);
    expect(text).toContain('Check: same Meetup account as ban #15');
    expect(text).toContain('The account number is the one on the ban record.');
  });

  it("names what matched when it is not the ban's main name", async () => {
    const { get } = await setup({
      sample: {
        ...LIST,
        sightings: [BEN],
        bans: [
          {
            id: 8,
            memberId: '900',
            memberName: 'Quite Different',
            hasPhoto: false,
            otherNames: ['Someone Else', 'Ben Sample'],
          },
        ],
      },
    });
    expect(textOf((await get(PAGE)).text)).toMatch(
      /Check: name close to another name on ban #8: Ben Sample /,
    );
  });

  it('escapes the other name on a ban', async () => {
    const { get } = await setup({
      sample: {
        ...LIST,
        sightings: [{ ...BEN, name: 'Ben Sample b' }],
        members: {},
        bans: [
          {
            id: 8,
            memberId: '900',
            memberName: 'Quite Different',
            hasPhoto: false,
            otherNames: ['Ben Sample <b>'],
          },
        ],
      },
    });
    const page = (await get(PAGE)).text;
    expect(page).toContain('on ban #8');
    expect(page).toContain('Ben Sample &lt;b&gt;');
  });

  describe('someone who changed their name since they were first seen', () => {
    const renamed = (bans: NewMemberSample['bans']) => ({
      ...LIST,
      sightings: [{ ...BEN, name: 'Sample Old Name' }],
      members: { 7002: { name: 'Sample Ben', hasPhoto: false } },
      bans,
    });
    const ban = (id: number, memberName: string, otherNames?: string[]) => ({
      id,
      memberId: String(900 + id),
      memberName,
      hasPhoto: false,
      otherNames,
    });

    it('is still compared by the first name, and both names are shown', async () => {
      const { get } = await setup({
        sample: renamed([ban(9, 'Sample Old Name')]),
      });
      const text = textOf((await get(PAGE)).text);
      expect(text).toContain('To check (1)');
      expect(text).toContain('Check: earlier name close to ban #9');
      expect(text).toContain('Sample Ben First seen as Sample Old Name');
      expect(text).not.toContain('is close to a ban');
    });

    it('names the other name the first name matched', async () => {
      const { get } = await setup({
        sample: renamed([ban(9, 'Quite Different', ['Old Sample Name'])]),
      });
      expect(textOf((await get(PAGE)).text)).toMatch(
        /Check: earlier name close to another name on ban #9: Old Sample Name /,
      );
    });

    it('gives one label per ban when both names match it', async () => {
      const { get } = await setup({
        sample: renamed([ban(9, 'Sample Ben', ['Sample Old Name'])]),
      });
      const text = textOf((await get(PAGE)).text);
      expect(text.match(/Check:/g)).toHaveLength(1);
      expect(text).toContain('Check: name close to ban #9');
    });

    it('shows both names in the ordinary list too, and one when they are the same', async () => {
      const { get } = await setup({
        sample: {
          ...renamed([]),
          sightings: [
            { ...BEN, name: 'Sample Old Name' },
            { ...CAM, name: ' Sample Cam ' },
          ],
          members: {
            7002: { name: 'Sample Ben', hasPhoto: false },
            7003: { name: 'Sample Cam', hasPhoto: false },
          },
        },
      });
      const text = textOf((await get(PAGE)).text);
      expect(text.match(/First seen as/g)).toHaveLength(1);
      expect(text).toContain('First seen as Sample Old Name');
    });
  });

  it.each(['', '   ', '\u200b\u200b', '\u3164', '\u2800', '\ufe0f'])(
    'shows the number of someone whose name has nothing to see (%j)',
    async (name) => {
      const { get } = await setup({
        sample: {
          ...LIST,
          sightings: [{ ...BEN, name }],
          members: { 7002: { name, hasPhoto: false } },
        },
      });
      const page = (await get(PAGE)).text;
      expect(page).toContain('<bdi>Member 7002</bdi>');
      expect(page).toContain('aria-label="Open on Meetup: Member 7002"');
      expect(page).not.toContain('First seen as');
    },
  );

  it('keeps Meetup ids out of its own addresses', async () => {
    const { get } = await setup();
    const page = (await get(PAGE)).text;
    const own = [...page.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map(
      (m) => m[1],
    );
    expect(own).toContain('/dashboard/members/new/1/photo');
    expect(own.join(' ')).not.toMatch(/700[123]/);
  });

  it('leaves out someone first seen 31 days ago', async () => {
    const { get } = await setup({
      sample: { ...LIST, sightings: [{ ...BEN, firstSeenOn: dayOf(31) }] },
    });
    expect((await get(PAGE)).text).not.toContain('Sample Ben');
  });

  it('gives no label for a ban lifted since the list was read', async () => {
    const { get } = await setup({
      sample: {
        ...LIST,
        bans: LIST.bans?.map((b) => ({ ...b, lifted: true })),
      },
    });
    const text = textOf((await get(PAGE)).text);
    expect(text).not.toContain('Check:');
    expect(text).toContain('Newest first (3)');
  });

  it('shows two close bans on one card', async () => {
    const { get } = await setup({
      sample: {
        ...LIST,
        sightings: [ANN],
        bans: [
          {
            id: 12,
            memberId: '900',
            memberName: 'Sample Ann Lee',
            hasPhoto: true,
          },
          {
            id: 13,
            memberId: '902',
            memberName: 'Lee Sample Ann',
            hasPhoto: true,
          },
        ],
      },
    });
    const text = textOf((await get(PAGE)).text);
    expect(text).toContain('To check (1)');
    expect(text).toContain('Check: name close to ban #12');
    expect(text).toContain('Check: name close to ban #13');
    expect(text.match(/Many people share a name/g)).toHaveLength(1);
  });

  it('compares the name Meetup has now, and falls back to the one first seen', async () => {
    const { get } = await setup({
      sample: {
        ...LIST,
        sightings: [BEN, CAM],
        members: { 7002: { name: 'Lee Sample Ann', hasPhoto: false } },
        bans: [
          {
            id: 12,
            memberId: '900',
            memberName: 'Lee Sample Ann',
            hasPhoto: true,
          },
        ],
      },
    });
    const text = textOf((await get(PAGE)).text);
    expect(text).toContain('Check: name close to ban #12');
    expect(text).toContain('Lee Sample Ann First seen as Sample Ben');
    expect(text).toContain('Sample Cam');
  });

  it('with nobody close to a ban, says that clears nobody', async () => {
    const { get } = await setup({ sample: { ...LIST, bans: [] } });
    const text = textOf((await get(PAGE)).text);
    expect(text).toContain(
      'No name or account number here is close to a ban. That does not clear anyone. This list does not compare photos.',
    );
    expect(text).not.toContain('To check');
    expect(text).toContain('Newest first (3)');
  });

  it('escapes a hostile name', async () => {
    const { get } = await setup({
      sample: {
        ...LIST,
        sightings: [{ ...BEN, name: '"><script>alert(1)</script>' }],
        members: {},
      },
    });
    expect((await get(PAGE)).text).not.toContain('<script>alert(1)');
  });

  it('pages a long list, keeping the people to check on the first page', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      memberId: String(8000 + i),
      name: `Person${i}`,
      firstSeenOn: dayOf(4),
    }));
    const { get } = await setup({
      sample: { ...LIST, sightings: [ANN, ...many] },
    });
    const first = textOf((await get(PAGE)).text);
    expect(first).toContain('To check (1)');
    expect(first).toContain('Everyone else, newest first (60)');
    expect(first).toContain('Next');
    const second = (await get(`${PAGE}?page=2`)).text;
    expect(second.match(/First seen/g)).toHaveLength(10);
    expect(textOf(second)).toContain('To check (1) is on the first page.');
  });
});

describe('what an empty or short list means', () => {
  const shown = async (sample: NewMemberSample) => {
    const { get } = await setup({ sample });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    return textOf(res.text);
  };

  it('before the first check: not filled yet, never "nobody new"', async () => {
    const text = await shown({});
    expect(text).toContain('No daily check has filled this list yet.');
    expect(text).toContain('This does not mean nobody joined.');
    expect(text).not.toContain('seen nobody new');
  });

  it('after the first check: nobody, the day of the check, and where the list starts', async () => {
    const day = dayOf(1);
    const text = await shown({ runs: [{ day, stored: 0, skipped: 0 }] });
    expect(text).toContain(
      `The bot has seen nobody new. Its last check was on ${label(day)}.`,
    );
    expect(text).toContain(`This list starts on ${label(day)}.`);
  });

  it('does not say where the list starts once it covers all 30 days', async () => {
    expect(await shown(LIST)).not.toContain('This list starts on');
  });

  it('names a day with too many people at once', async () => {
    const text = await shown({
      runs: [
        FULL_RUNS[0],
        { ...FULL_RUNS[1], stored: 0, skipped: 350 },
        ...FULL_RUNS.slice(2),
      ],
    });
    expect(text).toContain(
      `On ${label(dayOf(1))} the bot saw 350 people for the first time at once.`,
    );
    expect(text).toContain(
      'That is more than 200, so none of them were added here.',
    );
    // An empty list with a gap in it is never called "nobody new".
    expect(text).toContain('Nobody is on this list. Its last check was on');
    expect(text).not.toContain('seen nobody new');
  });

  it('names the days with no check', async () => {
    const text = await shown({
      ...LIST,
      runs: FULL_RUNS.filter((_, back) => back !== 2 && back !== 5),
    });
    expect(text).toContain(
      `There was no check on ${label(dayOf(5))}, ${label(dayOf(2))}.`,
    );
  });

  it('counts today as missed only once the daily run is due', () => {
    const runs = [{ day: '2026-10-01', stored: 0, skipped: 0 }];
    expect(missedDays(runs, new Date('2026-10-02T18:30:00Z'))).toEqual([]);
    expect(missedDays(runs, new Date('2026-10-02T19:00:00Z'))).toEqual([
      '2026-10-02',
    ]);
    expect(missedDays([], new Date('2026-10-02T19:00:00Z'))).toEqual([]);
  });

  it.each([
    'store',
    'runsSince',
    'sightingsSince',
    'watchList',
    'members',
    'activeBans',
  ])("a failed %s read says the list can't be read", async (which) => {
    const made = fakeNewMembers(LIST);
    const failing = {
      store: made.store,
      watchList: made.watchList,
      members: made.members,
      ...made.reads,
    }[which] as unknown as ReturnType<typeof vi.fn>;
    failing.mockRejectedValue(new Error('db down'));
    const { get } = await setup({ newMembers: made });
    const res = await get(PAGE);
    expect(res.status).toBe(503);
    const text = textOf(res.text);
    expect(text).toContain(
      "The list of new members can't be read right now. " +
        'This does not mean nobody joined. Try again in a few minutes, ' +
        'or look at the member list on Meetup.',
    );
    expect(text).toContain('Open the ban list with photos');
    expect(text).not.toContain('Sample');
    expect(text).not.toContain('To check');
  });
});

describe('a new member picture', () => {
  it('serves the stored bytes, typed by what they are, never cached', async () => {
    const { get } = await setup();
    const res = await get(`${PAGE}/1/photo`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
  });

  it('is not found for someone who is not on the list, without reading a picture', async () => {
    const { get, newMembers } = await setup();
    // No fourth row; and a Meetup id is not a row number.
    expect((await get(`${PAGE}/4/photo`)).status).toBe(404);
    expect((await get(`${PAGE}/7001/photo`)).status).toBe(404);
    expect(newMembers.photo).not.toHaveBeenCalled();
  });

  it('is not found once they were first seen over 30 days ago', async () => {
    const { get } = await setup({
      sample: { ...LIST, sightings: [{ ...ANN, firstSeenOn: dayOf(31) }] },
    });
    expect((await get(`${PAGE}/1/photo`)).status).toBe(404);
  });

  it.each(['abc', '0', '1%2F2', '2147483648', '12345678901'])(
    'refuses the id %s before any read',
    async (id) => {
      const { get, newMembers } = await setup();
      expect((await get(`${PAGE}/${id}/photo`)).status).toBe(404);
      noReads(newMembers);
    },
  );

  it('is not found when the bytes are not a picture', async () => {
    const { get } = await setup({
      sample: { ...LIST, photos: { 7001: Buffer.from('<svg onload=x>') } },
    });
    expect((await get(`${PAGE}/1/photo`)).status).toBe(404);
  });
});

describe('the New members menu item, on any staff page', () => {
  const ITEM = 'href="/dashboard/members/new"';
  async function anyPage(roles: StaffRole[], answer: () => Promise<boolean>) {
    const banWatchOn = vi.fn(answer);
    const { req } = await makeApp({
      staffRoles: async () => roles,
      banWatchOn,
    });
    const cookie = await signIn(req);
    banWatchOn.mockClear();
    const res = await req.get('/dashboard/settings').set('Cookie', cookie);
    expect(res.status).toBe(200);
    return { text: res.text, asked: banWatchOn.mock.calls.length };
  }

  it('is there for leadership while ban-watch is on', async () => {
    const { text, asked } = await anyPage(['leadership'], async () => true);
    expect(text).toContain(ITEM);
    expect(asked).toBe(1);
  });

  it('is hidden, and the page still opens, when ban-watch cannot be read', async () => {
    const { text, asked } = await anyPage(['leadership'], async () => {
      throw new Error('down');
    });
    expect(text).not.toContain(ITEM);
    expect(asked).toBe(1);
  });

  it('is not asked about for a moderator', async () => {
    const { text, asked } = await anyPage(['moderator'], async () => true);
    expect(text).not.toContain(ITEM);
    expect(asked).toBe(0);
  });
});
