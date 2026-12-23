import { afterEach, describe, expect, it } from 'vitest';

import type { CohostRequest } from '../../../src/lib/repositories/postgresCohostRepository.js';
import {
  HOST_ME,
  ME,
  NOW,
  cohostApp,
  cohostRequest,
  down,
  event,
  inHours,
  mine,
  squash,
} from './cohostFakes.js';
import { closeServers } from './hostHarness.js';

afterEach(closeServers);

const LONG_AGO = new Date(NOW.getTime() - 60 * 60_000);
const ben = (over: Partial<CohostRequest> = {}) =>
  cohostRequest({
    id: '8',
    meetupMemberId: '5002',
    memberName: 'Sample Ben',
    ...over,
  });
const ann = (over: Partial<CohostRequest> = {}) =>
  cohostRequest({ status: 'accepted', ...over });

/** Home's greeting, and each event's strip in order, as text. */
async function home(
  options: Parameters<typeof cohostApp>[0],
): Promise<{ page: string; greeting: string; strips: string[]; raw: string }> {
  const { get } = await cohostApp({
    who: HOST_ME,
    events: [mine()],
    ...options,
  });
  const page = (await get('')).text;
  const strips = [
    ...page.matchAll(/<tr class="cohost-row">([\s\S]*?)<\/tr>/g),
  ].map((m) => m[1]);
  return {
    page,
    greeting: squash(
      /<h1>Hi, [\s\S]*?(?=<div class="card">)/.exec(page)?.[0] ?? '',
    ),
    // As it looks: without the words that are only for screen readers.
    strips: strips.map((s) =>
      squash(
        s.replace(/<span class="sr-only">[\s\S]*?<\/span\s*>/g, ''),
      ).trim(),
    ),
    raw: strips.join(''),
  };
}
const open = [{ eventId: '1', spots: 2, version: 1 }];

describe('the strip under an event', () => {
  it('has the spots, who was added and who is waiting', async () => {
    const { strips, raw, page } = await home({
      openings: open,
      requests: [ann(), ben()],
    });
    expect(strips).toHaveLength(1);
    expect(strips[0]).toContain('Open to co-hosts: 1 spot left');
    expect(strips[0]).toContain('Co-hosts added here: Sample Ann');
    expect(strips[0]).toContain(
      'Sample Ben wants to co-host Waiting for an answer',
    );
    for (const id of [7, 8]) {
      expect(raw).toContain(`href="/host/path/cohost/request?id=${id}"`);
    }
    // The strip took the place of the card on top.
    expect(page).not.toContain('<h2>People who want to co-host with you</h2>');
  });

  it.each([
    ['needs a hand', { status: 'needs_hand' }, 'wants to co-host Needs a hand'],
    [
      'is stuck',
      { status: 'accepting', updatedAt: LONG_AGO },
      'wants to co-host Did not finish',
    ],
    [
      'could not leave',
      { status: 'needs_hand', leaving: 'stepped_down' },
      'is leaving as a co-host Did not finish',
    ],
    [
      'is stuck on the way out',
      { status: 'removing', updatedAt: LONG_AGO },
      'is leaving as a co-host Did not finish',
    ],
  ] as [string, Partial<CohostRequest>, string][])(
    'has someone whose request %s',
    async (_what, over, text) => {
      const { strips } = await home({ openings: open, requests: [ben(over)] });
      expect(strips[0]).toContain(`Sample Ben ${text}`);
    },
  );

  it('leaves out requests that are over, or being handled now', async () => {
    const { strips } = await home({
      openings: open,
      requests: (
        [
          'declined',
          'withdrawn',
          'removed',
          'stepped_down',
          'accepting',
        ] as const
      ).map((status, i) => ben({ id: String(i + 1), status })),
    });
    expect(strips[0]).not.toContain('Sample Ben');
  });

  it('shows people when it is too late to change the spots', async () => {
    const soon = [mine({ dateTime: inHours(30) })];
    const { strips, raw } = await home({
      events: soon,
      openings: open,
      requests: [ann(), ben()],
    });
    expect(raw).not.toContain('<form');
    expect(strips[0]).toContain('Co-hosts added here: Sample Ann');
    expect(strips[0]).toContain('Sample Ben wants to co-host');
    // With nobody to show there is nothing to say.
    expect((await home({ events: soon })).strips).toEqual([]);
  });

  it('no longer has a request that can’t be answered', async () => {
    const { strips, greeting } = await home({
      events: [mine({ dateTime: inHours(20) })],
      requests: [ben()],
    });
    expect(strips).toEqual([]);
    expect(greeting).not.toContain('co-host with you');
  });

  it('is slim for an event that is not open and has nobody', async () => {
    const slim = 'class="cohost-box slim"';
    const none = await home({});
    expect(none.strips[0]).toContain('Not open to co-hosts');
    expect(none.raw).toContain(slim);
    expect((await home({ openings: open })).raw).not.toContain(slim);
    expect((await home({ requests: [ben()] })).raw).not.toContain(slim);
  });

  it('has each event’s own people, escaped', async () => {
    const { strips, page } = await home({
      events: [mine(), mine({ id: '2', title: 'Sample walk' })],
      requests: [ann({ memberName: '<b>Ann</b>' }), ben({ eventId: '2' })],
    });
    expect(strips).toHaveLength(2);
    expect(strips[0]).not.toContain('Sample Ben');
    expect(strips[1]).toContain('Sample Ben');
    expect(page).toContain('&lt;b&gt;Ann&lt;/b&gt;');
    expect(page).not.toContain('<b>Ann</b>');
  });

  it('says in each name’s link which event it is for', async () => {
    const { raw } = await home({
      events: [mine(), mine({ id: '2', title: 'Sample <i>walk</i>' })],
      requests: [ann(), ben(), ben({ id: '9', eventId: '2' })],
    });
    const links = [...raw.matchAll(/<a [^>]*>([\s\S]*?)<\/a\s*>/g)].map((m) =>
      m[1]
        .replace(/<\/?bdi>/g, '')
        .replace(/\s+/g, ' ')
        .replace(/ >/g, '>')
        .trim(),
    );
    const forEvent = (title: string) =>
      `<span class="sr-only"> for ${title}</span>`;
    expect(links).toEqual([
      `Sample Ann${forEvent('Sample dinner')}`,
      `Sample Ben${forEvent('Sample dinner')}`,
      `Sample Ben${forEvent('Sample &lt;i&gt;walk&lt;/i&gt;')}`,
    ]);
  });

  it('does not count the viewer’s own step-down as someone waiting', async () => {
    const { strips, greeting } = await home({
      requests: [
        cohostRequest({
          meetupMemberId: ME,
          memberName: 'Dee',
          status: 'needs_hand',
          leaving: 'stepped_down',
        }),
      ],
    });
    expect(strips).toHaveLength(1);
    expect(strips[0]).not.toContain('Dee');
    expect(greeting).not.toContain('did not finish');
    expect(greeting).not.toContain('Your events:');
  });

  it('is not there outside the audience, or for data that can’t be read', async () => {
    const people = { openings: open, requests: [ann(), ben()] };
    const outside = await home({ ...people, audience: false });
    expect(outside.strips).toEqual([]);
    expect(outside.page).not.toContain('Sample Ben');
    const failed = await home({ ...people, deps: { store: down } });
    expect(failed.strips).toEqual([]);
    expect(squash(failed.page)).toContain(
      "Co-host settings can't be loaded right now, or requests to co-host with you.",
    );
  });
});

describe('the line in the greeting', () => {
  it('counts the people waiting, and leads to the events', async () => {
    const one = await home({ openings: open, requests: [ann(), ben()] });
    expect(one.page).toContain(
      '<a href="#hosting">1 person wants to co-host with you</a>',
    );
    expect(one.page).toMatch(
      /<h2 id="hosting" tabindex="-1">\s*Events you're hosting\s*<\/h2>/,
    );
    const two = await home({ requests: [ann({ status: 'pending' }), ben()] });
    expect(two.greeting).toContain('2 people want to co-host with you');
  });

  it('counts someone who asked for two events once', async () => {
    const { greeting } = await home({
      events: [mine(), mine({ id: '2' })],
      requests: [ben(), ben({ id: '9', eventId: '2' })],
    });
    expect(greeting).toContain('1 person wants to co-host with you');
  });

  it('does not say that someone who is leaving wants to co-host', async () => {
    const { greeting } = await home({
      requests: [ben({ status: 'needs_hand', leaving: 'removed' })],
    });
    expect(greeting).toContain('1 co-host change did not finish');
    expect(greeting).not.toContain('co-host with you');
  });

  it('tells the two links apart, only when both are there', async () => {
    const both = await home({ openings: open, requests: [ben()] });
    expect(both.greeting).toContain(
      'Your events: 1 person wants to co-host with you',
    );
    expect(both.greeting).toContain('All our events: 1 event needs a co-host');
    const alone = await home({ openings: open });
    expect(alone.greeting).toContain('1 event needs a co-host');
    expect(alone.greeting).not.toContain('events:');
  });
});

it('the viewer’s own requests stay in their card', async () => {
  const { page, strips } = await home({
    events: [event()],
    requests: [cohostRequest({ meetupMemberId: ME })],
  });
  expect(page).toContain('<h2>Your co-host requests</h2>');
  expect(strips).toEqual([]);
});
