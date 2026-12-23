import { afterEach, describe, expect, it } from 'vitest';

import {
  HOST_ME,
  ME,
  MEMBER,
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

const LIST = '/path/cohost';
const REQUEST = '/path/cohost/request?id=7';
const SOON = 'New events can take up to 5 minutes to show up here.';
const spots = (eventId: string) => ({ eventId, spots: 1, version: 1 });

/** The top menu's labels in order, the current page's in brackets. */
const menu = (page: string) => {
  const nav = (
    /<nav class="site"[\s\S]*?<\/nav>/.exec(page)?.[0] ?? ''
  ).replace(/<svg[\s\S]*?<\/svg>/g, '');
  return [...nav.matchAll(/<a ([^>]*)>\s*([^<]*?)\s*<\/a\s*>/g)].map(
    ([, tag, label]) => {
      const current = tag.includes('aria-current="page"');
      return current ? `[${label}]` : label;
    },
  );
};
/** Home's "Plan your next one" card, where the co-host line sits for a host. */
const greeting = (page: string) =>
  /<h2>Plan your next one<\/h2>[\s\S]*?(?=<div class="card|<section|<p class="wrapped-strip|<details|<\/main>)/.exec(
    page,
  )?.[0] ?? '';

describe('Co-host in the top menu', () => {
  it('a member in the audience: after Become a host, and current on its pages', async () => {
    const { get } = await cohostApp({
      who: MEMBER,
      requests: [cohostRequest({ meetupMemberId: ME })],
    });
    const home = (await get('')).text;
    expect(menu(home)).toEqual([
      '[Home]',
      'Become a host',
      'Co-host',
      'Wrapped',
    ]);
    expect(home).toMatch(
      /<a href="\/host\/path\/cohost"><svg[^]*?<\/svg>Co-host<\/a>/,
    );
    const here = ['Home', 'Become a host', '[Co-host]', 'Wrapped'];
    expect(menu((await get(LIST)).text)).toEqual(here);
    expect(menu((await get(REQUEST)).text)).toEqual(here);
    expect(menu((await get('/path')).text)).toContain('[Become a host]');
  });

  it('someone who is not ready yet: still current on the page', async () => {
    const { get } = await cohostApp({ facts: { attended: 1 } });
    expect(menu((await get(LIST)).text)).toContain('[Co-host]');
  });

  it('a host in the audience', async () => {
    const { get } = await cohostApp({ who: HOST_ME });
    // A host's bar holds five pages; Become a host and Wrapped are in the account menu.
    const home = (await get('')).text;
    expect(menu(home)).toEqual([
      '[Home]',
      'Calendar',
      'Co-host',
      'My hosting',
      'Leaderboard',
    ]);
    expect(home).toMatch(
      /<a class="item" href="\/host\/path">Become a host<\/a>\s*<a class="item" href="\/host\/wrapped">Wrapped<\/a>/,
    );
  });

  it('outside the audience: not there, not even on a request', async () => {
    for (const who of [MEMBER, HOST_ME]) {
      // eslint-disable-next-line no-await-in-loop -- one app at a time
      const { get } = await cohostApp({
        who,
        audience: false,
        events: [mine()],
        requests: [cohostRequest()],
      });
      // eslint-disable-next-line no-await-in-loop -- see above
      for (const page of [await get(''), await get(REQUEST)]) {
        expect(menu(page.text)).not.toContain('Co-host');
        expect(page.text).not.toContain('href="/host/path/cohost"');
      }
    }
  });
});

describe('the link on Home', () => {
  const two = [event(), event({ id: '2', title: 'Sample walk' })];

  it.each([
    [2, [spots('1'), spots('2')], '2 events need a co-host'],
    [1, [spots('1')], '1 event needs a co-host'],
  ])('a host, %i open: the count, as a link', async (_n, openings, text) => {
    const { get } = await cohostApp({ who: HOST_ME, events: two, openings });
    expect(greeting((await get('')).text)).toContain(
      `<a href="/host/path/cohost">${text}</a>`,
    );
  });

  it('a host, none open: says so, muted', async () => {
    const { get } = await cohostApp({ who: HOST_ME, events: two });
    expect(greeting((await get('')).text)).toContain(
      '<span class="muted">No events need a co-host right now</span>',
    );
  });

  it('a count that fails: the link without a number, and the rest of Home', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      events: [mine()],
      deps: { store: down },
    });
    const { status, text } = await get('');
    expect(status).toBe(200);
    expect(greeting(text)).toContain(
      '<a href="/host/path/cohost">See events that need a co-host</a>',
    );
    expect(text).toContain('Sample dinner');
  });

  it('a count that never comes: Home does not wait for it', async () => {
    let calls = 0;
    const { get } = await cohostApp({
      who: HOST_ME,
      events: [mine()],
      deps: {
        // Only the count reads the co-host events here: there are no requests.
        upcoming: () => {
          calls += 1;
          return new Promise(() => {});
        },
      },
    });
    const { status, text } = await get('');
    expect(calls).toBe(1);
    expect(status).toBe(200);
    expect(greeting(text)).toContain('See events that need a co-host');
  }, 2000);

  it('a member has it once, in their path', async () => {
    const { get } = await cohostApp({ events: two, openings: [spots('1')] });
    const { text } = await get('');
    expect(text.match(/1 event needs a co-host/g)).toHaveLength(1);
    expect(text).toContain(
      '<a href="/host/path/cohost">1 event needs a co-host</a>',
    );
  });

  it('a host outside the audience sees nothing of it', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      audience: false,
      openings: [spots('1')],
    });
    expect((await get('')).text).not.toMatch(/needs? a co-host/);
  });
});

it('the page says it is every upcoming event open to co-hosts', async () => {
  const { get } = await cohostApp({ openings: [spots('1')] });
  const { text } = await get(LIST);
  expect(text).toContain('<h1>Events that need a co-host</h1>');
  expect(squash(text)).toContain(
    'These are all our upcoming events that are open to co-hosts, soonest first.',
  );
});

describe('new events take a few minutes', () => {
  it.each([
    ['with events', [mine({ dateTime: inHours(72) })]],
    ['with none', []],
  ])('a host %s is told so by the list', async (_what, events) => {
    const { get } = await cohostApp({ who: HOST_ME, events });
    const card = /<h2 id="hosting"[\s\S]*?<\/h2>[\s\S]*?<h2>/.exec(
      (await get('')).text,
    )?.[0];
    expect(squash(card ?? '')).toContain(SOON);
  });

  it('a member has no such list, so no line', async () => {
    const { get } = await cohostApp();
    expect(squash((await get('')).text)).not.toContain(SOON);
  });
});
