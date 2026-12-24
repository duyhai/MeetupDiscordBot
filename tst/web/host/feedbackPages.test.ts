import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FeedbackAsk } from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import {
  FeedbackPageDeps,
  feedbackOnHome,
  registerFeedbackPages,
} from '../../../src/web/host/feedbackPages.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import { memoryFeedbackStore } from '../../lib/hostingPath/feedbackFakes.js';
import { HOST_ME, ME, MEMBER, squash } from './cohostFakes.js';
import {
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(() => closeServers());

// Wednesday 2026-12-23, noon Pacific.
const NOW = new Date('2026-12-23T20:00:00Z');
const FORM = '/path/feedback';
const HOSTILE = '<script>alert(1)</script><b>bold</b>';

async function setup(
  options: {
    who?: typeof HOST_ME;
    asks?: Partial<FeedbackAsk>[];
    deps?: Partial<FeedbackPageDeps>;
    now?: Date;
    /** The flag includes the signed-in person (pathPage sets this in production). */
    showPath?: boolean;
  } = {},
) {
  const memory = memoryFeedbackStore(
    new Date('2026-12-01T00:00:00Z'),
    options.asks ?? [{}],
  );
  const tellNote = vi.fn(
    async (_aboutId: string, _event: { id: string; title: string }) =>
      undefined,
  );
  const deps: FeedbackPageDeps = {
    store: async () => memory.store,
    names: async () =>
      new Map([
        ['111', 'Sample Ben'],
        ['6161', 'Sample Dee'],
      ]),
    active: async () => true,
    canRead: async () => true,
    tellNote,
    now: () => options.now ?? NOW,
    deadlineMs: 50,
    ...options.deps,
  };
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? HOST_ME),
    pages: (router) => {
      router.use((_req, res, next) => {
        res.locals.showPath = options.showPath ?? false;
        next();
      });
      registerHostPages(router, {
        events: { fetchGroupEvents: async () => [], now: () => NOW },
        feedback: (res, query) => feedbackOnHome(deps, res, query),
      });
      registerFeedbackPages(router, deps);
    },
  });
  const sid = await signInWithDiscord(req);
  const raw = [...cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
  const get = (to: string) => req.get(`/host${to}`).set('Cookie', sid);
  const post = (body: Record<string, string>, csrf: string = csrfToken) =>
    req
      .post(`/host${FORM}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrf, ask: '1', version: '1', ...body });
  return { ...memory, get, post, tellNote };
}

describe('Home', () => {
  it.each([
    ['a host', HOST_ME],
    ['a member session', MEMBER],
  ])('shows a row for each open ask, for %s', async (_who, who) => {
    const { get } = await setup({
      who,
      asks: [
        {},
        { eventId: '901', eventTitle: 'Sample hike', aboutId: '222' },
        { eventId: '902', askedId: '9999' },
      ],
    });
    const res = await get('');
    const text = squash(res.text);
    expect(res.status).toBe(200);
    expect(text).toContain('Needs you');
    expect(text).toContain('How did Sample Ben do as a co-host?');
    expect(text).toContain(
      'Sample noodle night · Mon, Dec 21, 2026 · one question, only leadership sees it',
    );
    // No name on record: still a row.
    expect(text).toContain('How did your co-host do?');
    expect(text).not.toContain('your co-host do as a co-host');
    expect(res.text).toContain('href="/host/path/feedback?ask=1"');
    expect(res.text).toContain('href="/host/path/feedback?ask=2"');
    expect(res.text).not.toContain('ask=3');
    // A host: in the one list under the greeting, counted with the rest.
    // A member has no list of their own, so the card comes first.
    const first = res.text.indexOf('Needs you');
    if (_who === 'a host') {
      expect(first).toBeGreaterThan(res.text.indexOf('Hi, '));
      expect(text).toContain('2 things need you');
      expect(res.text.match(/>Needs you</g)).toHaveLength(1);
      expect(res.text).toContain(
        '<section class="card needs" aria-labelledby="needs-you">',
      );
      // One kind only: its heading still shows.
      expect(res.text.match(/needs-group/g)).toHaveLength(1);
    } else {
      expect(first).toBeLessThan(res.text.indexOf('Hi, '));
    }
  });

  it('shows no card when nothing is open, answered, closed, or the flag is Off', async () => {
    const none = await setup({ asks: [] });
    expect((await none.get('')).text).not.toContain('Needs you');
    const answered = await setup({
      asks: [{ answer: 'yes', answeredAt: NOW }],
    });
    expect((await answered.get('')).text).not.toContain('Needs you');
    const closed = await setup({ asks: [{ closesAt: NOW }] });
    expect((await closed.get('')).text).not.toContain('Needs you');
    const off = await setup({ deps: { active: async () => false } });
    expect((await off.get('')).text).not.toContain('Needs you');
  });

  it('keeps a quiet line for an answer that can still be changed', async () => {
    const { get } = await setup({
      asks: [
        { answer: 'yes', answeredAt: NOW },
        {
          eventId: '901',
          aboutId: '222',
          answer: 'yes',
          answeredAt: NOW,
          closesAt: NOW,
        },
      ],
    });
    const res = await get('');
    const text = squash(res.text);
    expect(text).not.toContain('Needs you');
    expect(text).toContain('You answered about Sample Ben .');
    expect(text).toContain('You can change it until Jan 4.');
    expect(res.text).toContain('href="/host/path/feedback?ask=1"');
    // Closed ones are gone.
    expect(res.text).not.toContain('ask=2');
    expect(res.text).not.toContain('>Answer<');
  });

  it('shows waiting questions and answered ones together', async () => {
    const { get } = await setup({
      asks: [
        { eventId: '901', aboutId: '222' },
        { answer: 'yes', answeredAt: NOW },
      ],
    });
    const text = squash((await get('')).text);
    expect(text).toContain('Needs you');
    expect(text).toContain('How did your co-host do?');
    expect(text).toContain('You answered about Sample Ben .');
  });

  it('says so when it cannot be read, and the rest of Home still shows', async () => {
    const { get } = await setup({
      deps: {
        store: async () => {
          throw new Error('database down');
        },
      },
    });
    const res = await get('');
    expect(res.status).toBe(200);
    expect(squash(res.text)).toContain(
      "We can't check for feedback questions right now.",
    );
    expect(res.text).toContain('Hi, ');
  });

  it('escapes the event title and the name', async () => {
    const { get } = await setup({
      asks: [{ eventTitle: HOSTILE }],
      deps: { names: async () => new Map([['111', HOSTILE]]) },
    });
    const { text } = await get('');
    expect(text).toContain('Needs you');
    expect(text).not.toContain('<script>alert');
    expect(text).not.toContain('<b>bold');
  });
});

describe('a note left for you, on Home', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const note = (over: Partial<FeedbackAsk> = {}): Partial<FeedbackAsk> => ({
    eventId: '900',
    eventTitle: 'Sample noodle night',
    aboutId: ME,
    askedId: '6161',
    answer: 'not-yet',
    answeredAt: NOW,
    privateNote: 'PRIVATE words',
    sharedNote: 'SHARED words',
    sharedAt: NOW,
    version: 2,
    ...over,
  });

  it.each([
    ['a host', HOST_ME],
    ['a member session', MEMBER],
  ])('shows %s a row with a link to their page', async (_who, who) => {
    const { get } = await setup({ who, showPath: true, asks: [note()] });
    const res = await get('');
    const text = squash(res.text);
    // A kind note is not a task: its own card, not under "Needs you".
    expect(text).not.toContain('Needs you');
    expect(res.text).not.toContain('needs-you');
    expect(res.text).toContain('class="card note-for-you"');
    expect(text).toContain('Sample Dee left you a note');
    expect(text).toContain('About Sample noodle night');
    expect(res.text).toMatch(
      /<a class="button" href="\/host\/path"\s*>Read it<\/a/,
    );
    // Home never carries the note itself, the answer or the private comment.
    expect(res.text).not.toMatch(/SHARED|PRIVATE|Not yet/);
    expect(res.text).not.toContain('feedback?ask=');
  });

  it('is shown for 14 days', async () => {
    const at = async (days: number) => {
      const { get } = await setup({
        showPath: true,
        asks: [note({ sharedAt: new Date(NOW.getTime() - days * DAY) })],
      });
      return (await get('')).text;
    };
    expect(await at(14 - 1 / 1440)).toContain('left you a note');
    expect(await at(14)).not.toContain('left you a note');
    expect(await at(14)).not.toContain('Needs you');
  });

  it('says "A host" when the name is not on record, and escapes the title', async () => {
    const { get } = await setup({
      showPath: true,
      asks: [note({ askedId: '7171', eventTitle: HOSTILE })],
    });
    const res = await get('');
    expect(squash(res.text)).toContain('A host left you a note');
    expect(res.text).not.toContain('<script>alert(1)</script>');
  });

  it('is not shown, or read, for someone who cannot open the page', async () => {
    const { get, store } = await setup({ showPath: false, asks: [note()] });
    const notesFor = vi.spyOn(store, 'notesFor');
    expect((await get('')).text).not.toContain('left you a note');
    expect(notesFor).not.toHaveBeenCalled();
  });

  it('says nothing when there is no note, or the note is for someone else', async () => {
    const { get } = await setup({
      showPath: true,
      asks: [
        note({ sharedNote: null, sharedAt: null }),
        note({ eventId: '901', aboutId: '222' }),
      ],
    });
    const { text } = await get('');
    expect(text).not.toContain('left you a note');
    expect(text).not.toContain('Needs you');
  });

  it('sits after the questions still to answer, outside their card', async () => {
    const { get } = await setup({ showPath: true, asks: [{}, note()] });
    const { text } = await get('');
    expect(text.match(/>Needs you</g)).toHaveLength(1);
    const needs = text.indexOf('<section class="card needs"');
    const own = text.indexOf('class="card note-for-you"');
    expect(needs).toBeGreaterThan(-1);
    expect(own).toBeGreaterThan(needs);
    expect(text.indexOf('do as a co-host?')).toBeLessThan(own);
    expect(text.indexOf('left you a note')).toBeGreaterThan(own);
  });

  it('shows with an answer that can still be changed', async () => {
    const { get } = await setup({
      showPath: true,
      asks: [{ answer: 'yes', answeredAt: NOW }, note()],
    });
    const text = squash((await get('')).text);
    expect(text).not.toContain('Needs you');
    expect(text).toContain('You answered about Sample Ben .');
    expect(text).toContain('Sample Dee left you a note');
  });

  it('says so when the notes cannot be read', async () => {
    const { get, store } = await setup({ showPath: true, asks: [note()] });
    store.notesFor = async () => {
      throw new Error('db down');
    };
    const res = await get('');
    expect(res.status).toBe(200);
    expect(res.text).toContain("We can't check for feedback questions");
    expect(res.text).toContain('Hi, ');
  });
});

describe('telling the co-host about a note', () => {
  const body = {
    answer: 'support',
    private_note: 'PRIVATE words',
    shared_note: 'SHARED words',
  };
  const EVENT = { id: '900', title: 'Sample noodle night' };

  it('sends one message when the note is saved, and none for the review', async () => {
    const { post, tellNote } = await setup();
    await post(body);
    expect(tellNote).not.toHaveBeenCalled();
    const sent = await post({ ...body, confirmed: '1' });
    expect(sent.status).toBe(303);
    expect(tellNote).toHaveBeenCalledTimes(1);
    // Who and which event; the handler is never given the text.
    expect(tellNote).toHaveBeenCalledWith('111', EVENT);
    expect(JSON.stringify(tellNote.mock.calls)).not.toMatch(/SHARED|PRIVATE/);
  });

  it('sends none for a changed answer, or a second click on Send', async () => {
    const { post, tellNote, rows } = await setup();
    await post({ ...body, confirmed: '1' });
    // The double click: the same form again.
    await post({ ...body, confirmed: '1' });
    // A changed answer, later.
    const changed = await post({ version: '2', answer: 'yes' });
    expect(changed.status).toBe(303);
    expect(rows[0].answer).toBe('yes');
    expect(tellNote).toHaveBeenCalledTimes(1);
  });

  it('sends none without a note, or when the note is refused', async () => {
    const without = await setup();
    await without.post({ answer: 'yes' });
    expect(without.tellNote).not.toHaveBeenCalled();
    const refused = await setup({ deps: { canRead: async () => false } });
    await refused.post({ ...body, confirmed: '1' });
    expect(refused.tellNote).not.toHaveBeenCalled();
    expect(refused.rows[0].sharedNote).toBeNull();
  });

  it('sends none when the note was not saved', async () => {
    // A stale tab: the answer changed elsewhere, so nothing of this is stored.
    const { post, tellNote, rows } = await setup({
      asks: [{ version: 2, answer: 'yes', answeredAt: NOW }],
    });
    const sent = await post({ ...body, version: '1', confirmed: '1' });
    expect(sent.headers.location).toContain('result=stale');
    expect(rows[0].sharedNote).toBeNull();
    expect(tellNote).not.toHaveBeenCalled();
  });

  it('still saves and thanks when the sender throws at once', async () => {
    const { post, rows } = await setup({
      deps: {
        tellNote: () => {
          throw new Error('not ready');
        },
      },
    });
    const sent = await post({ ...body, confirmed: '1' });
    expect(sent.status).toBe(303);
    expect(sent.headers.location).toBe('/host?feedback=saved');
    expect(rows[0].sharedNote).toBe('SHARED words');
  });

  it('still saves and thanks when the message cannot be sent', async () => {
    const { post, rows } = await setup({
      deps: {
        tellNote: async () => {
          throw new Error('discord down');
        },
      },
    });
    const sent = await post({ ...body, confirmed: '1' });
    expect(sent.headers.location).toBe('/host?feedback=saved');
    expect(rows[0].sharedNote).toBe('SHARED words');
  });
});

describe('the form', () => {
  it("gives the same 404 for an unknown ask, someone else's, and one about you", async () => {
    const { get, post } = await setup({
      asks: [{ askedId: '9999' }, { aboutId: ME, askedId: '9999' }],
    });
    const pages = await Promise.all([
      get(`${FORM}?ask=77`),
      get(`${FORM}?ask=1`),
      get(`${FORM}?ask=2`),
      get(`${FORM}?ask=abc`),
      get(FORM),
    ]);
    // The same page but for the per-response nonce.
    const body = (text: string) => text.replace(/nonce="[^"]+"/g, '');
    pages.forEach((res) => {
      expect(res.status).toBe(404);
      expect(body(res.text)).toBe(body(pages[0].text));
    });
    const sent = await post({ ask: '1', answer: 'yes' });
    expect(sent.status).toBe(404);
  });

  it('gives the normal 404 for an ask that was deleted after 12 months', async () => {
    const { get, post, rows } = await setup();
    expect((await get(`${FORM}?ask=1`)).status).toBe(200);
    rows.splice(0);
    const [gone, unknown] = await Promise.all([
      get(`${FORM}?ask=1`),
      get(`${FORM}?ask=77`),
    ]);
    const body = (text: string) => text.replace(/nonce="[^"]+"/g, '');
    expect(gone.status).toBe(404);
    expect(body(gone.text)).toBe(body(unknown.text));
    expect((await post({ ask: '1', answer: 'yes' })).status).toBe(404);
  });

  it('is a 404 with the flag Off, and saves nothing', async () => {
    const { get, post, rows } = await setup({
      deps: { active: async () => false },
    });
    expect((await get(`${FORM}?ask=1`)).status).toBe(404);
    expect((await post({ answer: 'yes' })).status).toBe(404);
    expect(rows[0].answer).toBeNull();
  });

  it('asks the question in two parts, and says who reads each', async () => {
    const { get } = await setup();
    const res = await get(`${FORM}?ask=1`);
    const text = squash(res.text);
    expect(res.status).toBe(200);
    expect(text).toContain('Sample noodle night · Mon, Dec 21');
    expect(text).toContain('How did Sample Ben do?');
    expect(text).toContain('For leadership only');
    expect(text).toContain("Sample Ben can't see this part.");
    expect(text).toContain(
      'Would you be comfortable with them hosting on their own?',
    );
    ['Yes', 'With some support', 'Not yet', "They didn't come"].forEach(
      (label) => expect(text).toContain(label),
    );
    expect(text).toContain('Anything leadership should know?');
    expect(text).toContain('A note for Sample Ben');
    expect(text).toContain(
      "Sample Ben reads this, and leadership can see it too. Don't put your answer here.",
    );
    expect(text).toContain(
      "You can change your answer until Jan 4. A note can't be changed once it is sent.",
    );
    expect(res.text).not.toContain(' checked');
  });

  it('has no second box when the co-host cannot open their page, and refuses a note for them', async () => {
    const { get, post, rows } = await setup({
      deps: { canRead: async () => false },
    });
    const text = squash((await get(`${FORM}?ask=1`)).text);
    expect(text).not.toContain('A note for');
    expect(text).toContain('Only leadership reads this.');
    expect(text).toContain('You can change your answer until Jan 4.');
    const sent = await post({
      answer: 'yes',
      shared_note: 'Hello',
      confirmed: '1',
    });
    expect(sent.status).toBe(400);
    expect(rows[0].answer).toBeNull();
  });

  it('has no second box when the co-host cannot be checked', async () => {
    const { get } = await setup({
      deps: {
        canRead: async () => {
          throw new Error('flags down');
        },
      },
    });
    const res = await get(`${FORM}?ask=1`);
    expect(res.status).toBe(200);
    expect(squash(res.text)).not.toContain('A note for');
  });

  it('saves at once when the second box is empty, and thanks them on Home', async () => {
    const { post, get, rows } = await setup();
    const sent = await post({
      answer: 'support',
      private_note: '  Needed help with the list.\r\n',
      shared_note: '   ',
    });
    expect(sent.status).toBe(303);
    expect(sent.headers.location).toBe('/host?feedback=saved');
    expect(rows[0]).toMatchObject({
      answer: 'support',
      privateNote: 'Needed help with the list.',
      sharedNote: null,
      answeredAt: NOW,
      version: 2,
    });
    const home = squash((await get('?feedback=saved')).text);
    expect(home).toContain('Thanks. Leadership can read your answer.');
    expect(home).not.toContain('Needs you');
  });

  it('keeps both notes when no answer was picked', async () => {
    const { post, rows } = await setup();
    const res = await post({
      private_note: 'Kept private text',
      shared_note: 'Kept shared text',
    });
    expect(res.status).toBe(400);
    expect(squash(res.text)).toContain('Pick an answer.');
    expect(res.text).toContain('Kept private text</textarea>');
    expect(res.text).toContain('Kept shared text</textarea>');
    expect(rows[0].answer).toBeNull();
  });

  it('refuses an answer that is not one of the four', async () => {
    const { post, rows } = await setup();
    expect((await post({ answer: 'maybe' })).status).toBe(400);
    expect(rows[0].answer).toBeNull();
  });

  it.each(['private_note', 'shared_note'])(
    'refuses 1,001 characters in %s, and accepts 1,000',
    async (name) => {
      const { post, rows } = await setup();
      const long = await post({
        answer: 'yes',
        [name]: 'x'.repeat(1001),
        confirmed: '1',
      });
      expect(long.status).toBe(400);
      expect(squash(long.text)).toContain('Please use up to 1000 characters.');
      expect(rows[0].answer).toBeNull();
      const ok = await post({
        answer: 'yes',
        [name]: 'x'.repeat(1000),
        confirmed: '1',
      });
      expect(ok.status).toBe(303);
    },
  );

  it('refuses a missing CSRF token', async () => {
    const { post, rows } = await setup();
    expect((await post({ answer: 'yes' }, '')).status).toBe(403);
    expect(rows[0].answer).toBeNull();
  });

  it('shows the review and saves nothing until it is confirmed', async () => {
    const { post, rows } = await setup();
    const body = {
      answer: 'support',
      private_note: 'PRIVATE words',
      shared_note: 'SHARED words',
    };
    const review = await post(body);
    expect(review.status).toBe(200);
    expect(rows[0].answer).toBeNull();
    const text = squash(review.text);
    expect(text).toContain('Check who reads what');
    expect(text).toContain('Nothing is sent yet.');
    // Each text under the right reader.
    const leadership = text.indexOf('Only leadership reads');
    const cohost = text.indexOf('Sample Ben reads');
    expect(leadership).toBeGreaterThan(-1);
    expect(cohost).toBeGreaterThan(leadership);
    expect(text.indexOf('With some support')).toBeGreaterThan(leadership);
    expect(text.indexOf('With some support')).toBeLessThan(cohost);
    expect(text.indexOf('PRIVATE words')).toBeGreaterThan(leadership);
    expect(text.indexOf('PRIVATE words')).toBeLessThan(cohost);
    expect(text.indexOf('SHARED words')).toBeGreaterThan(cohost);
    expect(text).toContain('Leadership can see this note too.');
    expect(review.text).toContain('name="confirmed" value="1"');

    const sent = await post({ ...body, confirmed: '1' });
    expect(sent.status).toBe(303);
    expect(rows[0]).toMatchObject({
      answer: 'support',
      privateNote: 'PRIVATE words',
      sharedNote: 'SHARED words',
      sharedAt: NOW,
    });
  });

  it('gives everything back on Change it', async () => {
    const { post, rows } = await setup();
    const res = await post({
      answer: 'not-yet',
      private_note: 'PRIVATE words',
      shared_note: 'SHARED words',
      change: '1',
      confirmed: '1',
    });
    expect(res.status).toBe(200);
    expect(rows[0].answer).toBeNull();
    expect(res.text).toContain('PRIVATE words</textarea>');
    expect(res.text).toContain('SHARED words</textarea>');
    expect(res.text).toMatch(/value="not-yet"\s+checked/);
    expect(squash(res.text)).toContain('How did Sample Ben do?');
  });

  it('escapes both notes, on the form and on the review', async () => {
    const { post } = await setup();
    const review = await post({
      answer: 'yes',
      private_note: HOSTILE,
      shared_note: HOSTILE,
    });
    expect(review.text).not.toContain('<script>alert');
    expect(review.text).not.toContain('<b>bold');
    expect(squash(review.text)).toContain('Check who reads what');
    const form = await post({ private_note: HOSTILE, shared_note: HOSTILE });
    expect(form.text).not.toContain('<script>alert');
  });

  it('shows the saved answer when opened again, with the note already sent and no box for another', async () => {
    const { get, post, rows } = await setup({
      asks: [
        {
          answer: 'not-yet',
          privateNote: 'PRIVATE words',
          sharedNote: 'SHARED words',
          sharedAt: NOW,
          answeredAt: NOW,
          version: 2,
        },
      ],
    });
    const res = await get(`${FORM}?ask=1`);
    expect(res.text).toMatch(/value="not-yet"\s+checked/);
    expect(res.text).toContain('PRIVATE words</textarea>');
    expect(res.text).not.toContain('name="shared_note"');
    expect(squash(res.text)).toContain('SHARED words');
    expect(squash(res.text)).toContain("It can't be changed.");
    // The answer can change; the note stays.
    const sent = await post({ version: '2', answer: 'yes' });
    expect(sent.status).toBe(303);
    expect(rows[0]).toMatchObject({
      answer: 'yes',
      privateNote: null,
      sharedNote: 'SHARED words',
    });
    // A second note is refused, not ignored.
    const again = await post({
      version: '3',
      answer: 'yes',
      shared_note: 'Another',
      confirmed: '1',
    });
    expect(again.status).toBe(400);
  });

  it('is read-only after it closes', async () => {
    const closed = { closesAt: NOW, answer: 'support' as const };
    const { get, post, rows } = await setup({
      asks: [{ ...closed, privateNote: 'PRIVATE words', answeredAt: NOW }],
    });
    const res = await get(`${FORM}?ask=1`);
    const text = squash(res.text);
    expect(res.status).toBe(200);
    expect(text).toContain('This question is closed.');
    expect(text).toContain('With some support');
    expect(text).toContain('PRIVATE words');
    expect(res.text).not.toContain('<textarea');
    expect(res.text).not.toContain('type="radio"');
    const sent = await post({ answer: 'yes' });
    expect(sent.status).toBe(303);
    expect(sent.headers.location).toBe('/host/path/feedback?ask=1');
    expect(rows[0].answer).toBe('support');
    // Not even the review is shown for it.
    const noted = await post({ answer: 'yes', shared_note: 'Too late' });
    expect(noted.status).toBe(303);
    expect(rows[0].sharedNote).toBeNull();
  });

  it('says so when the answer changed in another tab', async () => {
    const { get, post, rows } = await setup({ asks: [{ version: 4 }] });
    const sent = await post({ version: '3', answer: 'yes' });
    expect(sent.status).toBe(303);
    expect(sent.headers.location).toBe(
      '/host/path/feedback?ask=1&result=stale',
    );
    expect(rows[0].answer).toBeNull();
    expect(squash((await get(`${FORM}?ask=1&result=stale`)).text)).toContain(
      'Nothing was saved.',
    );
  });

  it('keeps the version the form was opened with through the review, Change it and a refused send', async () => {
    // Opened at version 3; another tab saved since, so the ask is at 4.
    const { post, rows } = await setup({
      asks: [{ version: 4, answer: 'yes', answeredAt: NOW }],
    });
    const body = {
      version: '3',
      answer: 'not-yet',
      shared_note: 'SHARED words',
    };
    const VERSION_3 = /name="version"\s+value="3"/;
    const review = await post(body);
    expect(squash(review.text)).toContain('Check who reads what');
    expect(review.text).toMatch(VERSION_3);
    expect((await post({ ...body, change: '1' })).text).toMatch(VERSION_3);
    expect((await post({ ...body, answer: '' })).text).toMatch(VERSION_3);
    const sent = await post({ ...body, confirmed: '1' });
    expect(sent.headers.location).toBe(
      '/host/path/feedback?ask=1&result=stale',
    );
    expect(rows[0]).toMatchObject({ answer: 'yes', sharedNote: null });
  });

  it('thanks them once for a double click on Send', async () => {
    const { post, rows } = await setup();
    const body = { answer: 'support', private_note: 'PRIVATE words' };
    const first = await post(body);
    const second = await post(body);
    expect(first.headers.location).toBe('/host?feedback=saved');
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe('/host?feedback=saved');
    expect(rows[0].version).toBe(2);
  });

  it('thanks them once for a double click on Send with a note', async () => {
    const { post, rows } = await setup();
    const body = {
      answer: 'support',
      shared_note: 'SHARED words',
      confirmed: '1',
    };
    await post(body);
    const second = await post(body);
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe('/host?feedback=saved');
    expect(rows[0]).toMatchObject({ sharedNote: 'SHARED words', version: 2 });
  });

  it.each([
    [
      'the note for the co-host',
      { shared_note: 'OTHER words', confirmed: '1' },
    ],
    ['the comment for leadership', { private_note: 'OTHER words' }],
  ])('does not thank a stale tab when only %s differs', async (_what, over) => {
    const { post, rows } = await setup({
      asks: [
        {
          version: 2,
          answer: 'support',
          privateNote: 'PRIVATE words',
          sharedNote: 'SHARED words',
          sharedAt: NOW,
          answeredAt: NOW,
        },
      ],
    });
    const sent = await post({
      version: '1',
      answer: 'support',
      private_note: 'PRIVATE words',
      shared_note: 'SHARED words',
      ...over,
    });
    expect(sent.headers.location).not.toBe('/host?feedback=saved');
    expect(rows[0]).toMatchObject({
      privateNote: 'PRIVATE words',
      sharedNote: 'SHARED words',
      version: 2,
    });
  });

  it('thanks both of two sends that overlap', async () => {
    // Both loaded the ask before either saved; the second finds it stale.
    const { post, rows, store } = await setup();
    const { get } = store;
    let loads = 0;
    store.get = async (id) => {
      loads += 1;
      const found = await get(id);
      // The second request's first read is the ask as it was.
      return loads === 2 && found
        ? { ...found, version: 1, answer: null, answeredAt: null }
        : found;
    };
    const body = { answer: 'support', private_note: 'PRIVATE words' };
    await post(body);
    const second = await post(body);
    expect(second.headers.location).toBe('/host?feedback=saved');
    expect(rows[0].version).toBe(2);
  });

  it.each(['abc', '1.5', '-1', '99999999999999999999', ''])(
    'ends on the stale notice for a version of "%s"',
    async (version) => {
      const { post, rows, store } = await setup();
      // The database refuses a number it cannot hold: it must not be asked.
      const answer = vi.spyOn(store, 'answer');
      const sent = await post({ version, answer: 'yes' });
      expect(answer).not.toHaveBeenCalled();
      expect(sent.status).toBe(303);
      expect(sent.headers.location).toBe(
        '/host/path/feedback?ask=1&result=stale',
      );
      expect(rows[0].answer).toBeNull();
    },
  );

  it('still refuses a stale tab whose answer differs from the stored one', async () => {
    const { post, rows } = await setup({
      asks: [{ version: 2, answer: 'yes', answeredAt: NOW }],
    });
    const sent = await post({ version: '1', answer: 'not-yet' });
    expect(sent.headers.location).toBe(
      '/host/path/feedback?ask=1&result=stale',
    );
    expect(rows[0].answer).toBe('yes');
  });

  it('says it is unavailable when the store fails, on the page and on saving', async () => {
    const { get, post } = await setup({
      deps: {
        store: async () => {
          throw new Error('database down');
        },
      },
    });
    const page = await get(`${FORM}?ask=1`);
    expect(page.status).toBe(503);
    expect(squash(page.text)).toContain("can't be read or saved right now");
    expect((await post({ answer: 'yes' })).status).toBe(503);
  });

  it('lets a member session answer', async () => {
    const { post, rows } = await setup({ who: MEMBER });
    expect((await post({ answer: 'absent' })).status).toBe(303);
    expect(rows[0].answer).toBe('absent');
  });
});
