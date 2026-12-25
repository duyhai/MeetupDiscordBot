import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HostRecord,
  HostedWith,
  NewHosts,
  isNewHost,
} from '../../../src/lib/hostingPath/newHost.js';
import type {
  FeedbackAsk,
  PostgresFeedbackRepository,
} from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import type { StaffRole } from '../../../src/lib/hosts/eligibility.js';
import { EventRequest } from '../../../src/lib/repositories/postgresEventRequestRepository.js';
import { html } from '../../../src/web/html.js';
import { COUNT_READ_LIMIT } from '../../../src/web/menuCounts.js';
import { layout } from '../../../src/web/pages.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { HOST_REQUEST_RESULT_MESSAGES } from '../../../src/web/routes/hostRequests.js';
import {
  NEW_HOSTS_DAYS,
  newHostRows,
  requestsFromNewHosts,
} from '../../../src/web/routes/newHosts.js';
import { memoryFeedbackStore } from '../../lib/hostingPath/feedbackFakes.js';
import {
  Client,
  ORIGIN,
  USER,
  closeServers,
  makeApp,
  signIn,
} from '../dashboardHarness.js';
import {
  PAGE_NOW,
  eventRequestRow,
  fakeEventRequests,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeServers();
});

const PAGE = '/dashboard/hosts/new';
const ASK = '/dashboard/hosts/feedback/ask';
const DENIED = 'Only the 1.5 Leadership Team can see this page.';
const UNREADABLE = "The New hosts list can't be read right now.";
const HOSTILE = '<script>alert(1)</script>"><img src=x>';
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(PAGE_NOW.getTime() - days * DAY);

// Made-up people: the New hosts (Ben, Gil, Cam, Ann) and the hosts they
// co-hosted with (Dee, Fay, Hoa).
const BEN = '4242';
const GIL = '8181';
const CAM = '9191';
const ANN = '3131';
const DEE = '5151';
const FAY = '6161';
const HOA = '7171';
/** The leader looking at the page. */
const LEE = '1010';
const NAMES = new Map([
  [BEN, 'Sample Ben'],
  [GIL, 'Sample Gil'],
  [CAM, 'Sample Cam'],
  [ANN, 'Sample Ann'],
  [DEE, 'Sample Dee'],
  [FAY, 'Sample Fay'],
  [HOA, 'Sample Hoa'],
]);

const event = (
  eventId: string,
  title: string,
  daysAgo: number,
  hostIds: string[],
): HostedWith => ({
  eventId,
  title,
  dateTime: ago(daysAgo).toISOString(),
  hostIds,
});
const noodle = event('900', 'Sample noodle night', 3, [BEN, DEE, FAY]);
const trivia = event('800', 'Sample trivia night', 20, [BEN, HOA]);
const karaoke = event('700', 'Sample karaoke', 10, [GIL, HOA]);
const tea = event('600', 'Sample tea tasting', 6, [CAM, DEE]);
const swap = event('500', 'Sample book swap', 100, [ANN, FAY]);
// The experienced hosts have each hosted alone.
const solo = [DEE, FAY, HOA].map((id, i) =>
  event(`10${i}`, 'Sample solo night', 200 + i, [id]),
);
const EVENTS = [noodle, tea, karaoke, trivia, swap];

const recordsOf = (all: HostedWith[], ids: string[]) =>
  new Map<string, HostRecord>(
    ids.map((id) => {
      const hosted = all.filter((e) => e.hostIds.includes(id));
      return [id, { newHost: isNewHost(id, hosted), hosted }];
    }),
  );

const ask = (
  about: string,
  of: HostedWith,
  asked: string,
  over: Partial<FeedbackAsk> = {},
): Partial<FeedbackAsk> => ({
  eventId: of.eventId,
  eventTitle: of.title,
  eventAt: new Date(of.dateTime),
  aboutId: about,
  askedId: asked,
  toldAt: ago(5),
  closesAt: new Date(PAGE_NOW.getTime() + 8 * DAY),
  ...over,
});
const answered = (
  about: string,
  of: HostedWith,
  asked: string,
  over: Partial<FeedbackAsk> = {},
) =>
  ask(about, of, asked, {
    answer: 'yes',
    answeredAt: ago(2),
    version: 2,
    ...over,
  });

const ASKS = [
  answered(BEN, noodle, FAY, { privateNote: 'Ran check-in alone.' }),
  answered(BEN, noodle, DEE, {
    answer: 'support',
    privateNote: 'New to the list.',
    sharedNote: 'Thanks for greeting everyone!',
    sharedAt: ago(2),
  }),
  answered(BEN, trivia, HOA, {
    answer: 'not-yet',
    answeredAt: ago(19),
    privateNote: 'Came late.',
  }),
  answered(GIL, karaoke, HOA, {
    answer: 'not-yet',
    answeredAt: ago(9),
    privateNote: 'Left early.',
  }),
  ask(CAM, tea, DEE),
];

async function tokenOf(req: Client, cookie: string): Promise<string> {
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const match = /name="_csrf" value="([^"]+)"/.exec(home.text);
  if (!match) {
    throw new Error('home page has no CSRF field');
  }
  return match[1];
}

async function setup(
  options: {
    leader?: boolean | Error;
    /** Every past event (the snapshot); the page asks for the recent ones. */
    events?: HostedWith[] | Error;
    /** 'off': the feature is off. An Error: the records cannot be read. */
    newHosts?: 'off' | Error;
    feedback?: Partial<FeedbackAsk>[] | Error;
    rows?: EventRequest[] | Error;
    /** The viewer's own Meetup id; null: none linked. */
    viewerMeetupId?: string | null | Error;
    names?: Map<string, string>;
    /** The read of this week's answers fails. */
    newAnswers?: Error;
    /** The roles kept in the viewer's session; left out: leadership. */
    sessionRoles?: StaffRole[];
    /** false: hosting-path is Off. */
    flag?: boolean;
    /** Records the reader hands back whoever was asked for. */
    alwaysRecords?: string[];
  } = {},
) {
  const all =
    options.events instanceof Error
      ? []
      : (options.events ?? [...EVENTS, ...solo]);
  const isLeadership = vi.fn<(id: string) => Promise<boolean>>(async () => {
    if (options.leader instanceof Error) {
      throw options.leader;
    }
    return options.leader ?? true;
  });
  const recentEvents = vi.fn(async (since: Date) => {
    if (options.events instanceof Error) {
      throw options.events;
    }
    return all.filter((e) => new Date(e.dateTime) >= since);
  });
  const newHosts = vi.fn(
    async (ids: string[]): Promise<NewHosts | undefined> => {
      if (options.newHosts instanceof Error) {
        throw options.newHosts;
      }
      if (options.newHosts === 'off') {
        return undefined;
      }
      return {
        records: recordsOf(all, [...ids, ...(options.alwaysRecords ?? [])]),
        names: options.names ?? NAMES,
        asOf: ago(1),
      };
    },
  );
  const memory = memoryFeedbackStore(
    ago(30),
    options.feedback instanceof Error ? [] : (options.feedback ?? ASKS),
  );
  const feedback = vi.fn(
    async (): Promise<
      Pick<PostgresFeedbackRepository, 'about' | 'add' | 'askAgain'>
    > => {
      if (options.feedback instanceof Error) {
        throw options.feedback;
      }
      return memory.store;
    },
  );
  const store = fakeEventRequests(
    options.rows instanceof Error ? [] : (options.rows ?? []),
  );
  const eventRequests = vi.fn(async () => {
    if (options.rows instanceof Error) {
      throw options.rows;
    }
    return store;
  });
  const viewerMeetupId = vi.fn(async (_discordUserId: string) => {
    if (options.viewerMeetupId instanceof Error) {
      throw options.viewerMeetupId;
    }
    if (options.viewerMeetupId === null) {
      return undefined;
    }
    return options.viewerMeetupId ?? LEE;
  });
  const hostingPathOn = vi.fn(async () => options.flag ?? true);
  const newAnswers = vi.fn(async (since: Date) => {
    if (options.newAnswers instanceof Error) {
      throw options.newAnswers;
    }
    return memory.store.answeredSince(since);
  });
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    staffRoles: async () => options.sessionRoles ?? ['leadership'],
    hostingPathOn,
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership,
          eventRequests,
          recentEvents,
          newHosts,
          feedback,
          viewerMeetupId,
          hostingPathOn,
          newAnswers,
        }),
      }),
  });
  const cookie = await signIn(req);
  const token = await tokenOf(req, cookie);
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  const post = (path: string, body: Record<string, string> = {}) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token, ...body });
  return {
    get,
    post,
    recentEvents,
    newHosts,
    feedback,
    eventRequests,
    store,
    viewerMeetupId,
    hostingPathOn,
    newAnswers,
    asks: memory.rows,
  };
}

/** The page as text: tags out, whitespace collapsed. */
const textOf = (page: string) =>
  page
    .slice(page.indexOf('<main'))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
/** One person's part of the page, by their name. */
const personOf = (page: string, name: string) => {
  const parts = page.split('class="nh-person"');
  const part = parts.find((p) => p.includes(`${name}</bdi>`));
  return part === undefined ? undefined : textOf(`<main>${part}`);
};

describe('newHostRows', () => {
  const records = recordsOf([...EVENTS, ...solo], [BEN, GIL, DEE, HOA]);
  const asks = memoryFeedbackStore(ago(30), ASKS).rows;

  it('lists each New host once, latest event first, with what was asked about them', () => {
    const rows = newHostRows(EVENTS, records, asks);
    expect(rows.map((r) => r.memberId)).toEqual([BEN, GIL]);
    expect(rows[0].latest).toEqual(noodle);
    expect(rows[0].asks).toHaveLength(3);
    expect(rows[0].asks.every((a) => a.aboutId === BEN)).toBe(true);
    expect(rows[1].asks.map((a) => a.askedId)).toEqual([HOA]);
  });

  it('leaves out an experienced host, an event with one host, and one that does not count', () => {
    const rows = newHostRows(
      [
        event('1', 'Sample walk', 2, [ANN]),
        event('2', 'CANCELED: Sample walk', 2, [CAM, DEE]),
        noodle,
      ],
      recordsOf([noodle, ...solo], [BEN, CAM, ANN, DEE, FAY]),
      [],
    );
    expect(rows.map((r) => r.memberId)).toEqual([BEN]);
  });

  it('is empty with no events', () => {
    expect(newHostRows([], records, asks)).toEqual([]);
  });
});

describe('requestsFromNewHosts', () => {
  it('names the waiting requests whose host is a New host', () => {
    const records = recordsOf([...EVENTS, ...solo], [BEN, DEE]);
    const pending = [
      eventRequestRow({ id: '1', meetupMemberId: BEN }),
      eventRequestRow({ id: '2', meetupMemberId: DEE }),
      // No record for them: never "New host" from a missing read.
      eventRequestRow({ id: '3', meetupMemberId: GIL }),
    ];
    expect([...requestsFromNewHosts(pending, records)]).toEqual(['1']);
  });
});

describe('the New hosts page', () => {
  it('lists each New host once, with all their answers, newest first', async () => {
    const { get, recentEvents } = await setup();
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    const text = textOf(res.text);
    expect(text).toContain('New hosts');
    expect(text).toContain(
      'People who have co-hosted fewer than 3 events, and none on their own',
    );
    expect(text).toContain('What their co-hosts said');
    // Each person once, by their latest event: Ben (3 days), Cam (6), Gil (10), Ann (100).
    expect(res.text.match(/class="nh-person"/g)).toHaveLength(4);
    const people = res.text
      .split('class="nh-person"')
      .slice(1)
      .map((part) => /<bdi>(Sample \w+)<\/bdi>/.exec(part)?.[1]);
    expect(people).toEqual([
      'Sample Ben',
      'Sample Cam',
      'Sample Gil',
      'Sample Ann',
    ]);

    const ben = personOf(res.text, 'Sample Ben') ?? '';
    expect(ben).toContain('Co-hosted 2 events');
    // Newest event first, and every answer with who said it.
    expect(ben.indexOf('Sample noodle night')).toBeLessThan(
      ben.indexOf('Sample trivia night'),
    );
    expect(ben).toContain('Yes Sample Fay');
    expect(ben).toContain('Ran check-in alone.');
    expect(ben).toContain('With some support Sample Dee');
    expect(ben).toContain('Note to them: Thanks for greeting everyone!');
    expect(ben).toContain('Not yet Sample Hoa');
    expect(ben).toContain('Came late.');
    expect(personOf(res.text, 'Sample Gil')).toContain('Co-hosted 1 event ');
    expect(personOf(res.text, 'Sample Cam')).toContain('No answer yet');
    expect(personOf(res.text, 'Sample Ann')).toContain('Not asked');

    // The last 180 days only.
    expect(NEW_HOSTS_DAYS).toBe(180);
    expect(recentEvents).toHaveBeenCalledWith(ago(180));
  });

  it('leaves out someone whose co-hosted events are all older than 180 days', async () => {
    const { get } = await setup({
      events: [event('400', 'Sample picnic', 181, [ANN, FAY]), noodle, ...solo],
      feedback: [],
    });
    const { text } = await get(PAGE);
    expect(text).toContain('Sample Ben');
    expect(text).not.toContain('Sample Ann');
    expect(text).not.toContain('Sample picnic');
  });

  it('drops someone once they hosted alone', async () => {
    const { get } = await setup({
      events: [...EVENTS, ...solo, event('750', 'Sample walk', 1, [GIL])],
    });
    const res = await get(PAGE);
    expect(res.text.match(/class="nh-person"/g)).toHaveLength(3);
    expect(personOf(res.text, 'Sample Gil')).toBeUndefined();
    expect(res.text).not.toContain('Left early.');
    expect(textOf(res.text)).toContain('All (3)');
  });

  it('filters by the latest answer', async () => {
    const { get } = await setup();
    const all = textOf((await get(PAGE)).text);
    expect(all).toContain('All (4)');
    expect(all).toContain('Not yet (1)');
    expect(all).toContain('No answer (2)');

    // Ben's "Not yet" is older than his "Yes": only Gil's latest is "Not yet".
    const notYet = await get(`${PAGE}?show=not-yet`);
    expect(notYet.text.match(/class="nh-person"/g)).toHaveLength(1);
    expect(personOf(notYet.text, 'Sample Gil')).toContain('Left early.');
    expect(notYet.text).toMatch(/aria-current="page"\s*><strong>Not yet \(1\)/);

    // Nobody has answered about them: still waiting, or never asked.
    const none = await get(`${PAGE}?show=no-answer`);
    expect(none.text.match(/class="nh-person"/g)).toHaveLength(2);
    expect(personOf(none.text, 'Sample Cam')).toBeDefined();
    expect(personOf(none.text, 'Sample Ann')).toBeDefined();

    // Anything else is the whole list.
    const odd = await get(`${PAGE}?show=${encodeURIComponent(HOSTILE)}`);
    expect(odd.text.match(/class="nh-person"/g)).toHaveLength(4);
    expect(odd.text).not.toContain('<script>alert');
  });

  it('says so when a filter has nobody, and when nobody is a New host', async () => {
    const one = await setup({ events: [noodle, ...solo], feedback: [] });
    expect(textOf((await one.get(`${PAGE}?show=not-yet`)).text)).toContain(
      'Nobody here right now.',
    );
    const none = await setup({ events: solo, feedback: [] });
    const res = await none.get(PAGE);
    expect(res.status).toBe(200);
    expect(textOf(res.text)).toContain(
      'No New host has co-hosted in the last 180 days.',
    );
  });

  it.each([
    ['a moderator', false],
    ['someone whose role cannot be checked', new Error('discord down')],
  ])('gives %s 403 and no names, and reads nothing', async (_who, leader) => {
    const {
      get,
      recentEvents,
      newHosts,
      feedback,
      eventRequests,
      viewerMeetupId,
      newAnswers,
    } = await setup({ leader });
    for (const path of [PAGE, `${PAGE}?show=not-yet`]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await get(path);
      expect(res.status).toBe(403);
      expect(res.text).toContain(DENIED);
      expect(res.text).not.toMatch(/Sample (Ben|Gil|Cam|Ann|Dee|Fay|Hoa)/);
      expect(res.text).not.toMatch(/noodle|Ran check-in|Not yet|co-hosts said/);
    }
    [
      recentEvents,
      newHosts,
      feedback,
      eventRequests,
      viewerMeetupId,
      newAnswers,
    ].forEach((read) => expect(read).not.toHaveBeenCalled());
  });

  it.each([
    ['the snapshot', { events: new Error('snapshot down') }],
    ['the hosting records', { newHosts: new Error('snapshot stale') }],
    ["the viewer's own id", { viewerMeetupId: new Error('db down') }],
    ['the requests they sent before', { rows: new Error('db down') }],
  ])("says the list can't be read when %s fails", async (_what, options) => {
    const { get } = await setup(options);
    const res = await get(PAGE);
    expect(res.status).toBe(503);
    expect(res.text).toContain(UNREADABLE);
    // Never "nobody", and nobody's name.
    expect(res.text).not.toContain('Nobody');
    expect(res.text).not.toMatch(/All \(\d/);
    expect(res.text).not.toMatch(/Sample (Ben|Gil|Cam|Ann)/);
  });

  it('says feedback can\'t be read when the store fails, and never "Not asked"', async () => {
    const { get } = await setup({ feedback: new Error('db down') });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    const text = textOf(res.text);
    expect(text).toContain("Feedback can't be read right now.");
    expect(res.text.match(/class="nh-person"/g)).toHaveLength(4);
    expect(text).not.toMatch(/Not asked|No answer yet|Ask for feedback/);
    // The filters need the answers: no counts and no lists from a failed read.
    expect(text).toContain('All (4)');
    expect(text).not.toMatch(/Not yet \(|No answer \(/);
    for (const show of ['no-answer', 'not-yet']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const filtered = await get(`${PAGE}?show=${show}`);
      expect(filtered.text.match(/class="nh-person"/g)).toHaveLength(4);
      expect(filtered.text).not.toContain('Nobody here right now.');
      expect(filtered.text).not.toContain('aria-current="page"><strong>Not');
    }
  });

  it('is a 404 with the flag Off', async () => {
    const { get, feedback } = await setup({ newHosts: 'off' });
    const res = await get(PAGE);
    expect(res.status).toBe(404);
    expect(res.text).not.toMatch(/Sample (Ben|Gil|Cam|Ann)/);
    expect(feedback).not.toHaveBeenCalled();
  });

  it.each([
    ['a leader', true],
    ['a moderator', false],
    ['someone whose role cannot be checked', new Error('discord down')],
  ])(
    'asks the flag first: Off is a 404 for %s, with no other read, even when the reads would fail',
    async (_who, leader) => {
      const made = await setup({
        flag: false,
        leader,
        events: new Error('snapshot down'),
        viewerMeetupId: new Error('db down'),
      });
      for (const path of [PAGE, `${PAGE}?show=not-yet`]) {
        // eslint-disable-next-line no-await-in-loop -- in order
        const res = await made.get(path);
        expect(res.status).toBe(404);
        expect(res.text).not.toContain(DENIED);
        expect(res.text).not.toContain(UNREADABLE);
      }
      const asked = await made.post(ASK, {
        event: tea.eventId,
        about: CAM,
        asked: DEE,
        from: 'new-hosts',
      });
      expect(asked.status).toBe(404);
      expect(made.hostingPathOn).toHaveBeenCalled();
      [
        made.recentEvents,
        made.newHosts,
        made.feedback,
        made.eventRequests,
        made.viewerMeetupId,
        made.newAnswers,
      ].forEach((read) => expect(read).not.toHaveBeenCalled());
    },
  );

  it('shows a leader with no linked Meetup account no list, and reads nothing about anyone', async () => {
    const made = await setup({ viewerMeetupId: null });
    for (const path of [PAGE, `${PAGE}?show=no-answer`]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await made.get(path);
      expect(res.status).toBe(200);
      expect(textOf(res.text)).toContain(
        'Link your Meetup account to see this page.',
      );
      // How: in Discord, which needs no hosted event, and a way out.
      expect(textOf(res.text)).toContain(
        'Press Link Meetup Account in our Discord server, then reload this page. ' +
          'If your Meetup account is linked to another Discord account, sign in with that one or ask the mods.',
      );
      expect(textOf(res.text)).not.toContain('Sign in to the Host dashboard');
      expect(res.text).not.toContain('class="nh-person"');
      expect(res.text).not.toMatch(/Sample (Ben|Gil|Cam|Ann|Dee|Fay|Hoa)/);
      expect(res.text).not.toMatch(/All \(|co-hosts said/);
    }
    [
      made.recentEvents,
      made.newHosts,
      made.feedback,
      made.store.listByStatus,
      made.newAnswers,
    ].forEach((read) => expect(read).not.toHaveBeenCalled());
  });

  it('leaves the viewer out of what it asks the records for', async () => {
    const { get, newHosts } = await setup({ viewerMeetupId: BEN });
    await get(PAGE);
    expect(newHosts).toHaveBeenCalledTimes(1);
    expect(newHosts.mock.calls[0][0]).not.toContain(BEN);
    expect(newHosts.mock.calls[0][0]).toContain(GIL);
  });

  /** Linked to Lee now; once sent a request as `was`, with this Discord account. */
  const sentAs = (was: string) => [
    eventRequestRow({
      status: 'denied',
      meetupMemberId: was,
      discordUserId: USER.id,
    }),
  ];

  it('leaves out a viewer who has since linked another Meetup account', async () => {
    const { get, newHosts, feedback } = await setup({
      rows: sentAs(BEN),
      alwaysRecords: [BEN],
    });
    const spied = vi.spyOn(await feedback(), 'about');
    const { text } = await get(PAGE);
    expect(newHosts.mock.calls[0][0]).not.toContain(BEN);
    spied.mock.calls.forEach(([ids]) => expect(ids).not.toContain(BEN));
    expect(personOf(text, 'Sample Ben')).toBeUndefined();
    expect(text).not.toContain('Ran check-in alone.');
    expect(personOf(text, 'Sample Gil')).toBeDefined();
    expect(textOf(text)).toContain('All (3)');
  });

  it('leaves the viewer off the list even when a record for them comes back', async () => {
    const { get, feedback } = await setup({
      viewerMeetupId: BEN,
      alwaysRecords: [BEN],
    });
    const about = vi.spyOn(await feedback(), 'about');
    const res = await get(PAGE);
    expect(res.text.match(/class="nh-person"/g)).toHaveLength(3);
    expect(personOf(res.text, 'Sample Ben')).toBeUndefined();
    expect(res.text).not.toContain('Ran check-in alone.');
    about.mock.calls.forEach(([ids]) => expect(ids).not.toContain(BEN));
  });

  it('shows a notice only for a code this page can come back with', async () => {
    const { get } = await setup();
    const own = await get(`${PAGE}?result=feedback-too-soon`);
    expect(own.text).toContain('They were already asked today.');
    const refused = await get(`${PAGE}?result=not-leadership`);
    expect(refused.text).toContain('class="note attn"');
    // The queue's own codes say nothing here.
    for (const [code, words] of [
      [
        'leadership-unavailable',
        HOST_REQUEST_RESULT_MESSAGES['leadership-unavailable'],
      ],
      ['invalid', HOST_REQUEST_RESULT_MESSAGES.invalid],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const shown = await get(`${PAGE}?result=${code}`);
      expect(textOf(shown.text)).toContain(words.slice(0, 30));
    }
    for (const code of ['published', 'denied', 'resolved', 'nonsense']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const other = await get(`${PAGE}?result=${code}`);
      expect(other.status).toBe(200);
      expect(other.text).not.toMatch(/class="note (info|attn)"/);
    }
  });

  it('never lists the viewer, or reads what was said about them', async () => {
    const { get, feedback, asks } = await setup({ viewerMeetupId: BEN });
    const about = vi.spyOn(await feedback(), 'about');
    const res = await get(PAGE);
    expect(res.text.match(/class="nh-person"/g)).toHaveLength(3);
    expect(res.text).not.toContain('Ran check-in alone.');
    expect(res.text).not.toContain('Came late.');
    expect(asks.some((a) => a.aboutId === BEN)).toBe(true);
    about.mock.calls.forEach(([ids]) => expect(ids).not.toContain(BEN));
  });

  it('links to a waiting request, and says when there is none', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({ id: '11', meetupMemberId: BEN, status: 'pending' }),
        eventRequestRow({ id: '12', meetupMemberId: GIL, status: 'published' }),
      ],
    });
    const res = await get(PAGE);
    const ben =
      res.text
        .split('class="nh-person"')
        .find((p) => p.includes('Sample Ben</bdi>')) ?? '';
    expect(ben).toMatch(
      /<a\s+href="\/dashboard\/hosts\/requests#request-11"\s*>See their request<\/a/,
    );
    expect(personOf(res.text, 'Sample Gil')).toContain('No request waiting');
    expect(personOf(res.text, 'Sample Gil')).not.toContain('See their request');
  });

  it("shows nobody when the viewer's earlier requests cannot be read in time", async () => {
    const { get, store, newHosts, feedback, newAnswers } = await setup();
    store.meetupIdsOf.mockRejectedValue(
      Object.assign(new Error('statement timeout'), { code: '57014' }),
    );
    const res = await get(PAGE);
    expect(store.meetupIdsOf).toHaveBeenCalledWith(USER.id, COUNT_READ_LIMIT);
    expect(res.status).toBe(503);
    expect(textOf(res.text)).toContain(
      "The New hosts list can't be read right now. Try again in a few minutes.",
    );
    expect(res.text).not.toMatch(/nh-person|Sample Ben|Sample Gil/);
    expect(newHosts).not.toHaveBeenCalled();
    expect(feedback).not.toHaveBeenCalled();
    expect(newAnswers).not.toHaveBeenCalled();
  });

  it('says nothing about requests when they cannot be read', async () => {
    const { get, store } = await setup();
    store.listByStatus.mockRejectedValue(new Error('db down'));
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(res.text.match(/class="nh-person"/g)).toHaveLength(4);
    expect(res.text).not.toMatch(/See their request|No request waiting/);
  });

  it('escapes names, titles and notes', async () => {
    const { get } = await setup({
      events: [event('900', HOSTILE, 3, [BEN, DEE]), ...solo],
      names: new Map([
        [BEN, HOSTILE],
        [DEE, HOSTILE],
      ]),
      feedback: [
        answered(BEN, noodle, DEE, {
          eventTitle: HOSTILE,
          privateNote: HOSTILE,
          sharedNote: HOSTILE,
        }),
      ],
    });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<script>alert');
    expect(res.text).not.toContain('<img src=x>');
  });

  it('is in the nav after Requests', async () => {
    const { get } = await setup();
    const { text } = await get(PAGE);
    const requests = text.indexOf('href="/dashboard/hosts/requests"');
    const page = text.indexOf('href="/dashboard/hosts/new"');
    const promotion = text.indexOf('href="/dashboard/hosts/promotion"');
    expect(requests).toBeGreaterThan(-1);
    expect(page).toBeGreaterThan(requests);
    expect(promotion).toBeGreaterThan(page);
    expect(text).toMatch(
      /href="\/dashboard\/hosts\/new"[^>]*aria-current="page"/,
    );
  });
});

describe('answered this week, no longer a New host', () => {
  const TITLE = 'Answered this week, no longer a New host';
  // Pat co-hosted three events; Sol went on to host alone. Neither is a
  // New host now, and each got an answer this week.
  const PAT = '2020';
  const SOL = '2121';
  const pat = [
    event('310', 'Sample ramen run', 4, [PAT, DEE]),
    event('311', 'Sample park walk', 30, [PAT, FAY]),
    event('312', 'Sample quiz night', 40, [PAT, HOA]),
  ];
  const sol = [
    event('320', 'Sample potluck', 5, [SOL, HOA]),
    event('321', 'Sample solo picnic', 2, [SOL]),
  ];
  const events = [...EVENTS, ...solo, ...pat, ...sol];
  const names = new Map([...NAMES, [PAT, 'Sample Pat'], [SOL, 'Sample Sol']]);
  const feedback = [
    ...ASKS,
    answered(PAT, pat[0], DEE, {
      answer: 'support',
      answeredAt: ago(1),
      privateNote: 'Needed the list read out.',
    }),
    // Older than a week: not part of "this week".
    answered(PAT, pat[1], FAY, {
      answeredAt: ago(20),
      privateNote: 'Old words.',
    }),
    answered(SOL, sol[0], HOA, {
      answeredAt: ago(3),
      privateNote: 'Ready to go.',
    }),
  ];
  const sectionOf = (page: string) => {
    const at = page.indexOf(TITLE);
    return at === -1 ? undefined : page.slice(at);
  };

  it("lists them under the New hosts, with this week's answers and no Ask button", async () => {
    const { get } = await setup({ events, names, feedback });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    // The list itself and its counts are unchanged.
    expect(textOf(res.text)).toContain('All (4)');
    const section = sectionOf(res.text) ?? '';
    expect(section).not.toBe('');
    expect(res.text.indexOf(TITLE)).toBeGreaterThan(
      res.text.indexOf('Sample Ann</bdi>'),
    );
    expect(section.match(/class="nh-person"/g)).toHaveLength(2);
    const text = textOf(`<main>${section}`);
    expect(text).toContain('Sample Pat');
    expect(text).toContain('Sample ramen run');
    expect(text).toContain('With some support Sample Dee');
    expect(text).toContain('Needed the list read out.');
    expect(text).toContain('Sample Sol');
    expect(text).toContain('Ready to go.');
    // Only this week's answers, and nobody is chased.
    expect(text).not.toContain('Old words.');
    expect(text).not.toContain('Sample park walk');
    expect(section).not.toContain('<form');
    expect(text).not.toMatch(/Ask for feedback|Ask again|Not asked/);
    // The New hosts above are not repeated.
    expect(text).not.toContain('Sample Ben');
  });

  it('is only on the whole list, not under a filter', async () => {
    const { get } = await setup({ events, names, feedback });
    for (const show of ['not-yet', 'no-answer']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      expect((await get(`${PAGE}?show=${show}`)).text).not.toContain(TITLE);
    }
  });

  it('is absent when nobody belongs in it', async () => {
    const { get } = await setup();
    expect((await get(PAGE)).text).not.toContain(TITLE);
  });

  it('never shows an answer about the viewer, or one the viewer gave', async () => {
    const about = await setup({ events, names, feedback, viewerMeetupId: PAT });
    const first = sectionOf((await about.get(PAGE)).text) ?? '';
    expect(first).toContain('Sample Sol');
    expect(first).not.toContain('Sample Pat');
    expect(first).not.toContain('Needed the list read out.');
    const spied = vi.spyOn(await about.feedback(), 'about');
    await about.get(PAGE);
    spied.mock.calls.forEach(([ids]) => expect(ids).not.toContain(PAT));

    // Dee gave the answer about Pat: Dee does not read it back here.
    const gave = await setup({ events, names, feedback, viewerMeetupId: DEE });
    const second = sectionOf((await gave.get(PAGE)).text) ?? '';
    expect(second).toContain('Sample Sol');
    expect(second).not.toContain('Sample Pat');
    expect(second).not.toContain('Needed the list read out.');
  });

  it('never shows one about a viewer who has since linked another Meetup account', async () => {
    const { get } = await setup({
      events,
      names,
      feedback,
      rows: [
        eventRequestRow({
          status: 'published',
          meetupMemberId: PAT,
          discordUserId: USER.id,
        }),
      ],
    });
    const section = sectionOf((await get(PAGE)).text) ?? '';
    expect(section).toContain('Sample Sol');
    expect(section).not.toContain('Sample Pat');
    expect(section).not.toContain('Needed the list read out.');
  });

  it("keeps the viewer's own answer out even when someone else answered too", async () => {
    const { get } = await setup({
      events,
      names,
      feedback: [
        ...feedback,
        answered(PAT, pat[0], FAY, {
          answeredAt: ago(2),
          privateNote: 'Fine by me.',
        }),
      ],
      viewerMeetupId: DEE,
    });
    const section = sectionOf((await get(PAGE)).text) ?? '';
    expect(section).toContain('Sample Pat');
    expect(section).toContain('Fine by me.');
    expect(section).not.toContain('Needed the list read out.');
  });

  it("says feedback can't be read when this week's answers can't be", async () => {
    const { get } = await setup({
      events,
      names,
      feedback,
      newAnswers: new Error('db down'),
    });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(res.text.match(/class="nh-person"/g)).toHaveLength(4);
    const section = sectionOf(res.text) ?? '';
    expect(section).toContain("Feedback can't be read right now.");
    expect(section).not.toContain('Sample Pat');
  });

  it('shows what Home counts: every answer of the week is on the page', async () => {
    const { get, newAnswers } = await setup({ events, names, feedback });
    const week = await newAnswers(ago(7));
    const page = (await get(PAGE)).text;
    // Ben (two), Pat and Sol; each person Home would name is on the page.
    expect(week).toHaveLength(4);
    for (const id of new Set(week.map((a) => a.aboutId))) {
      expect(page).toContain(`${names.get(id) ?? ''}</bdi>`);
    }
  });
});

describe('asking from the New hosts page', () => {
  it('comes back to the page with what happened', async () => {
    const { get, post, asks } = await setup();
    const page = await get(PAGE);
    expect(page.text.replace(/\s+/g, ' ')).toContain(
      'name="from" value="new-hosts"',
    );
    // Cam's host was asked 5 days ago and has not answered.
    const again = await post(ASK, {
      event: tea.eventId,
      about: CAM,
      asked: DEE,
      from: 'new-hosts',
    });
    expect(again.status).toBe(303);
    expect(again.headers.location).toBe(`${PAGE}?result=feedback-asked`);
    expect(asks.find((a) => a.aboutId === CAM)?.askedAgain).toBe(1);
    const back = await get(`${PAGE}?result=feedback-asked`);
    expect(back.text).toContain(
      'get a message between 10 AM and 8 PM Pacific.',
    );
    expect(
      (await get(`${PAGE}?result=${encodeURIComponent(HOSTILE)}`)).text,
    ).not.toContain('<script>alert');
  });

  it('goes back to the queue from the queue, and for any other value', async () => {
    const { post } = await setup();
    for (const from of [undefined, 'elsewhere', '//example.org']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await post(ASK, {
        event: tea.eventId,
        about: CAM,
        asked: DEE,
        ...(from === undefined ? {} : { from }),
      });
      expect(res.headers.location).toMatch(
        /^\/dashboard\/hosts\/requests\?result=feedback-/,
      );
    }
  });

  it('sends a moderator back to the page with the refusal, and asks nobody', async () => {
    const { post, asks } = await setup({ leader: false });
    const res = await post(ASK, {
      event: tea.eventId,
      about: CAM,
      asked: DEE,
      from: 'new-hosts',
    });
    expect(res.headers.location).toBe(`${PAGE}?result=not-leadership`);
    expect(asks.find((a) => a.aboutId === CAM)?.askedAgain).toBe(0);
  });
});

describe('asking with no linked Meetup account', () => {
  it('asks nobody, and says to link the account', async () => {
    const { post, get, asks } = await setup({ viewerMeetupId: null });
    for (const from of ['new-hosts', undefined]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await post(ASK, {
        event: tea.eventId,
        about: CAM,
        asked: DEE,
        ...(from === undefined ? {} : { from }),
      });
      expect(res.status).toBe(303);
      expect(res.headers.location).toMatch(/\?result=feedback-unlinked$/);
    }
    expect(asks.find((a) => a.aboutId === CAM)?.askedAgain).toBe(0);
    expect(HOST_REQUEST_RESULT_MESSAGES['feedback-unlinked']).toBe(
      'Nobody was asked. Link your Meetup account first: press Link Meetup Account in our Discord server. ' +
        'If your Meetup account is linked to another Discord account, sign in with that one or ask the mods.',
    );
    const queue = await get(
      '/dashboard/hosts/requests?result=feedback-unlinked',
    );
    expect(queue.text).toContain(
      'press Link Meetup Account in our Discord server.',
    );
  });
});

describe('the New hosts nav item', () => {
  const ITEM = 'href="/dashboard/hosts/new"';
  // Pages of every kind: Home, a report page, Settings, the queue, the page
  // itself (200, 403 or 404 depending on who asks) and a page that is not there.
  const PAGES = [
    '/dashboard',
    '/dashboard/hall-of-fame',
    '/dashboard/settings',
    '/dashboard/hosts/requests',
    PAGE,
    '/dashboard/nothing-here',
  ];
  const navOf = (page: string) =>
    page.slice(0, page.indexOf('<main')).includes(ITEM);

  it('shows for a leader while the feature is on', async () => {
    const { get } = await setup();
    for (const path of PAGES.slice(0, 5)) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(navOf(res.text), path).toBe(true);
    }
  });

  it.each([
    ['a moderator', { leader: false, sessionRoles: ['moderator' as const] }],
    ['a session with no roles kept', { leader: false, sessionRoles: [] }],
    ['a leader with the feature off', { flag: false }],
  ])('never shows for %s, on any page', async (_who, options) => {
    const { get } = await setup(options);
    for (const path of PAGES) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await get(path);
      expect(res.text, path).not.toContain(ITEM);
      expect(res.text, path).not.toContain('>New hosts</a>');
    }
    // The other items are all still there.
    const home = (await get('/dashboard')).text;
    expect(home).toContain('href="/dashboard/hosts/requests"');
    expect(home).toContain('href="/dashboard/hosts/promotion"');
  });

  it('does not ask the flag for a session that is not leadership', async () => {
    const { get, hostingPathOn } = await setup({
      leader: false,
      sessionRoles: ['moderator'],
    });
    await get('/dashboard');
    await get('/dashboard/settings');
    expect(hostingPathOn).not.toHaveBeenCalled();
  });

  it('needs both in the shell itself: the role and the feature', () => {
    const page = (user: { staffRoles?: StaffRole[]; newHostsNav?: boolean }) =>
      layout({
        title: 't',
        nonce: 'n',
        user: { username: 'Lee', csrfToken: 'c', ...user },
        body: html`<p>b</p>`,
      });
    expect(page({ staffRoles: ['leadership'], newHostsNav: true })).toContain(
      ITEM,
    );
    expect(
      page({ staffRoles: ['moderator'], newHostsNav: true }),
    ).not.toContain(ITEM);
    expect(page({ newHostsNav: true })).not.toContain(ITEM);
    expect(page({ staffRoles: ['leadership'] })).not.toContain(ITEM);
  });

  it('stays hidden when the flag cannot be read, and the page still loads', async () => {
    const { req } = await makeApp({
      now: () => PAGE_NOW.getTime(),
      staffRoles: async () => ['leadership'],
      hostingPathOn: async () => {
        throw new Error('flags down');
      },
    });
    const cookie = await signIn(req);
    const res = await req.get('/dashboard/').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/dashboard/hosts/requests"');
    expect(res.text).not.toContain(ITEM);
  });

  it('shows on the organizer login page too', async () => {
    const { get } = await setup();
    const res = await get('/dashboard/organizer-login');
    expect(res.status).toBe(200);
    expect(navOf(res.text)).toBe(true);
  });

  it('is only a label: the page still checks live', async () => {
    // The session says leadership, Discord no longer does.
    const { get } = await setup({ leader: false });
    const res = await get(PAGE);
    expect(res.status).toBe(403);
    expect(res.text).toContain(DENIED);
  });
});
