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

  it('event money: between the two, counted, and in the fold of five', async () => {
    const money = (title: string) =>
      html`<li class="needs-row"><strong>Money for ${title}</strong></li>`;
    const { page, list } = await home({
      requests: [ben(), cat()],
      fees: {
        line: () => '',
        rows: ['A', 'B', 'C', 'D'].map(money),
        read: true,
      },
      feedback: parts({ rows: [question('Sample Dee', 1)] }),
    });
    expect(squash(page)).toContain('7 things need you');
    expect(page).toMatch(/>7<span class="sr-only"> waiting for you<\/span>/);
    const [shown, folded] = list.split('<details');
    const order = [
      'Sample Ben wants',
      'Sample Cat wants',
      'Event money',
      'Money for A',
      'Money for C',
    ].map((text) => squash(shown).indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(squash(folded)).toContain('Show 2 more');
    expect(folded).toContain('Money for D');
    expect(folded).toContain('How did Sample Dee do');
  });

  it.each([
    [
      'co-host requests',
      { requests: [ben()], feedback: parts() },
      'Sample Ben wants to co-host with you',
      'Co-host requests',
    ],
    [
      'feedback questions',
      { requests: [], feedback: parts({ rows: [question('Sample Dee', 1)] }) },
      'How did Sample Dee do as a co-host?',
      'Feedback questions',
    ],
  ])(
    'only %s: the list still has its heading over it',
    async (_kind, options, row, heading) => {
      const { page, list, text } = await home(options);
      expect(text).toContain(row);
      // Hai's call: the heading always shows, even with one kind.
      expect(list.match(/<h3 class="needs-group">([^<]*)</g)).toEqual([
        `<h3 class="needs-group">${heading}<`,
      ]);
      expect(list).not.toContain('<details');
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
    expect(list.match(/needs-group/g)).toHaveLength(1);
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
    expect(names).toContain(
      'Answer about Sample Dee, Sample noodle night, Mon, Dec 21, 2026',
    );
    expect(names).toContain(
      'Answer about your co-host, Sample hike, Mon, Dec 21, 2026',
    );
  });

  it('two questions about one co-host at same-titled events differ by the day', async () => {
    const memory = memoryFeedbackStore(new Date('2026-11-20T00:00:00Z'), [
      {},
      { eventId: '901', eventAt: new Date('2026-12-29T03:00:00Z') },
    ]);
    const deps: FeedbackPageDeps = {
      store: async () => memory.store,
      names: async () => new Map([['111', 'Sample Dee']]),
      active: async () => true,
      canRead: async () => true,
      tellNote: async () => undefined,
      now: () => new Date('2026-12-30T18:00:00Z'),
      deadlineMs: 50,
    };
    const { list, text } = await home({
      feedback: (res, query) => feedbackOnHome(deps, res, query),
    });
    // Seen: the day sits beside the title.
    expect(text).toContain('Sample noodle night · Mon, Dec 21, 2026 ·');
    expect(text).toContain('Sample noodle night · Mon, Dec 28, 2026 ·');
    // Heard: no two "Answer" buttons read the same.
    const names = [
      ...list.matchAll(/<a class="button"[^>]*>([\s\S]*?)<\/a\s*>/g),
    ].map((m) => squash(m[1].replace(/<[^>]*>/g, '')).trim());
    expect([...names].sort()).toEqual([
      'Answer about Sample Dee, Sample noodle night, Mon, Dec 21, 2026',
      'Answer about Sample Dee, Sample noodle night, Mon, Dec 28, 2026',
    ]);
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

describe('the fold after five rows', () => {
  const request = (n: number) =>
    cohostRequest({
      id: String(100 + n),
      meetupMemberId: String(6000 + n),
      memberName: `Sample Host${n}`,
    });
  const requests = (n: number) =>
    Array.from({ length: n }, (_, i) => request(i + 1));
  const questions = (n: number) =>
    Array.from({ length: n }, (_, i) => question(`Sample Q${i + 1}`, i + 1));
  /** The list split at the fold: what shows, and what "Show N more" holds. */
  const split = (list: string) => {
    const at = list.indexOf('<details class="needs-more">');
    const end = list.indexOf('</details>');
    return at === -1
      ? { shown: list, folded: '', after: '' }
      : {
          shown: list.slice(0, at),
          folded: list.slice(at, end),
          after: list.slice(end),
        };
  };
  const rowsIn = (part: string) => part.match(/<li[\s>]/g)?.length ?? 0;
  const headings = (part: string) =>
    [...part.matchAll(/<h3 class="needs-group">([^<]*)</g)].map((m) => m[1]);

  it('five rows: all on screen, nothing folded', async () => {
    const { list } = await home({
      requests: requests(3),
      feedback: parts({ rows: questions(2) }),
    });
    expect(list).not.toContain('<details');
    expect(rowsIn(list)).toBe(5);
  });

  it('six rows: five show, one under "Show 1 more", and the counts stay whole', async () => {
    const { page, list } = await home({
      requests: requests(3),
      feedback: parts({ rows: questions(3) }),
    });
    const { shown, folded } = split(list);
    expect(rowsIn(shown)).toBe(5);
    expect(rowsIn(folded)).toBe(1);
    expect(headings(shown)).toEqual(['Co-host requests', 'Feedback questions']);
    // Its heading is already on screen: no second one, a name for the list.
    expect(headings(folded)).toEqual([]);
    expect(folded).toMatch(
      /<ul\s+class="needs-list"\s+aria-label="More feedback questions"\s*>/,
    );
    expect(squash(folded)).toContain('Show 1 more');
    expect(squash(folded)).toContain('Hide the last 1');
    expect(folded).toContain('Sample Q3');
    expect(shown).not.toContain('Sample Q3');
    // The numbers beside the greeting and in the nav are everything.
    expect(squash(page)).toContain('6 things need you');
    expect(page).toMatch(/>6<span class="sr-only"> waiting for you<\/span>/);
    // A details with no "open": closed until asked, with scripting off too.
    expect(list).not.toMatch(/<details[^>]*\sopen/);
  });

  it('co-host requests are never the ones hidden while any fit', async () => {
    const { list } = await home({
      requests: requests(5),
      feedback: parts({ rows: questions(4) }),
    });
    const { shown, folded } = split(list);
    expect(shown.match(/wants to co-host with you/g)).toHaveLength(5);
    expect(shown).not.toContain('How did');
    expect(headings(shown)).toEqual(['Co-host requests']);
    // A kind with every row inside the fold takes its heading in with it.
    expect(headings(folded)).toEqual(['Feedback questions']);
    expect(rowsIn(folded)).toBe(4);
    expect(squash(folded)).toContain('Show 4 more');
  });

  it('more than five co-host requests: the rest carry on inside, then the questions', async () => {
    const { list } = await home({
      requests: requests(7),
      feedback: parts({ rows: questions(2) }),
    });
    const { shown, folded } = split(list);
    expect(rowsIn(shown)).toBe(5);
    expect(headings(folded)).toEqual(['Feedback questions']);
    expect(folded).toMatch(
      /<ul\s+class="needs-list"\s+aria-label="More co-host requests"\s*>/,
    );
    expect(folded.indexOf('Sample Host6')).toBeLessThan(
      folded.indexOf('Feedback questions'),
    );
    expect(rowsIn(folded)).toBe(4);
  });

  it('one kind only folds the same way', async () => {
    const { list } = await home({
      requests: [],
      feedback: parts({ rows: questions(8) }),
    });
    const { shown, folded } = split(list);
    expect(rowsIn(shown)).toBe(5);
    expect(rowsIn(folded)).toBe(3);
    expect(headings(shown)).toEqual(['Feedback questions']);
    expect(headings(folded)).toEqual([]);
  });

  it('the line for an answer that can change stays outside the fold', async () => {
    const answered = [html`<p class="needs-answered-line">You said yes.</p>`];
    const { list } = await home({
      requests: requests(6),
      feedback: parts({ answered }),
    });
    expect(split(list).after).toContain('You said yes.');
  });

  it('only the words for its state show on the control', () => {
    expect(STYLE.value).toContain(
      'details.needs-more:not([open]) .when-open,details.needs-more[open] .when-closed{display:none}',
    );
    // On paper the folded rows show, without the control that opens them.
    expect(STYLE.value).toContain(
      '@media print{details.needs-more::details-content{display:block;content-visibility:visible}',
    );
    const print = STYLE.value.slice(
      STYLE.value.indexOf('@media print{details.needs-more::details-content'),
    );
    expect(print.slice(0, print.indexOf('}}') + 2)).toContain(
      '.card.needs details.needs-more>summary{display:none}}',
    );
  });
});
