import { afterEach, describe, expect, it } from 'vitest';

import type { CohostRequest } from '../../../src/lib/repositories/postgresCohostRepository.js';
import {
  HOST_ME,
  ME,
  MEMBER,
  NOW,
  cohostApp,
  cohostRequest,
  event,
  mine,
  squash,
} from './cohostFakes.js';
import { closeServers } from './hostHarness.js';

afterEach(closeServers);

const PAGE = '/path/cohost/request?id=7';
const FORM = { id: '7', version: '1' };
const minute = (n: number) => new Date(NOW.getTime() + n * 60_000);

/** A request as its host sees it, with `count` comments a minute apart. */
async function withComments(count: number, over: Partial<CohostRequest> = {}) {
  const t = await cohostApp({
    who: HOST_ME,
    events: [mine()],
    openings: [{ eventId: '1', spots: 1, version: 1 }],
    requests: [cohostRequest(over)],
  });
  for (let i = 1; i <= count; i += 1) {
    t.thread.push({
      id: String(i),
      requestId: '7',
      authorId: ME,
      authorName: 'Dee',
      body: `Message ${i}.`,
      createdAt: minute(i),
    });
  }
  return t;
}

/** The thread's messages, behind the summary and in the open. */
function threadOf(page: string) {
  const section = /<section[\s\S]*?<form/.exec(page)?.[0] ?? '';
  const details = /<details[^>]*>[\s\S]*?<\/details>/.exec(section)?.[0] ?? '';
  const bodies = (part: string) =>
    [...part.matchAll(/<p class="desc-text">([\s\S]*?)<\/p>/g)].map((m) =>
      squash(m[1]).trim(),
    );
  return {
    tag: /<details[^>]*>/.exec(details)?.[0],
    summary: squash(/<summary>([\s\S]*?)<\/summary>/.exec(details)?.[1] ?? ''),
    earlier: bodies(details),
    shown: bodies(section.replace(details, '')),
    text: squash(section),
  };
}

describe('how much of the conversation is open', () => {
  it.each([0, 1, 3])('%i messages: all of them', async (n) => {
    const { get } = await withComments(n);
    const { text } = await get(PAGE);
    expect(text).not.toContain('<details class="earlier"');
    expect(threadOf(text).shown).toEqual(
      ['Message 1.', 'Message 2.', 'Message 3.'].slice(0, n),
    );
  });

  it.each([
    [4, 'Show 1 earlier message'],
    [12, 'Show 9 earlier messages'],
  ])('%i messages: the last three, the rest closed', async (n, summary) => {
    const { get } = await withComments(n);
    const thread = threadOf((await get(PAGE)).text);
    expect(thread.summary.trim()).toBe(summary);
    expect(thread.tag).not.toContain('open');
    expect(thread.earlier).toHaveLength(n - 3);
    expect([...thread.earlier, ...thread.shown]).toEqual(
      Array.from({ length: n }, (_, i) => `Message ${i + 1}.`),
    );
  });

  it('the note counts as a message, and the newest comment is in the open', async () => {
    const { get } = await withComments(3, { note: 'I can help.' });
    const thread = threadOf((await get(PAGE)).text);
    expect(thread.earlier).toEqual(['I can help.']);
    // Posted at NOW by the fake, so give it the time it is posted.
    const t = await withComments(3);
    t.thread.forEach((c) => {
      c.createdAt = minute(Number(c.id) - 10);
    });
    const after = await t.follow('/path/cohost/comment', {
      id: '7',
      comment: 'Just now.',
    });
    expect(threadOf(after.text).shown.at(-1)).toBe('Just now.');
  });
});

describe('notes in the conversation', () => {
  it('the volunteer’s note comes first, escaped, with their name and time', async () => {
    const { get } = await withComments(1, { note: 'Hi <b>all</b>' });
    const { text } = await get(PAGE);
    expect(text).toContain('Hi &lt;b&gt;all&lt;/b&gt;');
    const thread = threadOf(text);
    expect(thread.shown).toHaveLength(2);
    expect(thread.shown[1]).toBe('Message 1.');
    expect(thread.text).toMatch(
      /Sample Ann Volunteer Tue, Dec 1, 2026, 10:00 AM Hi/,
    );
  });

  it.each([
    ['accepted', 'Accepted'],
    ['needs_hand', 'Accepted'],
    ['declined', 'Declined'],
  ] as const)(
    'the answer to a request now %s is in its place by time',
    async (status, label) => {
      const t = await withComments(2, {
        status,
        note: 'Hello',
        decisionNote: 'My answer',
        decidedBy: '901',
        // Later than everything: not the time of the answer.
        updatedAt: minute(60),
      });
      t.answers.set('7', { by: ME, at: new Date(minute(1).getTime() + 1) });
      const thread = threadOf((await t.get(PAGE)).text);
      expect([...thread.earlier, ...thread.shown]).toEqual([
        'Hello',
        'Message 1.',
        'My answer',
        'Message 2.',
      ]);
      expect(thread.text).toMatch(
        new RegExp(`Dee ${label} Tue, Dec 1, 2026, 10:01 AM My answer`),
      );
    },
  );

  it('an answer without a note, or no notes at all, adds nothing', async () => {
    for (const status of ['accepted', 'declined'] as const) {
      // eslint-disable-next-line no-await-in-loop -- one app at a time
      const t = await withComments(0, { status });
      t.answers.set('7', { by: ME, at: NOW });
      // eslint-disable-next-line no-await-in-loop -- see above
      const thread = threadOf((await t.get(PAGE)).text);
      expect(thread.shown).toEqual([]);
      expect(thread.text).not.toContain('Volunteer Tue');
    }
  });

  it('uses the signed-in host’s own name for their answer', async () => {
    const t = await cohostApp({
      who: HOST_ME,
      events: [mine({ hosts: [{ id: ME, name: 'Other name' }] })],
      requests: [cohostRequest({ status: 'accepted', decisionNote: 'Yes' })],
    });
    t.answers.set('7', { by: ME, at: NOW });
    const { text } = threadOf((await t.get(PAGE)).text);
    expect(text).toContain('Dee Accepted');
    expect(text).not.toContain('Other name');
  });

  it('a history that cannot be read is a 503, with no part of the thread', async () => {
    const t = await withComments(1, {
      status: 'accepted',
      note: 'Hello',
      decisionNote: 'My answer',
    });
    t.store.answer.mockRejectedValue(new Error('down'));
    const { status, text } = await t.get(PAGE);
    expect(status).toBe(503);
    expect(squash(text)).toContain("Co-hosting can't be read or saved");
    for (const part of ['Hello', 'Message 1.', 'My answer', 'A host']) {
      expect(text).not.toContain(part);
    }
  });

  it('names the host from the event, else says "A host"', async () => {
    const asVolunteer = async (by: string) => {
      const t = await cohostApp({
        who: MEMBER,
        events: [event()],
        requests: [
          cohostRequest({
            meetupMemberId: ME,
            status: 'declined',
            decisionNote: 'Sorry',
          }),
        ],
      });
      t.answers.set('7', { by, at: NOW });
      return threadOf((await t.get(PAGE)).text).text;
    };
    expect(await asVolunteer('900')).toContain('Sample Host Declined');
    expect(await asVolunteer('901')).toContain('A host Declined');
  });

  it('with equal times: the note, the comments as posted, then the answer', async () => {
    const t = await withComments(2, {
      status: 'accepted',
      note: 'Hello',
      decisionNote: 'Yes',
    });
    t.answers.set('7', { by: ME, at: NOW });
    t.thread.forEach((c) => {
      c.createdAt = NOW;
    });
    const thread = threadOf((await t.get(PAGE)).text);
    expect([...thread.earlier, ...thread.shown]).toEqual([
      'Hello',
      'Message 1.',
      'Message 2.',
      'Yes',
    ]);
  });

  it('a note of an accept that did not go through is not in it', async () => {
    const t = await withComments(0);
    t.live.set('1', { ...t.live.get('1'), hostIds: [ME, '1', '2', '3', '4'] });
    const res = await t.post('/cohost/accept', { ...FORM, note: 'Welcome!' });
    expect(threadOf(res.text).shown).toEqual([]);
    expect(threadOf((await t.get(PAGE)).text).shown).toEqual([]);
    // It is back in the form instead.
    expect(res.text).toMatch(/<textarea\s+name="note"[^>]*>\s*Welcome!</);
  });
});
