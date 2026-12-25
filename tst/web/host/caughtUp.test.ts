import { afterEach, describe, expect, it } from 'vitest';

import type { CheckinEntryDeps } from '../../../src/lib/checkin/entry.js';
import type { FeedbackOnHome } from '../../../src/web/host/feedbackPages.js';
import { html } from '../../../src/web/html.js';
import { EVENT_ID, HOUR, sampleEvent } from './checkinFakes.js';
import {
  HOST_ME,
  MEMBER,
  NOW,
  cohostApp,
  cohostRequest,
  event,
  ME,
  memoryCohostStore,
  mine,
  squash,
} from './cohostFakes.js';
import { closeServers } from './hostHarness.js';

afterEach(closeServers);

const parts = (over: Partial<FeedbackOnHome> = {}): FeedbackOnHome => ({
  top: '',
  rows: [],
  answered: [],
  noteCard: '',
  read: true,
  ...over,
});

const row = html`<li class="needs-row"><a class="button">Answer</a></li>`;
const line = html`<p class="needs-answered-line">You answered.</p>`;
const note = html`<div class="card note-for-you">A note for you</div>`;
const thanks = html`<p class="note ok">Thanks. Your answer is saved.</p>`;

/** Someone else's event, where the viewer is the one who asked to co-host. */
const theirs = () => event({ id: '2', title: 'Sample hike' });
const myRequest = (over: Parameters<typeof cohostRequest>[0]) =>
  cohostRequest({ id: '20', eventId: '2', meetupMemberId: ME, ...over });

async function home(options: Parameters<typeof cohostApp>[0] = {}) {
  const { get } = await cohostApp({
    who: HOST_ME,
    events: [mine(), theirs()],
    openings: [{ eventId: '1', spots: 2, version: 1 }],
    requests: [],
    feedback: parts(),
    ...options,
  });
  const page = (await get('')).text;
  return { page, caughtUp: page.includes('<h2>All caught up</h2>') };
}

describe('"All caught up" on a host\'s Home', () => {
  it('not while event money waits, or could not be read', async () => {
    const fees = (over: object) => ({
      line: () => '' as const,
      rows: [],
      read: true,
      ...over,
    });
    expect((await home({ fees: fees({}) })).caughtUp).toBe(true);
    expect((await home({ fees: fees({ read: false }) })).caughtUp).toBe(false);
    expect((await home({ fees: fees({ rows: [row] }) })).caughtUp).toBe(false);
  });

  it('not while check-in waits to be finished, or could not be read', async () => {
    const down = async () => Promise.reject(new Error('down'));
    const ended = mine({
      id: EVENT_ID,
      dateTime: new Date(NOW.getTime() - 3 * HOUR).toISOString(),
    });
    const checkin = (over: Partial<CheckinEntryDeps> = {}) => ({
      checkin: {
        features: { decide: async () => true },
        groupEvents: async () => [ended],
        event: async () => ({
          ...sampleEvent(),
          startsAt: new Date(NOW.getTime() - 3 * HOUR),
          endsAt: new Date(NOW.getTime() - HOUR),
        }),
        store: async () => ({
          stateOf: async (eventId: string) => ({
            eventId,
            finishedAt: NOW,
            finishedBy: ME,
          }),
          marksOf: async () => [],
        }),
        countedSince: async () => undefined,
        now: () => NOW,
        deadlineMs: 50,
        ...over,
      },
    });
    const notFinished = {
      stateOf: async (eventId: string) => ({
        eventId,
        finishedAt: null,
        finishedBy: null,
      }),
      marksOf: async () => [],
    };
    // Finished, or the switch leaves them out: nothing waits.
    expect((await home(checkin())).caughtUp).toBe(true);
    expect(
      (
        await home(
          checkin({
            features: { decide: async () => false },
            groupEvents: down,
          }),
        )
      ).caughtUp,
    ).toBe(true);
    const waits = await home(checkin({ store: async () => notFinished }));
    expect(waits.page).toContain('Finish check-in');
    expect(waits.caughtUp).toBe(false);
    for (const over of [
      { groupEvents: down },
      { groupEvents: () => new Promise<never>(() => undefined) },
      { store: down },
      { store: async () => notFinished, event: down },
      { store: async () => ({ ...notFinished, marksOf: down }) },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const { page, caughtUp } = await home(checkin(over));
      expect(page).not.toContain('Finish check-in');
      expect(caughtUp).toBe(false);
    }
  });

  it('shows when nothing waits and everything was read, in these words', async () => {
    const { page, caughtUp } = await home();
    expect(caughtUp).toBe(true);
    const box =
      /<div class="card caught-up with-dumpling">[\s\S]*?<\/div>\s*<\/div>/.exec(
        page,
      )?.[0] ?? '';
    expect(squash(box)).toContain(
      'No requests to co-host with you right now. New ones show here.',
    );
    expect(page).not.toContain('Nobody is waiting on you');
    expect(page).not.toContain('<h2 id="needs-you">');
  });

  it.each<[string, Parameters<typeof cohostApp>[0]]>([
    ['a co-host request waits', { requests: [cohostRequest()] }],
    ['a feedback question waits', { feedback: parts({ rows: [row] }) }],
    [
      'both wait',
      { requests: [cohostRequest()], feedback: parts({ rows: [row] }) },
    ],
    ['the feedback read failed', { feedback: parts({ read: false }) }],
    [
      'the feedback read failed and says so',
      {
        feedback: parts({
          read: false,
          top: html`<p class="note">We can't check right now.</p>`,
        }),
      },
    ],
    [
      'an answer can still be changed',
      { feedback: parts({ answered: [line] }) },
    ],
    ['they have just answered', { feedback: parts({ top: thanks }) }],
    [
      'the co-host requests could not be read',
      {
        deps: {
          store: async () => {
            throw new Error('db down');
          },
        },
      },
    ],
    [
      'their own step-down did not finish',
      {
        requests: [
          myRequest({ status: 'needs_hand', leaving: 'stepped_down' }),
        ],
      },
    ],
    [
      'their own request is stuck part-way',
      {
        requests: [
          myRequest({
            status: 'accepting',
            updatedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
          }),
        ],
      },
    ],
    ['Home is outside the co-host audience', { audience: false }],
  ])('hidden when %s', async (_name, options) => {
    expect((await home(options)).caughtUp).toBe(false);
  });

  it('hidden when only the requests to co-host with them could not be read', async () => {
    // Their own requests read fine: only the events' requests fail.
    const memory = memoryCohostStore([], []);
    memory.store.forEvents.mockRejectedValue(new Error('db down'));
    const { page, caughtUp } = await home({
      deps: { store: async () => memory.store },
    });
    expect(squash(page)).toContain("Co-host settings can't be loaded");
    expect(page).not.toContain("Your co-host requests can't be loaded");
    expect(caughtUp).toBe(false);
  });

  it('their own unfinished change: its "Did not finish" card is there, with nothing cheerful above it', async () => {
    const { page } = await home({
      requests: [myRequest({ status: 'needs_hand', leaving: 'stepped_down' })],
    });
    expect(page).toContain('Did not finish');
    expect(page).not.toContain('caught-up');
  });

  it.each<[string, Parameters<typeof cohostApp>[0]]>([
    ['only a note was left for them', { feedback: parts({ noteCard: note }) }],
    [
      'an empty notice comes back as markup, not as nothing',
      { feedback: parts({ top: html`` }) },
    ],
    [
      'their own request is waiting for an answer',
      { requests: [myRequest({})] },
    ],
    [
      'their own request was accepted',
      { requests: [myRequest({ status: 'accepted' })] },
    ],
  ])('still shows when %s', async (_name, options) => {
    expect((await home(options)).caughtUp).toBe(true);
  });

  it('their own accepted request that a host still has to check reads "Accepted", as its own page does', async () => {
    const { page, caughtUp } = await home({
      requests: [myRequest({ status: 'needs_hand' })],
    });
    const card =
      /<h2>Your co-host requests<\/h2>[\s\S]*?<\/ul>/.exec(page)?.[0] ?? '';
    expect(card).toContain('<span class="badge info">Accepted</span>');
    // "Needs a hand" is a host's word for it, and would sit under "All caught up".
    expect(card).not.toContain('Needs a hand');
    expect(caughtUp).toBe(true);
  });

  it('hidden when only their own requests could not be read', async () => {
    // The requests to co-host with them read fine: only their own fail.
    const memory = memoryCohostStore([], []);
    memory.store.forMember.mockRejectedValue(new Error('db down'));
    const { page, caughtUp } = await home({
      deps: { store: async () => memory.store },
    });
    expect(squash(page)).toContain("Your co-host requests can't be loaded");
    expect(squash(page)).not.toContain("Co-host settings can't be loaded");
    expect(caughtUp).toBe(false);
  });

  it('with only a note: both cards, the note after', async () => {
    const { page } = await home({ feedback: parts({ noteCard: note }) });
    expect(page.indexOf('All caught up')).toBeLessThan(
      page.indexOf('A note for you'),
    );
  });
});

describe("a member's Home", () => {
  it('has the waving dumpling by the greeting, and never "All caught up"', async () => {
    const { get } = await cohostApp({ who: MEMBER, events: [theirs()] });
    const page = (await get('')).text;
    expect(page).toMatch(
      /<div class="with-dumpling tight">\s*<svg\s+class="dumpling small"[\s\S]*?<h1>Hi, /,
    );
    // The wave: the raised arm of the "hello" pose.
    expect(page).toContain('M59 50c7-3 9-9 8-16');
    expect(page).not.toContain('All caught up');
  });
});
