import { afterEach, describe, expect, it } from 'vitest';

import { STYLE } from '../../../src/web/pages.js';
import {
  HOST_ME,
  ME,
  MEMBER,
  cohostApp,
  cohostRequest,
  event,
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

const ANSWER_HINT =
  'The volunteer will see your name with this note. ' +
  "The event's hosts and the 1.5 Leadership Team can read this.";
/** The words the answer box points at. */
const answerHint = (page: string) =>
  [...page.matchAll(/id="answer-note-hint">([\s\S]*?)<\/p>/g)].map((m) =>
    squash(m[1]).trim(),
  );

describe('the request page is one card', () => {
  it('for a host: the comments, then the answer', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      events: [mine()],
      requests: [cohostRequest({ note: 'Hello' })],
    });
    const { text } = await get(PAGE);
    expect(cards(text)).toBe(1);
    expect(headings(text)).toEqual([
      '1 Sample Ann wants to co-host',
      '2 Comments on this request',
      '2 Answer this request',
    ]);
    expect(squash(text)).toContain(
      'Only about Sample Ann co-hosting Sample dinner',
    );
  });

  it('for the volunteer: the comments, then what they can do', async () => {
    const { get } = await cohostApp({
      who: MEMBER,
      requests: [cohostRequest({ meetupMemberId: ME, note: 'Hello' })],
    });
    const { text } = await get(PAGE);
    expect(cards(text)).toBe(1);
    expect(headings(text)).toEqual([
      '1 Your co-host request',
      '2 Comments on this request',
      '2 What you can do',
    ]);
    expect(squash(text)).toContain('Only about you co-hosting Sample dinner');
  });

  it('nobody can mix up the comment box and the answer', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      events: [mine()],
      openings: [{ eventId: '1', spots: 1, version: 1 }],
      requests: [cohostRequest({ note: 'Hello' })],
    });
    const { text } = await get(PAGE);
    const inOrder = [
      'Hello',
      'Add a comment',
      'Send comment</button>',
      'id="answer"',
      'Note to send with your answer (optional)',
      'Accept</button>',
      'Back to home',
    ].map((part) => text.indexOf(part));
    expect(inOrder).not.toContain(-1);
    expect(inOrder).toEqual([...inOrder].sort((a, b) => a - b));
    expect(text).not.toContain('href="#answer"');
  });

  it('a refused answer keeps the box, its words and who can read them', async () => {
    const { post } = await cohostApp({
      who: HOST_ME,
      events: [mine()],
      requests: [cohostRequest()],
    });
    const { status, text } = await post('/cohost/decline', {
      id: '7',
      version: '1',
      note: 'Sample words. '.repeat(80),
    });
    expect(status).toBe(422);
    expect(text).toContain('aria-describedby="answer-note-hint"');
    expect(answerHint(text)).toEqual([ANSWER_HINT]);
  });

  it('says who sees the name and who can read it, tied to the note box', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      events: [mine()],
      requests: [cohostRequest()],
    });
    const { text } = await get(PAGE);
    const box = /<textarea[^>]*name="note"[^>]*>/.exec(text)?.[0];
    expect(box).toContain('aria-describedby="answer-note-hint"');
    expect(answerHint(text)).toEqual([ANSWER_HINT]);
  });

  it('keeps space under each button', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      events: [mine()],
      requests: [cohostRequest({ status: 'needs_hand' })],
    });
    const { text } = await get(PAGE);
    // The stylesheet: forms in this section get a card form's margin.
    expect(STYLE.value).toContain(
      '.request-actions>form{margin:0 0 var(--s3)}',
    );
    expect(text).toMatch(/<section class="request-actions"[\s\S]*?<form/);
  });

  it.each([
    ['could not go ahead', 'See you!', 'already has 5 hosts'],
    ['has too long a note', 'a'.repeat(1001), 'note is too long'],
  ])(
    'an accept that %s: the message on top leads to the form',
    async (_what, note, message) => {
      const { post, live } = await cohostApp({
        who: HOST_ME,
        events: [mine()],
        openings: [{ eventId: '1', spots: 1, version: 1 }],
        requests: [cohostRequest()],
      });
      live.set('1', { ...live.get('1'), hostIds: [ME, '1', '2', '3', '4'] });
      const body = { id: '7', version: '1', note };
      const { text } = await post('/cohost/accept', body);
      const notice =
        /<p class="note attn">([\s\S]*?)<\/p>/.exec(text)?.[1] ?? '';
      expect(squash(notice)).toContain(message);
      expect(notice).toContain('href="#answer"');
      // A heading that can take the focus.
      expect(text).toMatch(/<h2 id="answer" tabindex="-1">/);
    },
  );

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

it('on Home the co-host setting is right under its event', async () => {
  const { get } = await cohostApp({
    who: HOST_ME,
    events: [
      mine(),
      mine({ id: '2', title: 'Sample walk', dateTime: inHours(24 * 12) }),
      mine({ id: '3', title: 'Sample soon', dateTime: inHours(30) }),
    ],
  });
  const { text } = await get('');
  const cards = (/<ul class="evlist">([\s\S]*?)<\/ul>/.exec(text)?.[1] ?? '')
    .split('<li class="ev">')
    .slice(1);
  // Three events, each one card; the setting sits inside its own event's card.
  expect(cards).toHaveLength(3);
  const card = (title: string) =>
    cards.find((c) => c.includes(`>${title}<`)) ?? '';
  expect(card('Sample dinner')).toContain('/host/events/1/cohosts');
  expect(card('Sample dinner')).not.toContain('/host/events/2/cohosts');
  expect(card('Sample walk')).toContain('/host/events/2/cohosts');
  // Too close to its start to open: no form.
  expect(card('Sample soon')).not.toContain('/host/events/3/cohosts');
});

describe('who can read the note for the hosts', () => {
  const READERS =
    "The event's hosts and the 1.5 Leadership Team can read this.";
  const open = (...ids: string[]) => ({
    events: ids.map((id) => event({ id, title: `Sample dinner ${id}` })),
    openings: ids.map((eventId) => ({ eventId, spots: 1, version: 1 })),
  });
  /** The boxes, the lines in sight, and what the boxes' one id points at. */
  const said = (page: string) => ({
    described: [...page.matchAll(/<textarea[^>]*name="note"[^>]*>/g)].map(
      ([tag]) => /aria-describedby="([^"]+)"/.exec(tag)?.[1],
    ),
    lines: squash(page).split(READERS).length - 1,
    target: [...page.matchAll(/id="note-readers"[^>]*>([\s\S]*?)<\/p>/g)].map(
      (m) => squash(m[1]).trim(),
    ),
  });

  it('is in sight at every box, and a screen reader reads it with each', async () => {
    const { get } = await cohostApp(open('1', '2'));
    expect(said((await get('/path/cohost')).text)).toEqual({
      described: ['note-readers', 'note-readers'],
      lines: 2,
      target: [READERS],
    });
  });

  it('also when the first event on the page has no box', async () => {
    const { get } = await cohostApp({
      ...open('1', '2'),
      requests: [cohostRequest({ meetupMemberId: ME, eventId: '1' })],
    });
    expect(said((await get('/path/cohost')).text)).toEqual({
      described: ['note-readers'],
      lines: 1,
      target: [READERS],
    });
  });

  it('is still there when a note comes back as too long', async () => {
    const { post } = await cohostApp(open('1'));
    const back = await post('/path/cohost/volunteer', {
      event: '1',
      note: 'x'.repeat(1001),
    });
    expect(back.text).toContain('Please use up to 1000 characters.');
    expect(said(back.text)).toEqual({
      described: ['note-readers'],
      lines: 1,
      target: [READERS],
    });
  });
});
