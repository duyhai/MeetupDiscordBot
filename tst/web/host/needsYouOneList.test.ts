import { afterEach, describe, expect, it } from 'vitest';

import {
  FeedbackOnHome,
  FeedbackPageDeps,
  NO_FEEDBACK,
  feedbackBlock,
  feedbackOnHome,
} from '../../../src/web/host/feedbackPages.js';
import { hostLayout } from '../../../src/web/host/hostLayout.js';
import { memoryFeedbackStore } from '../../lib/hostingPath/feedbackFakes.js';
import { html, pageLink } from '../../../src/web/html.js';
import { STYLE } from '../../../src/web/pages.js';
import {
  HOST_ME,
  cohostApp,
  cohostRequest,
  mine,
  squash,
} from './cohostFakes.js';
import { closeServers } from './hostHarness.js';

afterEach(closeServers);

const open = [{ eventId: '1', spots: 2, version: 1 }];
const ben = () =>
  cohostRequest({ id: '8', meetupMemberId: '5002', memberName: 'Sample Ben' });
const cat = () =>
  cohostRequest({ id: '9', meetupMemberId: '5003', memberName: 'Sample Cat' });

/** A feedback question, as feedbackOnHome writes its row. */
const question = (name: string, id: number) =>
  html`<li class="needs-row">
    <div class="needs-what">
      <strong>How did ${name} do as a co-host?</strong>
      <span class="muted"
        >Sample hike · one question, only leadership sees it</span
      >
    </div>
    <a
      class="button"
      href="${pageLink('/host/path/feedback', { ask: String(id) })}"
      >Answer</a
    >
  </li>`;

const parts = (over: Partial<FeedbackOnHome> = {}): FeedbackOnHome => ({
  top: '',
  rows: [],
  answered: [],
  noteCard: '',
  read: true,
  ...over,
});

async function home(options: Parameters<typeof cohostApp>[0]) {
  const { get } = await cohostApp({
    who: HOST_ME,
    events: [mine()],
    openings: open,
    ...options,
  });
  const page = (await get('')).text;
  const list =
    /<section class="card needs"[\s\S]*?<\/section>/.exec(page)?.[0] ?? '';
  return { page, list, text: squash(list) };
}

describe('one "Needs you" list on a host\'s Home', () => {
  it('both kinds: one card, one count, co-host requests first, a heading per kind', async () => {
    const { page, list, text } = await home({
      requests: [ben(), cat()],
      feedback: parts({ rows: [question('Sample Dee', 1)] }),
    });
    expect(page.match(/>Needs you</g)).toHaveLength(1);
    expect(page).not.toContain('class="card needs-you"');
    expect(squash(page)).toContain('3 things need you');
    // The number on Home in the nav is the same number.
    expect(page).toMatch(/>3<span class="sr-only"> waiting for you<\/span>/);
    expect(
      [...list.matchAll(/<h3 class="needs-group">([^<]+)<\/h3>/g)].map(
        (m) => m[1],
      ),
    ).toEqual(['Co-host requests', 'Feedback questions']);
    expect(text.indexOf('Sample Ben wants to co-host with you')).toBeLessThan(
      text.indexOf('How did Sample Dee do as a co-host?'),
    );
    expect(list.match(/<li[\s>]/g)).toHaveLength(3);
    // The list comes after the greeting.
    expect(page.indexOf('>Needs you<')).toBeGreaterThan(page.indexOf('Hi, '));
  });

  it.each([
    [
      'co-host requests',
      { requests: [ben()], feedback: parts() },
      'Sample Ben wants to co-host with you',
    ],
    [
      'feedback questions',
      { requests: [], feedback: parts({ rows: [question('Sample Dee', 1)] }) },
      'How did Sample Dee do as a co-host?',
    ],
  ])(
    'only %s: the list with no heading over it',
    async (_kind, options, row) => {
      const { page, list, text } = await home(options);
      expect(text).toContain(row);
      expect(list).not.toContain('needs-group');
      expect(squash(page)).toContain('1 thing needs you');
      expect(list.match(/<li[\s>]/g)).toHaveLength(1);
    },
  );

  it('nothing waiting: no list, no count, no number in the nav', async () => {
    const { page, list } = await home({ requests: [], feedback: parts() });
    expect(list).toBe('');
    expect(page).not.toContain('>Needs you<');
    expect(page).not.toContain('need you');
    expect(page).not.toContain('waiting for you');
  });

  it('a note a host left them is never in the list or the count', async () => {
    const noteCard = html`<div class="card note-for-you">
      <ul class="needs-list">
        <li class="needs-row">Sample Dee left you a note</li>
      </ul>
    </div>`;
    const alone = await home({ requests: [], feedback: parts({ noteCard }) });
    expect(alone.list).toBe('');
    expect(alone.page).toContain('class="card note-for-you"');
    expect(alone.page).not.toContain('need you');
    const withList = await home({
      requests: [ben()],
      feedback: parts({ noteCard }),
    });
    expect(withList.list).not.toContain('left you a note');
    expect(squash(withList.page)).toContain('1 thing needs you');
    // After the list, before the events.
    const at = withList.page.indexOf('class="card note-for-you"');
    expect(at).toBeGreaterThan(withList.page.indexOf('</section>'));
    expect(at).toBeLessThan(withList.page.indexOf('id="hosting"'));
  });

  it('an answer that can still be changed: under the list, or alone in a quiet card; not counted', async () => {
    const answered = [
      html`<p class="muted needs-answered-line">
        You answered about Sample Dee.
      </p>`,
    ];
    const under = await home({
      requests: [ben()],
      feedback: parts({ answered }),
    });
    expect(under.text).toContain('You answered about Sample Dee.');
    expect(squash(under.page)).toContain('1 thing needs you');
    expect(under.page).not.toContain('class="card needs-answered"');
    const alone = await home({ requests: [], feedback: parts({ answered }) });
    expect(alone.list).toBe('');
    expect(alone.page).toContain('class="card needs-answered"');
    expect(alone.page).not.toContain('need you');
  });

  it('the thanks and "can\'t check" notes sit under the greeting, above the list', async () => {
    const top = html`<p class="note info">Thanks.</p>`;
    const { page } = await home({
      requests: [ben()],
      feedback: parts({ top }),
    });
    const at = page.indexOf('<p class="note info">Thanks.</p>');
    expect(at).toBeGreaterThan(page.indexOf('Hi, '));
    expect(at).toBeLessThan(page.indexOf('>Needs you<'));
  });

  it('Home without feedback wired is as before', async () => {
    const { page, list } = await home({ requests: [ben()] });
    expect(list).not.toContain('needs-group');
    expect(squash(page)).toContain('1 thing needs you');
  });
});

describe('the list, in detail', () => {
  it('only feedback questions: one list, and no empty one for co-host requests', async () => {
    const { list } = await home({
      requests: [],
      feedback: parts({ rows: [question('Sample Dee', 1)] }),
    });
    expect(list.match(/<ul/g)).toHaveLength(1);
    expect(list).toMatch(/<ul class="needs-list">\s*<li class="needs-row">/);
  });

  it('a note is not in the number on Home in the nav either', async () => {
    const noteCard = html`<div class="card note-for-you"></div>`;
    const { page } = await home({
      requests: [ben()],
      feedback: parts({ rows: [question('Sample Dee', 1)], noteCard }),
    });
    expect(page).toMatch(/>2<span class="sr-only"> waiting for you<\/span>/);
    const alone = await home({ requests: [], feedback: parts({ noteCard }) });
    expect(alone.page).not.toContain('waiting for you');
  });

  it('the number in the nav stops at 99+', () => {
    const nav = (homeCount: number) =>
      hostLayout({
        title: 'Home',
        nonce: 'n',
        user: { username: 'Sample Dee', csrfToken: 'x', role: 'host' },
        current: 'home',
        homeCount,
        body: html`<p>x</p>`,
      });
    expect(nav(99)).toMatch(/class="count"\s*>99<span/);
    expect(nav(100)).toMatch(/class="count"\s*>99\+<span/);
    expect(nav(0)).not.toContain('class="count"');
  });

  it('the real feedback read and the real co-host requests make one list and one count', async () => {
    const now = new Date('2026-12-01T18:00:00Z');
    const memory = memoryFeedbackStore(new Date('2026-11-20T00:00:00Z'), [
      {},
      { eventId: '901', eventTitle: 'Sample hike', aboutId: '222' },
    ]);
    const deps: FeedbackPageDeps = {
      store: async () => memory.store,
      names: async () => new Map([['111', 'Sample Dee']]),
      active: async () => true,
      canRead: async () => true,
      tellNote: async () => undefined,
      now: () => now,
      deadlineMs: 50,
    };
    const { page, list, text } = await home({
      requests: [ben()],
      feedback: (res, query) => feedbackOnHome(deps, res, query),
    });
    expect(squash(page)).toContain('3 things need you');
    expect(page).toMatch(/>3<span class="sr-only"> waiting for you<\/span>/);
    expect(page.match(/>Needs you</g)).toHaveLength(1);
    expect(text.indexOf('Sample Ben wants to co-host with you')).toBeLessThan(
      text.indexOf('How did Sample Dee do as a co-host?'),
    );
    expect(text).toContain('How did your co-host do?');
    // Each "Answer" says what it answers, for a screen reader.
    const names = [
      ...list.matchAll(/<a class="button"[^>]*>([\s\S]*?)<\/a\s*>/g),
    ].map((m) => squash(m[1].replace(/<[^>]*>/g, '')).trim());
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(3);
    expect(names).toContain('Answer about Sample Dee, Sample noodle night');
    expect(names).toContain('Answer about your co-host, Sample hike');
  });

  it('says whether the feedback read really happened', async () => {
    const res = {
      locals: {
        session: { userId: '5001' },
        showPath: false,
        nonce: 'n',
        sid: 's',
      },
    };
    const deps = (over: Partial<FeedbackPageDeps>): FeedbackPageDeps => ({
      store: async () =>
        memoryFeedbackStore(new Date('2026-11-20T00:00:00Z'), []).store,
      names: async () => new Map(),
      active: async () => true,
      canRead: async () => true,
      tellNote: async () => undefined,
      now: () => new Date('2026-12-01T18:00:00Z'),
      deadlineMs: 50,
      ...over,
    });
    const read = async (over: Partial<FeedbackPageDeps>) =>
      feedbackOnHome(deps(over), res as never, {});
    expect((await read({})).read).toBe(true);
    // The flag Off: nothing to read, so nothing is unknown.
    expect((await read({ active: async () => false })).read).toBe(true);
    const failed = await read({
      store: async () => {
        throw new Error('db down');
      },
    });
    expect(failed.read).toBe(false);
    expect(failed.rows).toEqual([]);
    expect(NO_FEEDBACK.read).toBe(true);
    expect(Object.isFrozen(NO_FEEDBACK)).toBe(true);
  });
});

describe("a member's Home keeps its own card", () => {
  it('the block: a "Needs you" card first, the note card after', () => {
    const block = feedbackBlock(
      parts({
        rows: [question('Sample Dee', 1)],
        noteCard: html`<div class="card note-for-you"></div>`,
      }),
    );
    const text = block === '' ? '' : block.value;
    expect(text).toContain('<div class="card needs-you">');
    expect(text.indexOf('needs-you')).toBeLessThan(
      text.indexOf('note-for-you'),
    );
    const empty = feedbackBlock(parts());
    expect(empty === '' ? '' : empty.value.trim()).toBe('');
  });
});

describe("the list's styles", () => {
  it("a kind's heading is small and quiet, with a line above every one but the first", () => {
    expect(STYLE.value).toContain('.card.needs h3.needs-group{');
    expect(STYLE.value).toContain('.card.needs ul+h3.needs-group{');
  });
});
