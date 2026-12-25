import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  OverviewEvent,
  OverviewRow,
  StepGroup,
} from '../../../src/lib/hostingPath/cohostOverview.js';
import {
  NotThere,
  NotTherePairs,
  notThereOrNone,
} from '../../../src/lib/noShows/attendance.js';
import type { StaffRole } from '../../../src/lib/hosts/eligibility.js';
import type { CohostDetails } from '../../../src/lib/repositories/postgresCohostOverviewRepository.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import {
  COHOSTING_PAGE_SIZE,
  EVENTS_STALE_MS,
} from '../../../src/web/routes/cohosting.js';
import { STYLE } from '../../../src/web/pages.js';
import {
  HOST_ME,
  ME,
  cohostApp,
  cohostRequest,
  mine,
} from '../host/cohostFakes.js';
import { closeServers, makeApp, signIn } from '../dashboardHarness.js';
import { PAGE_NOW, fakeOrganizerDeps, fakePageDeps } from './pageFakes.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeServers();
});

vi.mock('../../../src/lib/noShows/attendance.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/lib/noShows/attendance.js')
  >()),
  notThereOrNone: vi.fn(),
}));

const PAGE = '/dashboard/hosts/cohosting';
const DENIED = 'Only the 1.5 Leadership Team can see this page.';
const UNREADABLE = "The co-host requests can't be read right now.";
const HOSTILE = '<script>alert(1)</script>"><img src=x>';
const DAY = 24 * 60 * 60 * 1000;
const at = (days: number) => new Date(PAGE_NOW.getTime() + days * DAY);

const event = (
  title: string,
  inDays: number,
  over: Partial<OverviewEvent> = {},
): OverviewEvent => ({
  id: '1',
  title,
  dateTime: at(inDays).toISOString(),
  eventUrl: '',
  type: 'other' as OverviewEvent['type'],
  hosts: [],
  counted: true,
  gone: false,
  ...over,
});
type Seed = OverviewRow &
  Pick<CohostDetails, 'hosts' | 'answer'> & {
    memberName: string;
    note: string | null;
    decisionNote: string | null;
    comments: CohostDetails['comments'];
    olderComments: number;
  };
const RAJ = { id: '5252', name: 'Sample Raj' };
const said = (id: number, body: string, by = RAJ, days = -1) => ({
  id: String(id),
  authorId: by.id,
  authorName: by.name,
  body,
  createdAt: at(days),
});
const detailsOf = (s: Seed): CohostDetails => ({
  request: {
    meetupMemberId: `70${s.id}`,
    memberName: s.memberName,
    note: s.note,
    decisionNote: s.decisionNote,
    status: s.status,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  },
  comments: s.comments,
  olderComments: s.olderComments,
  answer: s.answer,
  hosts: s.hosts,
});
const seed = (
  id: string,
  memberName: string,
  over: Partial<Seed> = {},
): Seed => ({
  id,
  memberName,
  status: 'pending',
  leaving: null,
  createdAt: at(-2),
  updatedAt: at(-2),
  event: event('Sample dinner', 10),
  missing: false,
  note: 'Sample note.',
  decisionNote: null,
  comments: [],
  olderComments: 0,
  answer: undefined,
  hosts: [RAJ],
  ...over,
});
const KEN = seed('1', 'Sample Ken', {
  status: 'needs_hand',
  createdAt: at(-4),
  event: event('Sample trail hike', 5),
});
const ANA = seed('2', 'Sample Ana', {
  createdAt: at(-3),
  event: event('Sample dim sum lunch', 9),
});
const VY = seed('3', 'Sample Vy', {
  createdAt: at(-1.1),
  event: event('Sample karaoke night', 12),
  note: 'I would love to help.',
  comments: [
    said(1, 'Can you come early?', { id: '5353', name: 'Sample Lin' }, -0.6),
    said(2, 'Yes, that works.', { id: '703', name: 'Sample Vy' }, -0.4),
  ],
  hosts: [
    { id: '703', name: 'Sample Vy' },
    { id: '5353', name: 'Sample Lin' },
    { id: '5454', name: 'Sample Tom' },
  ],
});
const LEO = seed('4', 'Sample Leo', { status: 'accepted' });
const MAI = seed('5', 'Sample Mai', { status: 'withdrawn', note: null });
const BUSY = [VY, MAI, ANA, LEO, KEN];

const GROUPS: StepGroup[] = [
  {
    attended: 1,
    quizPassed: false,
    isHost: false,
    feedback: 'none',
    people: 41,
  },
  {
    attended: 3,
    quizPassed: false,
    isHost: false,
    feedback: 'none',
    people: 42,
  },
  {
    attended: 3,
    quizPassed: true,
    isHost: false,
    feedback: 'none',
    people: 43,
  },
  {
    attended: 3,
    quizPassed: true,
    isHost: true,
    feedback: 'waiting',
    people: 44,
  },
  { attended: 3, quizPassed: true, isHost: true, feedback: 'done', people: 45 },
];

async function setup(
  options: {
    seeds?: Seed[] | Error;
    leader?: boolean | Error;
    sessionRoles?: StaffRole[];
    flag?: boolean;
    eventsReadAt?: Date | null;
    more?: boolean;
    looking?: number | Error;
    steps?: Error;
    details?: Error;
  } = {},
) {
  const seeds = options.seeds instanceof Error ? [] : (options.seeds ?? BUSY);
  const orThrow = <T>(value: T | Error): T => {
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
  const store = {
    requests: vi.fn(async () => {
      orThrow(options.seeds);
      return {
        now: PAGE_NOW,
        eventsReadAt:
          options.eventsReadAt === null
            ? undefined
            : (options.eventsReadAt ?? at(-0.01)),
        rows: seeds,
        more: options.more ?? false,
      };
    }),
    details: vi.fn(async (ids: string[]) => {
      orThrow(options.details);
      return new Map<string, CohostDetails>(
        seeds
          .filter((s) => ids.includes(s.id))
          .map((s) => [s.id, detailsOf(s)]),
      );
    }),
    lookingForCohost: vi.fn(async () => orThrow(options.looking ?? 0)),
    steps: vi.fn(async (_notThere?: NotTherePairs) => {
      orThrow(options.steps);
      return { groups: GROUPS, asOf: at(-1) };
    }),
  };
  const cohostOverview = vi.fn(async () => store);
  const hostingPathOn = vi.fn(async () => options.flag ?? true);
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    staffRoles: async () => options.sessionRoles ?? ['leadership'],
    hostingPathOn,
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership: async () => orThrow(options.leader ?? true),
          hostingPathOn,
          cohostOverview,
        }),
      }),
  });
  const cookie = await signIn(req);
  return {
    req,
    store,
    cohostOverview,
    get: (path = PAGE) => req.get(path).set('Cookie', cookie),
  };
}

const mainOf = (page: string) => page.slice(page.indexOf('<main'));
const textOf = (page: string) =>
  mainOf(page)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
const namesIn = (page: string) =>
  [
    ...mainOf(page).matchAll(/<h2>\s*<a href="[^"]*"\s*><bdi>([^<]*)<\/bdi>/g),
  ].map((m) => m[1]);

describe('who may see Co-hosting', () => {
  it('signed out: to the sign-in, and nothing is read', async () => {
    const { req, cohostOverview } = await setup();
    const res = await req.get(PAGE);
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/dashboard/login');
    expect(cohostOverview).not.toHaveBeenCalled();
  });

  it.each([
    ['a Moderator', { leader: false, sessionRoles: ['moderator'] }],
    ['an Organizer', { leader: false, sessionRoles: ['organizer'] }],
    ['someone who just lost Leadership', { leader: false }],
    ['anyone while Discord cannot answer', { leader: new Error('down') }],
  ] as [string, Parameters<typeof setup>[0]][])(
    '%s is refused as on New hosts, and nothing is read',
    async (_who, options) => {
      const { get, cohostOverview } = await setup(options);
      const res = await get();
      const newHosts = await get('/dashboard/hosts/new');
      expect(res.status).toBe(403);
      expect(newHosts.status).toBe(403);
      expect(textOf(res.text)).toContain(DENIED);
      expect(textOf(newHosts.text)).toContain(DENIED);
      expect(res.text).not.toContain('Sample ');
      expect(cohostOverview).not.toHaveBeenCalled();
    },
  );

  it('with hosting-path Off it is not found, even for Leadership', async () => {
    const { get, cohostOverview } = await setup({ flag: false });
    const res = await get();
    expect(res.status).toBe(404);
    expect(res.text).not.toContain(`href="${PAGE}"`);
    expect(cohostOverview).not.toHaveBeenCalled();
  });

  it('only Leadership has the menu entry', async () => {
    const link = `href="${PAGE}"`;
    const leader = await setup();
    expect((await leader.get()).text).toContain(link);
    const mod = await setup({ leader: false, sessionRoles: ['moderator'] });
    expect((await mod.get('/dashboard')).text).not.toContain(link);
  });
});

describe('the list', () => {
  it('open requests, the most urgent first, with the rule in words', async () => {
    const { get } = await setup();
    const res = await get();
    expect(res.status).toBe(200);
    expect(namesIn(res.text)).toEqual([
      'Sample Ken',
      'Sample Ana',
      'Sample Vy',
    ]);
    const text = textOf(res.text);
    expect(text).toContain('Open (3)');
    expect(text).toContain('Accepted (1)');
    expect(text).toContain('Closed (1)');
    expect(text).toContain(
      'Changes that did not finish come first, then whoever has waited longest.',
    );
    expect(text).toMatch(/Sample trail hike · Sat, Oct 10 ?, asked 4 days ago/);
    expect(text).toContain('Needs a hand');
    expect(text).toContain('A host has to check it.');
    expect(text).toMatch(/Waiting for Sample Raj ?\./);
  });

  it('names every host who can answer, never the volunteer', async () => {
    const { get } = await setup({ seeds: [VY] });
    expect(textOf((await get()).text)).toMatch(
      /Waiting for Sample Lin or Sample Tom ?\./,
    );
  });

  it('without stored hosts or a stored event it still lists the request', async () => {
    const { get } = await setup({
      seeds: [seed('8', 'Sample Bo', { event: undefined, hosts: [] })],
    });
    const text = textOf((await get()).text);
    expect(text).toContain('Waiting for a host of the event');
    expect(text).toContain('An event the bot has not read yet');
  });

  it('accepted and closed requests on their own tabs', async () => {
    const { get } = await setup({
      seeds: [
        LEO,
        seed('6', 'Sample Gia', {
          status: 'accepted',
          event: event('Sample tea', 2, { gone: true }),
        }),
        MAI,
        seed('7', 'Sample Hal', {
          status: 'needs_hand',
          event: event('Sample walk', -2),
        }),
        seed('9', 'Sample Ivy', { event: event('Sample walk', -2) }),
      ],
    });
    const accepted = await get(`${PAGE}?show=accepted`);
    expect(namesIn(accepted.text)).toEqual(['Sample Leo', 'Sample Gia']);
    expect(textOf(accepted.text)).toContain('The event was cancelled.');
    expect(textOf(accepted.text)).toMatch(/Oct 7 \(cancelled\)/);
    const closed = await get(`${PAGE}?show=closed`);
    expect(namesIn(closed.text).sort()).toEqual([
      'Sample Hal',
      'Sample Ivy',
      'Sample Mai',
    ]);
    const text = textOf(closed.text);
    expect(text).toContain('Withdrawn');
    expect(text).toContain(
      'did not finish before the event started or was cancelled.',
    );
    expect(text).toContain('Nobody answered in time');
    expect(text).not.toContain('Needs a hand');
  });

  it('pages the list and asks only for the rows it shows', async () => {
    const seeds = Array.from({ length: COHOSTING_PAGE_SIZE + 2 }, (_, i) =>
      seed(String(100 + i), `Sample ${i}`, { createdAt: at(-30 + i / 10) }),
    );
    const { get, store } = await setup({ seeds });
    const first = await get();
    expect(namesIn(first.text)).toHaveLength(COHOSTING_PAGE_SIZE);
    expect(store.details.mock.calls[0][0]).toHaveLength(COHOSTING_PAGE_SIZE);
    expect(first.text).toContain(`href="${PAGE}?page=2"`);
    const second = await get(`${PAGE}?page=2`);
    expect(namesIn(second.text)).toEqual(['Sample 25', 'Sample 26']);
    expect(second.text).not.toContain('page=3');
    expect(textOf((await get(`${PAGE}?page=9`)).text)).toContain(
      'Nothing on this page of the list.',
    );
  });

  it('the pages of another list stay in that list', async () => {
    const seeds = Array.from({ length: COHOSTING_PAGE_SIZE + 1 }, (_, i) =>
      seed(String(100 + i), `Sample ${i}`, { status: 'withdrawn' }),
    );
    const { get } = await setup({ seeds });
    const linkTo = (page: string, n: string) =>
      [...mainOf(page).matchAll(/href="([^"]*)"/g)]
        .map((m) => new URL(m[1].replace(/&amp;/g, '&'), 'http://localhost'))
        .filter(
          (u) => u.pathname === PAGE && u.searchParams.get('show') === 'closed',
        )
        .some((u) => (u.searchParams.get('page') ?? '1') === n);
    expect(linkTo((await get(`${PAGE}?show=closed`)).text, '2')).toBe(true);
    const second = (await get(`${PAGE}?show=closed&page=2`)).text;
    expect(namesIn(second)).toHaveLength(1);
    expect(linkTo(second, '1')).toBe(true);
  });

  it('an event that has started is not called over', async () => {
    const { get } = await setup({
      seeds: [
        seed('6', 'Sample Gia', {
          status: 'accepted',
          event: event('Sample tea', -0.02),
        }),
      ],
    });
    const text = textOf((await get(`${PAGE}?show=accepted`)).text);
    expect(text).toContain('The event has started.');
    expect(text).not.toContain('over');
  });

  it("an event the bot can't find is said to be that, and is not waiting", async () => {
    const lost = { event: undefined, missing: true, hosts: [] };
    const { get } = await setup({
      seeds: [
        seed('6', 'Sample Gia', lost),
        seed('7', 'Sample Hal', { ...lost, status: 'needs_hand' }),
        seed('8', 'Sample Ivy', { ...lost, status: 'accepted' }),
      ],
    });
    expect(textOf((await get()).text)).toContain(
      'No request is open right now',
    );
    const closed = textOf((await get(`${PAGE}?show=closed`)).text);
    expect(closed.match(/The bot can't find this event/g)).toHaveLength(2);
    expect(closed).not.toContain('Waiting for');
    expect(closed).not.toContain('or was cancelled');
    const accepted = textOf((await get(`${PAGE}?show=accepted`)).text);
    expect(accepted).toContain("The bot can't find this event");
    expect(accepted).not.toContain('has started');
  });

  it('a change that got stuck, and someone who is leaving, are not "being added"', async () => {
    const { get } = await setup({
      seeds: [
        seed('6', 'Sample Gia', { status: 'accepting', updatedAt: at(-0.01) }),
        seed('7', 'Sample Hal', { status: 'needs_hand', leaving: 'removed' }),
      ],
    });
    const text = textOf((await get()).text);
    expect(text.match(/Did not finish/g)).toHaveLength(2);
    expect(text).toContain('A host can try it again.');
    expect(text).toContain('The volunteer is leaving as a co-host');
    expect(text).not.toContain('Being added');
    expect(text).not.toContain('A host said yes');
  });

  it('days are Pacific days, for the event and for when they asked', async () => {
    const { get } = await setup({
      seeds: [
        seed('6', 'Sample Gia', {
          // Sunday, 11:45 pm; the page is read on Monday at 9:15 am.
          createdAt: new Date('2026-10-05T06:45:00Z'),
          event: event('Sample tea', 5, {
            dateTime: '2026-10-11T06:00:00.000Z',
          }),
        }),
      ],
    });
    expect(textOf((await get()).text)).toMatch(
      /Sat, Oct 10 ?, asked yesterday/,
    );
  });

  it('both links to the request are tall enough to tap', () => {
    expect(STYLE.value).toMatch(
      /\.rq h2 a,\.rq p>a\{[^}]*display:inline-flex[^}]*min-height:var\(--tap\)/,
    );
  });

  it('says when older requests are left out', async () => {
    const { get } = await setup({ more: true });
    expect(textOf((await get()).text)).toContain('Only the newest 5000');
  });

  it('escapes names and titles', async () => {
    const { get } = await setup({
      seeds: [
        seed('1', HOSTILE, {
          event: event(HOSTILE, 5),
          hosts: [{ id: '1', name: HOSTILE }],
        }),
      ],
    });
    const { text } = await get();
    expect(text).not.toContain('<script>alert(1)');
    expect(text).not.toContain('<img src=x');
  });
});

const foldsIn = (page: string) =>
  mainOf(page).match(
    /<details class="ui-collapsible"[^>]*>[\s\S]*?<\/details>(?=\s*<\/div>)/g,
  ) ?? [];
const bodiesIn = (part: string) =>
  [...part.matchAll(/<p class="desc-text"><bdi>([\s\S]*?)<\/bdi><\/p>/g)].map(
    (m) => m[1],
  );

describe('the messages', () => {
  it('open in place, closed at first, oldest first, with who and when', async () => {
    const { get } = await setup({ seeds: [VY] });
    const [fold] = foldsIn((await get()).text);
    expect(fold).toMatch(/^<details class="ui-collapsible">/);
    expect(textOf(`<main>${fold}`)).toMatch(/^ ?Messages \(3\) with Sample Vy/);
    expect(bodiesIn(fold)).toEqual([
      'I would love to help.',
      'Can you come early?',
      'Yes, that works.',
    ]);
    expect(textOf(`<main>${fold}`)).toMatch(
      /Sample Vy Volunteer .* Sample Lin [A-Z][a-z]{2}, Oct/,
    );
    expect(fold).toContain('href="/host/path/cohost/request?id=3"');
  });

  it('are the same, word for word, as on the request page', async () => {
    const lin = { id: '5252', name: 'Sample Lin' };
    const comments = Array.from({ length: 5 }, (_, i) =>
      said(i + 1, `Message ${i + 1}.`, lin, -1 + i / 10),
    );
    const answer = { by: lin.id, at: at(-0.2) };
    const over = {
      status: 'accepted' as const,
      note: 'Hello',
      decisionNote: 'Glad to have you.',
      createdAt: at(-2),
      updatedAt: at(-0.1),
    };
    const host = await cohostApp({
      who: HOST_ME,
      events: [mine({ hosts: [{ id: ME, name: 'Sample Me' }, lin] })],
      requests: [cohostRequest({ ...over, meetupMemberId: '707' })],
    });
    host.answers.set('7', answer);
    host.thread.push(...comments.map((c) => ({ ...c, requestId: '7' })));
    const theirs = (await host.get('/path/cohost/request?id=7')).text;
    const thread = /<details class="earlier">[\s\S]*?(?=<form)/.exec(theirs);
    const { get } = await setup({
      seeds: [
        seed('7', 'Sample Ann', {
          ...over,
          comments,
          answer,
          hosts: [lin],
        }),
      ],
    });
    const [fold] = foldsIn((await get(`${PAGE}?show=accepted`)).text);
    const squashed = (part: string) => part.replace(/\s+/g, ' ').trim();
    expect(bodiesIn(thread?.[0] ?? '')).toHaveLength(7);
    expect(squashed(fold)).toContain(squashed(thread?.[0] ?? 'missing'));
  });

  it('the answer note counts as a message', async () => {
    const { get } = await setup({
      seeds: [
        seed('7', 'Sample Ann', { status: 'declined', decisionNote: 'Sorry' }),
      ],
    });
    const [fold] = foldsIn((await get(`${PAGE}?show=closed`)).text);
    expect(textOf(`<main>${fold}`)).toContain('Messages (2)');
    expect(bodiesIn(fold)).toHaveLength(2);
  });

  it('past events: whoever answered is not named, as on the request page', async () => {
    const { get } = await setup({
      seeds: [
        seed('7', 'Sample Ann', {
          status: 'accepted',
          event: event('Sample walk', -2),
          decisionNote: 'Yes',
          answer: { by: RAJ.id, at: at(-3) },
        }),
      ],
    });
    const [fold] = foldsIn((await get(`${PAGE}?show=accepted`)).text);
    expect(fold).toContain('A host');
    expect(fold).not.toContain('Sample Raj');
  });

  it('a very long thread says how many comments are only on the request page', async () => {
    const { get } = await setup({
      seeds: [
        seed('7', 'Sample Ann', {
          comments: [said(9, 'Hi')],
          olderComments: 8,
        }),
      ],
    });
    const [fold] = foldsIn((await get()).text);
    const text = textOf(`<main>${fold}`);
    expect(text).toContain('Messages (10)');
    expect(text).toContain('8 older comments are not shown here.');
  });

  it('are escaped', async () => {
    const { get } = await setup({
      seeds: [
        seed('1', 'Sample Ann', {
          note: HOSTILE,
          decisionNote: HOSTILE,
          comments: [said(1, HOSTILE, { id: '9', name: HOSTILE })],
        }),
      ],
    });
    const { text } = await get();
    expect(text).not.toContain('<script>alert(1)');
    expect(text).not.toContain('<img src=x');
    expect(text.match(/&lt;script&gt;alert\(1\)/g)?.length).toBe(4);
  });

  it('no message, no fold: the name is the link', async () => {
    const { get } = await setup({ seeds: [MAI] });
    const { text } = await get(`${PAGE}?show=closed`);
    expect(foldsIn(text)).toEqual([]);
    expect(text).toContain('href="/host/path/cohost/request?id=5"');
  });
});

describe('reading only', () => {
  it('no form, nothing that writes, and nothing kept by a browser', async () => {
    const { get, store } = await setup();
    const { text, headers } = await get();
    const main = mainOf(text);
    expect(main).not.toContain('<form');
    expect(main).not.toContain('<button');
    expect(main).not.toContain('<textarea');
    expect(headers['cache-control']).toBe('no-store');
    // The page has no way to reach anything that writes.
    expect(Object.keys(store).sort()).toEqual([
      'details',
      'lookingForCohost',
      'requests',
      'steps',
    ]);
  });

  it('says where leadership comments', async () => {
    const { get } = await setup();
    expect(textOf((await get()).text)).toContain(
      "Leadership can read the messages here, and comment on the request's own page.",
    );
  });
});

describe('quiet, and when something cannot be read', () => {
  it.each([
    [0, '0 coming events are looking'],
    [1, '1 coming event is looking'],
    [2, '2 coming events are looking'],
  ])('nothing open, %i events looking', async (looking, words) => {
    const { get } = await setup({ seeds: [MAI], looking });
    const text = textOf((await get()).text);
    expect(text).toContain('No request is open right now.');
    expect(text).toContain(words);
    expect(text).toContain('Closed (1)');
  });

  it('events looking for a co-host unread: no number is made up', async () => {
    const { get } = await setup({ seeds: [], looking: new Error('down') });
    const text = textOf((await get()).text);
    expect(text).toContain('No request is open right now.');
    expect(text).not.toContain('looking for a co-host');
  });

  it.each(['seeds', 'details'] as const)(
    'a failed %s read is a 503 that never says it is quiet',
    async (what) => {
      const { get } = await setup({ [what]: new Error('down') });
      const res = await get();
      expect(res.status).toBe(503);
      const text = textOf(res.text);
      expect(text).toContain(UNREADABLE);
      expect(text).toContain('This does not mean that nobody is waiting.');
      expect(text).not.toContain('No request is open');
      expect(mainOf(res.text)).not.toContain('dumpling');
    },
  );

  it('the steps are counted without who was marked a no-show on our site', async () => {
    const { get, store } = await setup();
    await get();
    expect(store.steps).toHaveBeenLastCalledWith(undefined);
    vi.mocked(notThereOrNone).mockResolvedValueOnce(
      new NotThere([
        { eventId: 'e1', memberId: '1001', onList: true, storedCount: 3 },
      ]),
    );
    await get();
    expect(store.steps).toHaveBeenLastCalledWith({
      eventIds: ['e1'],
      memberIds: ['1001'],
    });
  });

  it('a failed step count leaves the list standing', async () => {
    const { get } = await setup({ steps: new Error('down') });
    const res = await get();
    expect(res.status).toBe(200);
    expect(namesIn(res.text)).toHaveLength(3);
    expect(textOf(res.text)).toContain(
      "How many people are at each step can't be read right now.",
    );
    expect(res.text).not.toContain('step-counts">');
  });

  it('says when the events were last read, if that is a while ago or never', async () => {
    const fresh = await setup();
    expect(textOf((await fresh.get()).text)).not.toContain('last read');
    const old = await setup({ eventsReadAt: at(-1) });
    expect(textOf((await old.get()).text)).toContain(
      'last read from Meetup on Oct 4, 2026 9:15 AM',
    );
    expect(EVENTS_STALE_MS).toBe(3 * 60 * 60 * 1000);
    const minute = 1 / 24 / 60;
    const almost = await setup({ eventsReadAt: at(-(3 * 60 - 1) * minute) });
    expect(textOf((await almost.get()).text)).not.toContain('last read');
    const justOver = await setup({ eventsReadAt: at(-(3 * 60 + 1) * minute) });
    expect(textOf((await justOver.get()).text)).toContain('last read');
    const never = await setup({ eventsReadAt: null });
    expect(textOf((await never.get()).text)).toContain(
      'have not been read from Meetup yet',
    );
  });
});

describe('people at each step', () => {
  it('five steps with their counts, and the way to New hosts', async () => {
    const { get } = await setup();
    const { text } = await get();
    const steps = [
      ...text.matchAll(/<b>(\d+)<\/b\s*><strong>([^<]+)<\/strong/g),
    ].map((m) => [Number(m[1]), m[2]]);
    expect(steps).toEqual([
      [41, 'Attend 3 events'],
      [42, 'Guide and quiz'],
      [43, 'Co-host an event'],
      [44, 'Co-host feedback'],
      [45, 'Their own event'],
    ]);
    expect(mainOf(text)).toContain('href="/dashboard/hosts/new"');
  });
});
