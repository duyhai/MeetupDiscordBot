import { afterEach, describe, expect, it } from 'vitest';

import {
  HOST_ME,
  ME,
  MEMBER,
  cohostApp,
  cohostRequest,
  hostWith,
  inHours,
  mine,
  squash,
} from './cohostFakes.js';
import { closeServers } from './hostHarness.js';

afterEach(closeServers);

const PAGE = '/path/cohost/request?id=7';
/** The page's headings in order, as "level text". */
const headings = (page: string) =>
  [...page.matchAll(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/g)].map(
    (m) => `${m[1]} ${squash(m[2]).trim()}`,
  );
const cards = (page: string) => page.match(/<div class="card">/g)?.length;

describe('the request page is one card', () => {
  it('for a host: the note, the answer, then the comments', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      events: [mine()],
      requests: [cohostRequest({ note: 'Hello' })],
    });
    const { text } = await get(PAGE);
    expect(cards(text)).toBe(1);
    expect(headings(text)).toEqual([
      '1 Sample Ann wants to co-host',
      '2 Note from the volunteer',
      '2 Answer this request',
      '2 Comments on this request',
    ]);
    expect(squash(text)).toContain(
      'Only about Sample Ann co-hosting Sample dinner',
    );
  });

  it('for the volunteer: their note, what they can do, then the comments', async () => {
    const { get } = await cohostApp({
      who: MEMBER,
      requests: [cohostRequest({ meetupMemberId: ME, note: 'Hello' })],
    });
    const { text } = await get(PAGE);
    expect(cards(text)).toBe(1);
    expect(headings(text)).toEqual([
      '1 Your co-host request',
      '2 Your note',
      '2 What you can do',
      '2 Comments on this request',
    ]);
    expect(squash(text)).toContain('Only about you co-hosting Sample dinner');
  });

  it('for leadership, who only read and comment: no empty heading', async () => {
    const { get } = await cohostApp({
      who: hostWith(['leadership']),
      requests: [cohostRequest()],
      deps: { isLeadership: async () => true },
    });
    const { text } = await get(PAGE);
    expect(cards(text)).toBe(1);
    expect(headings(text)).toEqual([
      '1 Sample Ann wants to co-host',
      '2 Comments on this request',
    ]);
  });
});

it('on Home the co-host setting is in the row of its event', async () => {
  const { get } = await cohostApp({
    who: HOST_ME,
    events: [
      mine(),
      mine({ id: '2', title: 'Sample walk', dateTime: inHours(24 * 12) }),
      mine({ id: '3', title: 'Sample soon', dateTime: inHours(30) }),
    ],
  });
  const { text } = await get('');
  const rows = (/<tbody>([\s\S]*?)<\/tbody>/.exec(text)?.[1] ?? '')
    .split('<tr')
    .slice(1);
  expect(rows).toHaveLength(3);
  const rowOf = (title: string) => rows.find((row) => row.includes(title));
  expect(rowOf('Sample dinner')).toContain('/host/events/1/cohosts');
  expect(rowOf('Sample walk')).toContain('/host/events/2/cohosts');
  // Too close to open.
  expect(rowOf('Sample soon')).not.toContain('/cohosts');
});
