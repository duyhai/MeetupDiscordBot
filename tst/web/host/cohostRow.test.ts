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

/** Home down to the list of events (the greeting and "Needs you"), and each event's strip in order, as text. */
async function home(
  options: Parameters<typeof cohostApp>[0],
): Promise<{ page: string; greeting: string; strips: string[]; raw: string }> {
  const { get } = await cohostApp({
    who: HOST_ME,
    events: [mine()],
    ...options,
  });
  const page = (await get('')).text;
  // Each event's box, from its opening tag to the end of the event.
  const strips = [...page.matchAll(/<li class="ev">([\s\S]*?)<\/li>/g)]
    .map((m) => /<div class="cohost-box[\s\S]*$/.exec(m[1])?.[0])
    .filter((box): box is string => box !== undefined);
  return {
    page,
    greeting: squash(
      /<h1>Hi, [\s\S]*?(?=<h2 id="hosting")/.exec(page)?.[0] ?? '',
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
    [
      'needs a hand',
      { status: 'needs_hand' },
      'Adding Sample Ben as a co-host did not finish',
    ],
    [
      'is stuck',
      { status: 'accepting', updatedAt: LONG_AGO },
      'Adding Sample Ben as a co-host did not finish',
    ],
    [
      'could not leave',
      { status: 'needs_hand', leaving: 'stepped_down' },
      'Sample Ben is leaving as a co-host Did not finish',
    ],
    [
      'is stuck on the way out',
      { status: 'removing', updatedAt: LONG_AGO },
      'Sample Ben is leaving as a co-host Did not finish',
    ],
  ] as [string, Partial<CohostRequest>, string][])(
    'has someone whose request %s',
    async (_what, over, text) => {
      const { strips } = await home({ openings: open, requests: [ben(over)] });
      expect(strips[0]).toContain(text);
      // A change already agreed to is never worded as a new request.
      expect(strips[0]).not.toContain('wants to co-host');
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
    expect(greeting).not.toContain('wants to co-host with you');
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
    expect(greeting).not.toContain('Needs you');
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
    // A failed read is not "nobody is waiting".
    expect(failed.page).not.toContain('All caught up');
    expect(outside.page).not.toContain('All caught up');
  });
});

describe('the dumpling on Home', () => {
  it('waves beside the greeting, small', async () => {
    const { page } = await home({ requests: [ben()] });
    expect(page).toMatch(
      /<div class="home-head with-dumpling tight">\s*<svg\s+class="dumpling small"[\s\S]*?<h1>Hi, /,
    );
  });

  it('nobody waiting, and the requests were read: "All caught up", resting', async () => {
    const { page } = await home({ requests: [] });
    const box =
      /<div class="card caught-up with-dumpling">[\s\S]*?<\/div>\s*<\/div>/.exec(
        page,
      )?.[0] ?? '';
    expect(box).toContain('<h2>All caught up</h2>');
    expect(squash(box)).toContain(
      'No requests to co-host with you right now. New ones show here.',
    );
    expect(box.match(/class="dumpling"/g)).toHaveLength(1);
    expect(box).toContain('aria-hidden="true"');
    expect(page).not.toContain('<h2 id="needs-you">');
  });

  it('someone waiting: the "Needs you" list, and no "All caught up"', async () => {
    const { page } = await home({ openings: open, requests: [ben()] });
    expect(page).toContain('<h2 id="needs-you">Needs you</h2>');
    expect(page).not.toContain('All caught up');
  });
});

describe('"Needs you" at the top of Home', () => {
  it('has a row for each person waiting, with the event, when they asked and one button', async () => {
    const one = await home({
      openings: open,
      requests: [
        ann(),
        ben({ createdAt: new Date(NOW.getTime() - 2 * 86_400_000) }),
      ],
    });
    expect(one.greeting).toContain('1 thing needs you');
    expect(one.greeting).toContain('Needs you');
    expect(one.greeting).toContain('Sample Ben wants to co-host with you');
    expect(one.greeting).toContain('Sample dinner');
    expect(one.greeting).toContain('asked 2 days ago');
    // Someone already added is not waiting.
    expect(one.greeting).not.toContain('Sample Ann');
    expect(one.page).toMatch(
      /<a class="button" href="\/host\/path\/cohost\/request\?id=8"\s*>Answer</,
    );
    expect(one.page).toMatch(
      /<h2 id="hosting" tabindex="-1">\s*Your upcoming events\s*<\/h2>/,
    );
    const two = await home({ requests: [ann({ status: 'pending' }), ben()] });
    expect(two.greeting).toContain('2 things need you');
    expect(two.greeting).toContain('asked today');
  });

  it('is not there, and says nothing, when nobody is waiting', async () => {
    const { greeting, page } = await home({
      openings: open,
      requests: [ann()],
    });
    expect(greeting).not.toContain('Needs you');
    expect(greeting).not.toContain('need you');
    expect(page).not.toContain('class="count"');
  });

  it('puts the number by Home in the menu', async () => {
    const { page } = await home({ requests: [ben()] });
    expect(page).toMatch(
      /aria-current="page"[\s\S]{0,400}?Home<span class="count"\s*>1<span class="sr-only"> waiting for you<\/span><\/span/,
    );
  });

  it('has a row for each event someone asked for, oldest first', async () => {
    const { greeting } = await home({
      events: [mine(), mine({ id: '2', title: 'Sample walk' })],
      requests: [
        ben(),
        ben({
          id: '9',
          eventId: '2',
          createdAt: new Date(NOW.getTime() - 86_400_000),
        }),
      ],
    });
    expect(greeting).toContain('2 things need you');
    expect(greeting.indexOf('Sample walk')).toBeLessThan(
      greeting.indexOf('Sample dinner'),
    );
    expect(greeting).toContain('asked yesterday');
  });

  it('counts days as Pacific calendar days, not blocks of 24 hours', async () => {
    // 11:45 pm the evening before; now is 10 am.
    const { greeting } = await home({
      requests: [ben({ createdAt: new Date('2026-12-01T07:45:00Z') })],
    });
    expect(greeting).toContain('asked yesterday');
  });

  it('does not say that someone who is leaving wants to co-host', async () => {
    const { greeting, page } = await home({
      requests: [ben({ status: 'needs_hand', leaving: 'removed' })],
    });
    expect(greeting).toContain(
      'Sample Ben is leaving as a co-host, and the change did not finish',
    );
    expect(greeting).not.toContain('wants to co-host with you');
    expect(greeting).not.toContain('asked');
    expect(page).toMatch(/request\?id=8"\s*>Finish</);
  });

  it.each([
    ['needs a hand', { status: 'needs_hand' as const }],
    [
      'was claimed long ago',
      { status: 'accepting' as const, updatedAt: LONG_AGO },
    ],
  ])(
    'a request already said yes to that %s is a change to finish, not a new request',
    async (_what, over) => {
      const { greeting, page } = await home({ requests: [ben(over)] });
      expect(greeting).toContain('1 thing needs you');
      expect(greeting).toContain(
        'Adding Sample Ben as a co-host did not finish',
      );
      expect(greeting).not.toContain('wants to co-host with you');
      expect(greeting).not.toContain('is leaving');
      expect(greeting).not.toContain('asked');
      expect(page).toMatch(/request\?id=8"\s*>Finish</);
      expect(page).not.toMatch(/request\?id=8"\s*>Answer</);
      // The button says in full what it finishes.
      expect(squash(page)).toContain(
        'Finish adding Sample Ben to Sample dinner',
      );
    },
  );

  it('a removal that got stuck is a leaving, not an adding', async () => {
    const { greeting, page } = await home({
      requests: [ben({ status: 'removing', updatedAt: LONG_AGO })],
    });
    expect(greeting).toContain('Sample Ben is leaving as a co-host');
    expect(greeting).not.toContain('Adding');
    expect(squash(page)).toContain(
      'Finish taking Sample Ben off Sample dinner',
    );
  });

  it('escapes the name and the event', async () => {
    const { page } = await home({
      events: [mine({ title: '<i>Dinner</i>' })],
      requests: [ben({ memberName: '<b>Ben</b>' })],
    });
    expect(page).toContain('&lt;b&gt;Ben&lt;/b&gt;');
    expect(page).not.toContain('<b>Ben</b>');
    expect(page).not.toContain('<i>Dinner</i>');
  });

  it('keeps the line about events that need a co-host, under the plan buttons', async () => {
    const { page } = await home({ openings: open, requests: [ben()] });
    const plan = squash(/Plan your next one[\s\S]*/.exec(page)?.[0] ?? '');
    expect(plan).toContain('1 event needs a co-host');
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

describe('the spots fold under an event', () => {
  const fold = (page: string) =>
    /<details class="spots-edit"[\s\S]*?<\/details>/.exec(page)?.[0] ?? '';

  it('says "Open spots" while closed to co-hosts and "Change spots" once open', async () => {
    const closed = await home({});
    expect(squash(fold(closed.page))).toContain('Open spots');
    expect(fold(closed.page)).not.toContain('Change spots');
    const opened = await home({ openings: open });
    expect(squash(fold(opened.page))).toContain('Change spots');
    expect(fold(opened.page)).not.toContain('Open spots');
  });

  it('is closed until asked for, and the form carries the session token', async () => {
    const { page } = await home({ openings: open });
    expect(fold(page)).toMatch(/^<details class="spots-edit">/);
    const form =
      /<form\s+class="cohost-spots"[\s\S]*?<\/form>/.exec(page)?.[0] ?? '';
    expect(form).toMatch(/<input type="hidden" name="_csrf" value="[^"]+" \/>/);
    expect(form).toContain('name="version"');
    expect(form).toContain('<select name="spots"');
    expect(form).toContain('action="/host/events/1/cohosts"');
  });

  it.each(['stale', 'invalid'])(
    'is open after "%s", whose notice says to check the setting below',
    async (code) => {
      const { get } = await cohostApp({
        who: HOST_ME,
        events: [mine()],
        openings: open,
      });
      const page = (await get(`?cohosts=${code}`)).text;
      expect(fold(page)).toMatch(/^<details class="spots-edit" open>/);
    },
  );

  it('stays closed after a save', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      events: [mine()],
      openings: open,
    });
    const page = (await get('?cohosts=saved')).text;
    expect(fold(page)).toMatch(/^<details class="spots-edit">/);
  });
});
