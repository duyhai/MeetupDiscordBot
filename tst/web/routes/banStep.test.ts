import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BAN_EVENTS_AFTER,
  type BanEvents,
} from '../../../src/lib/bans/events.js';
import { BAN_NEXT_STEPS_MS } from '../../../src/web/routes/bans.js';
import {
  type DashboardPageDeps,
  registerAllProtectedRoutes,
} from '../../../src/web/routes/dashboardPages.js';
import { ORIGIN, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  banRow,
  fakeBanActions,
  fakeBans,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

const TAB = '/dashboard/bans';
const TYPED = {
  memberId: '9001',
  memberName: 'Sample <Wren>',
  bannedOn: '',
  notes: 'Line one\r\n"two" & <three>',
};
const HOT_POT = {
  id: '30',
  title: 'Sample Hot Pot Dinner',
  eventUrl: 'https://www.meetup.com/sample/events/30/',
  startsAt: '2027-01-15T18:30:00-08:00',
  endsAt: '2027-01-16T05:30:00.000Z',
  onNow: false,
  otherHosts: [] as string[],
};
const GAMES = {
  id: '10',
  title: 'Sample Board Game Night',
  eventUrl: 'https://www.meetup.com/sample/events/10/',
  startsAt: '2027-01-09T19:00:00-08:00',
  endsAt: '2027-01-10T06:00:00.000Z',
  onNow: false,
  otherHosts: ['Sample Rowan'],
};
const FEE = {
  amountCents: 1500,
  own: true,
  paid: [
    { id: '1', name: 'Sample Bao' },
    { id: '2', name: 'Sample Linh' },
    { id: '3', name: 'Sample Mei' },
  ],
  paidCents: 4500,
  saysPaid: 1,
};
const known = (
  events: Extract<BanEvents, { known: true }>['events'],
  over: object = {},
): BanEvents => ({ known: true, feesKnown: true, events, ...over });

/** The page's words, as read. */
const words = (page: string) =>
  page
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
const dialog = (page: string) =>
  /<details class="ui-modal" data-modal open>[\s\S]*?<\/dialog>/.exec(
    page,
  )?.[0] ?? '';
const hidden = (page: string, name: string) =>
  new RegExp(`type="hidden"\\s+name="${name}"\\s+value="([^"]*)"`).exec(
    page,
  )?.[1];

async function setup(
  events: BanEvents | undefined,
  over: {
    leader?: () => Promise<boolean>;
    bans?: DashboardPageDeps['bans'];
  } = {},
) {
  const banActions = fakeBanActions();
  if (events) {
    banActions.eventsOf.mockResolvedValue(events);
    banActions.record.mockImplementation(async (input) => {
      const { confirm } = input as { confirm?: string };
      return confirm === 'events:9001'
        ? { code: 'recorded', stepsFor: 3 }
        : { code: 'check-events', events, confirm: 'events:9001' };
    });
  }
  const isLeadership = vi.fn(over.leader ?? (async () => true));
  const bans = fakeBans({ active: [banRow({ id: 3, memberId: '9001' })] });
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership,
          banActions,
          bans: over.bans ?? (async () => bans),
        }),
      }),
  });
  const cookie = await signIn(req);
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const token = /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '';
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  const post = (
    body: Record<string, string | string[]>,
    path = TAB,
    csrf = token,
  ) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrf, ...body });
  return { get, post, banActions, isLeadership };
}

afterEach(closeServers);

describe('Add ban, for someone with an event coming up', () => {
  it('asks "Ban now, or after the event?" with the event, the fee and who paid', async () => {
    const { post } = await setup(known([{ ...HOT_POT, fee: FEE }]));
    const res = await post(TYPED);
    expect(res.status).toBe(422);
    const text = words(dialog(res.text));
    for (const line of [
      'Ban Sample <Wren> now, or after the event?',
      'Nothing is saved yet.',
      'They have an event coming up.',
      'Sample Hot Pot Dinner, Jan 15, 2027 6:30 PM',
      'They host it alone.',
      'The fee is $15.',
      '3 people already paid $45: Sample Bao, Sample Linh and Sample Mei.',
      '1 more says they paid.',
      'If someone could be unsafe, ban now.',
      'This does not change Meetup. Find a new host there, or cancel the event.',
      'Expect messages from people who paid. The host has the money, not our site.',
      'If it can wait, add the ban yourself after Jan 15, 2027. Nothing is saved, and the site will not remind you.',
    ]) {
      expect(text).toContain(line);
    }
    // Not the form: one way on, one way out, one way back.
    expect(dialog(res.text)).not.toContain('type="text"');
    expect(dialog(res.text)).not.toContain('data-modal-close');
  });

  it('never says that a page for paying changes', async () => {
    const { get, post } = await setup(known([{ ...HOT_POT, fee: FEE }]));
    const pages = [
      (await post(TYPED)).text,
      (await get(`${TAB}?result=recorded&after=3`)).text,
    ];
    for (const page of pages) {
      expect(words(page)).not.toMatch(/pay page|payment details/i);
    }
  });

  it('focuses the question, not Ban now', async () => {
    const { post } = await setup(known([GAMES]));
    const open = dialog((await post(TYPED)).text);
    expect(open).toMatch(/<h2[^>]*tabindex="-1" autofocus>/);
    expect(open.match(/autofocus/g)).toHaveLength(1);
  });

  it('Ban now sends exactly what was typed, and the next steps follow', async () => {
    const { get, post, banActions } = await setup(
      known([{ ...HOT_POT, fee: FEE }]),
    );
    const step = await post(TYPED);
    expect(hidden(step.text, 'notes')).toBe(
      'Line one\r\n&quot;two&quot; &amp; &lt;three&gt;',
    );
    expect(hidden(step.text, 'memberName')).toBe('Sample &lt;Wren&gt;');
    const res = await post({ ...TYPED, confirm: 'events:9001' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${TAB}?result=recorded&after=3`);
    expect(banActions.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...TYPED, confirm: 'events:9001' }),
    );
    const page = await get(`${TAB}?result=recorded&after=3`);
    const text = words(page.text);
    for (const line of [
      'Ban recorded.',
      'What to do next',
      'Sample Hot Pot Dinner, Jan 15, 2027 6:30 PM: find a new host, or cancel it on Meetup.',
      'Tell the people who paid what happens next: Sample Bao, Sample Linh and Sample Mei. 1 more says they paid.',
      "If they have a leader role on Meetup, remove it. Otherwise the group's organizers list may still show them.",
    ]) {
      expect(text).toContain(line);
    }
    expect(banActions.eventsOf).toHaveBeenCalledWith(
      { meetupIds: ['9001'], discordIds: [] },
      expect.objectContaining({ liveMs: BAN_EVENTS_AFTER.liveMs }),
    );
  });

  it("Don't ban yet is a link that saves nothing and says so", async () => {
    const { get, post, banActions } = await setup(known([GAMES]));
    const step = await post(TYPED);
    const href = /<a class="button ghost" href="([^"]+)">Don(?:'|&#39;)t/
      .exec(step.text)?.[1]
      .replace(/&amp;/g, '&');
    expect(href).toBe(`${TAB}?show=active&result=not-banned`);
    banActions.record.mockClear();
    const page = await get(href ?? '');
    expect(words(page.text)).toContain('No ban was saved.');
    expect(banActions.record).not.toHaveBeenCalled();
  });

  it('Back to the form keeps the text and saves nothing', async () => {
    const { post, banActions } = await setup(known([GAMES]));
    const res = await post({ ...TYPED, step: 'back' });
    expect(res.status).toBe(200);
    const open = dialog(res.text);
    expect(open).toContain('value="9001"');
    expect(open).toContain('value="Sample &lt;Wren&gt;"');
    expect(open).toMatch(/<textarea name="notes"[^>]*>\nLine one/);
    // A date cleared on purpose stays cleared.
    expect(open).toMatch(/name="bannedOn"[^>]*value=""/);
    expect(open).toContain('Add ban</button>');
    expect(banActions.record).not.toHaveBeenCalled();
  });

  it('two events, one shared: both are listed with what each needs', async () => {
    const { post } = await setup(known([GAMES, HOT_POT]));
    const text = words(dialog((await post(TYPED)).text));
    expect(text).toContain('now, or after the events?');
    expect(text).toContain('They have 2 events coming up.');
    expect(text).toContain('Also hosting: Sample Rowan.');
    expect(text.indexOf('Board Game')).toBeLessThan(text.indexOf('Hot Pot'));
    expect(text).toContain(
      'Where they host alone, find a new host or cancel the event. Where others host too, remove them as a host and tell the others.',
    );
    expect(text).toContain('after Jan 15, 2027');
    expect(text).not.toMatch(/fee|paid/i);
  });

  it('co-host only: names whom to tell', async () => {
    const { get, post } = await setup(known([GAMES]));
    expect(words(dialog((await post(TYPED)).text))).toContain(
      'Remove them as a host there, and tell Sample Rowan.',
    );
    expect(words((await get(`${TAB}?result=recorded&after=3`)).text)).toContain(
      'remove them as a host on Meetup, and tell Sample Rowan.',
    );
  });

  it("another host's fee shows its price and nobody's payment", async () => {
    const fee = { ...FEE, own: false, paid: [], paidCents: 0, saysPaid: 0 };
    const { post } = await setup(known([{ ...GAMES, fee }]));
    const text = words(dialog((await post(TYPED)).text));
    expect(text).toContain('The fee is $15, paid to another host.');
    expect(text).not.toContain('Expect messages');
  });

  it('someone who paid with no stored name is a link by number', async () => {
    const fee = { ...FEE, paid: [{ id: '77', name: '' }], saysPaid: 0 };
    const { post } = await setup(known([{ ...HOT_POT, fee }]));
    const res = await post(TYPED);
    expect(words(res.text)).toContain(
      '1 person already paid $45: Meetup member 77.',
    );
    expect(res.text).toContain('https://www.meetup.com/members/77/');
  });

  it("says when the list is our copy, and when a fee couldn't be read", async () => {
    const { post } = await setup(
      known([HOT_POT], {
        feesKnown: false,
        copiedAt: new Date('2026-10-04T18:00:00Z'),
      }),
    );
    const text = words(dialog((await post(TYPED)).text));
    expect(text).toContain(
      'Meetup did not answer. This is our copy from Oct 4, 2026 11:00 AM, so a newer event or change may be missing.',
    );
    expect(text).toContain("We couldn't check whether it has a fee.");
  });

  it("events that can't be checked: says so, and Ban now works", async () => {
    const { get, post } = await setup({ known: false });
    const text = words(dialog((await post(TYPED)).text));
    expect(text).toContain('Ban Sample <Wren> now?');
    expect(text).toContain("We couldn't check their events.");
    const saved = await post({ ...TYPED, confirm: 'events:9001' });
    expect(saved.headers.location).toBe(`${TAB}?result=recorded&after=3`);
    expect(words((await get(`${TAB}?result=recorded&after=3`)).text)).toContain(
      "We couldn't check their events.",
    );
  });

  it('the typed date goes through the step and into the ban', async () => {
    const { post, banActions } = await setup(known([GAMES]));
    const typed = { ...TYPED, bannedOn: '2026-10-01' };
    const step = await post(typed);
    expect(hidden(step.text, 'bannedOn')).toBe('2026-10-01');
    await post({
      ...typed,
      bannedOn: hidden(step.text, 'bannedOn') ?? '',
      confirm: 'events:9001',
    });
    expect(banActions.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ bannedOn: '2026-10-01' }),
    );
    expect(dialog((await post({ ...typed, step: 'back' })).text)).toMatch(
      /name="bannedOn"[^>]*value="2026-10-01"/,
    );
  });

  it('a blank name: Ban now sends the name the step found, and Back stays blank', async () => {
    const { post, banActions } = await setup(
      known([GAMES], { name: 'Sample "W" Wren' }),
    );
    const blank = { ...TYPED, memberName: ' ' };
    const step = await post(blank);
    expect(words(step.text)).toContain('Ban Sample "W" Wren now, or after');
    expect(hidden(step.text, 'memberName')).toBe(' ');
    expect(hidden(step.text, 'foundName')).toBe('Sample &quot;W&quot; Wren');
    const found = { foundName: 'Sample "W" Wren' };
    await post({ ...blank, ...found, confirm: 'events:9001' });
    expect(banActions.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ memberName: 'Sample "W" Wren' }),
    );
    // A typed name always wins.
    await post({ ...TYPED, ...found, confirm: 'events:9001' });
    expect(banActions.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ memberName: TYPED.memberName }),
    );
    const back = await post({ ...blank, ...found, step: 'back' });
    expect(dialog(back.text)).toMatch(/name="memberName"[^>]*value=" "/);
  });

  it.each(['confirm', 'step', 'foundName'])(
    'a repeated %s is refused, and nothing is saved',
    async (field) => {
      const { post, banActions } = await setup(known([GAMES]));
      const res = await post({ ...TYPED, [field]: ['back', 'events:9001'] });
      expect(res.status).toBe(422);
      expect(dialog(res.text)).toContain('value="9001"');
      expect(banActions.record).not.toHaveBeenCalled();
    },
  );

  it('an event that is on now says so', async () => {
    const { get, post } = await setup(known([{ ...GAMES, onNow: true }]));
    const text = words(dialog((await post(TYPED)).text));
    expect(text).toContain('They have an event on now.');
    expect(text).toContain('Jan 9, 2027 7:00 PM (on now)');
    expect(words((await get(`${TAB}?result=recorded&after=3`)).text)).toContain(
      'Jan 9, 2027 7:00 PM (on now): remove them as a host',
    );
    const both = await setup(known([{ ...GAMES, onNow: true }, HOT_POT]));
    expect(words((await both.post(TYPED)).text)).toContain(
      'They have 2 events on now or coming up.',
    );
  });

  it.each([
    ['past midnight in Pacific time', '2027-01-16T09:00:00.000Z', 'Jan 16'],
    ['at midnight', '2027-01-16T08:00:00.000Z', 'Jan 15'],
  ])('one that ends %s: after the day it ends', async (_what, endsAt, day) => {
    // The later start is not always the later end.
    const { post } = await setup(
      known([
        { ...GAMES, endsAt },
        { ...GAMES, id: '11' },
      ]),
    );
    expect(words(dialog((await post(TYPED)).text))).toContain(
      `add the ban yourself after ${day}, 2027.`,
    );
  });

  it('"Ban recorded." comes within 3 seconds however long the look-ups take', async () => {
    const { get, banActions } = await setup(known([GAMES]));
    banActions.eventsOf.mockReturnValue(new Promise(() => undefined));
    const started = Date.now();
    const page = await get(`${TAB}?result=recorded&after=3`);
    expect(Date.now() - started).toBeLessThan(BAN_NEXT_STEPS_MS + 700);
    expect(words(page.text)).toContain('Ban recorded.');
    expect(words(page.text)).toContain("We couldn't check their events.");
  }, 10_000);

  it('the ban list down: the step still shows, with Ban now', async () => {
    const { post } = await setup(known([GAMES]), {
      bans: () => Promise.reject(new Error('down')),
    });
    const res = await post(TYPED);
    expect(res.status).toBe(422);
    expect(res.text).toContain('value="events:9001"');
    expect(words(res.text)).toContain('Ban Sample <Wren> now, or after');
    expect(hidden(res.text, 'memberId')).toBe('9001');
  });

  it('no event: saved at once, with no step and no next steps', async () => {
    const { get, post, banActions } = await setup(undefined);
    const res = await post(TYPED);
    expect(res.headers.location).toBe(`${TAB}?result=recorded`);
    expect(words((await get(`${TAB}?result=recorded`)).text)).not.toContain(
      'What to do next',
    );
    expect(banActions.eventsOf).not.toHaveBeenCalled();
  });

  it('banned by another leader meanwhile: Ban now says so and keeps the text', async () => {
    const { post, banActions } = await setup(known([GAMES]));
    banActions.record.mockResolvedValue({ code: 'already-banned' });
    const res = await post({ ...TYPED, confirm: 'events:9001' });
    expect(res.status).toBe(422);
    expect(dialog(res.text)).toContain('already has an active ban');
    expect(dialog(res.text)).toContain('value="9001"');
  });
});

describe('who gets to see it', () => {
  it('the role is asked live on each press; without it nothing is shown or saved', async () => {
    const { post, isLeadership, banActions } = await setup(known([GAMES]));
    await post(TYPED);
    banActions.record.mockClear();
    isLeadership.mockResolvedValue(false);
    for (const body of [
      TYPED,
      { ...TYPED, confirm: 'events:9001' },
      { ...TYPED, step: 'back' },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await post(body);
      expect(res.headers.location).toBe(`${TAB}?result=not-leadership`);
    }
    expect(banActions.record).not.toHaveBeenCalled();
  });

  it('a wrong form token is refused', async () => {
    const { post, banActions } = await setup(known([GAMES]));
    const res = await post({ ...TYPED, confirm: 'events:9001' }, TAB, 'nope');
    expect(res.status).toBe(403);
    expect(banActions.record).not.toHaveBeenCalled();
  });

  it('a Moderator who opens the address of the next steps sees no names', async () => {
    const { get, banActions } = await setup(known([{ ...HOT_POT, fee: FEE }]), {
      leader: async () => false,
    });
    const page = await get(`${TAB}?result=recorded&after=3`);
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('Sample Bao');
    expect(page.text).not.toContain('What to do next');
    expect(banActions.eventsOf).not.toHaveBeenCalled();
  });

  it('the address of another ban, or odd values, shows no next steps', async () => {
    const { get, banActions } = await setup(known([GAMES]));
    for (const query of [
      'result=recorded&after=99',
      'result=recorded&after=x',
      'result=lifted&after=3',
      'after=3',
      'result=recorded&result=recorded&after=3',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const page = await get(`${TAB}?${query}`);
      expect(page.status).toBe(200);
      expect(page.text).not.toContain('What to do next');
    }
    expect(banActions.eventsOf).not.toHaveBeenCalled();
  });
});

describe('another account for a ban', () => {
  it('the check step lists the events, and the next steps follow', async () => {
    const { post, banActions } = await setup(known([GAMES]));
    banActions.addIdentity.mockResolvedValueOnce({
      code: 'identity-check',
      warnings: [{ kind: 'events', events: known([{ ...HOT_POT, fee: FEE }]) }],
      confirm: '3:meetup:9001:events',
    });
    const add = { kind: 'meetup', value: '9001' };
    const res = await post(add, `${TAB}/3/identities`);
    expect(res.status).toBe(422);
    const text = words(dialog(res.text));
    expect(text).toContain('Nothing was added yet.');
    expect(text).toContain('3 people already paid $45');
    expect(text).toContain('If someone could be unsafe, add it now.');
    expect(res.text).toContain('value="3:meetup:9001:events"');
    banActions.addIdentity.mockResolvedValueOnce({
      code: 'identity-added',
      stepsFor: 3,
    });
    const added = await post(
      { ...add, confirm: '3:meetup:9001:events' },
      `${TAB}/3/identities`,
    );
    expect(added.headers.location).toBe(`${TAB}?result=identity-added&after=3`);
  });
});
