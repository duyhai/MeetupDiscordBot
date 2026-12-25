/**
 * Forgiving a no-show on the check-in page, behind the real host router: who
 * may, what the page says, what becomes of the reason, and what happens when
 * it does not save. Fakes only; invented people.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NoShowSide } from '../../../src/lib/checkin/forgive.js';
import type { CheckinEvent } from '../../../src/lib/checkin/service.js';
import type {
  CheckinAnswer,
  CheckinMark,
} from '../../../src/lib/checkin/types.js';
import type {
  HostResolution,
  StaffRole,
} from '../../../src/lib/hosts/eligibility.js';
import {
  CheckinRouteDeps,
  registerCheckinRoutes,
} from '../../../src/web/host/checkinRoutes.js';
import { windowOf } from './checkinDom.js';
import {
  COHOST_ID,
  DAY,
  END,
  EVENT_ID,
  HOST_ID,
  HOUR,
  PEOPLE,
  START,
  UNCHECKED,
  idOf,
  markOf,
  sampleEvent,
} from './checkinFakes.js';
import {
  DISCORD_USER,
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);
afterEach(() => vi.restoreAllMocks());

const PAGE = `/events/${EVENT_ID}/checkin`;
const FORGIVE = `${PAGE}/forgive`;
const AFTER = new Date(END.getTime() + HOUR);
const CLOSED = new Date(END.getTime() + 8 * DAY);
const LINH = idOf('Linh');
const THEO = idOf('Theo');
const ANA = idOf('Ana');
const CAR = 'The car broke down.';
const squash = (text: string) =>
  text
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');

const person = (
  meetupMemberId: string,
  staffRoles: StaffRole[] = [],
  kind: 'host' | 'member' = 'host',
) =>
  ({
    kind,
    meetupMemberId,
    discordUserId: DISCORD_USER.id,
    ...(kind === 'host' && { tier: 'regular', hostedCount: 3 }),
    staffRoles,
  }) as HostResolution;
const HOST = person(HOST_ID);
const COHOST = person(COHOST_ID);
const FIRST_TIME = person(HOST_ID, [], 'member');
const LEADER = person('8001', ['leadership']);
const LEADER_HOST = person(HOST_ID, ['leadership']);

type Forgiveness = NoShowSide['forgiveness'][number];
type Decision = NoShowSide['decisions'][number];
const forgiven = (over: Partial<Forgiveness> = {}): Forgiveness => ({
  eventId: EVENT_ID,
  memberId: LINH,
  forgiven: true,
  role: 'host',
  by: HOST_ID,
  at: AFTER,
  version: 2,
  ...over,
});
const decided = (over: Partial<Decision> = {}): Decision => ({
  eventId: EVENT_ID,
  memberId: LINH,
  counts: true,
  meetupSaid: 'no-show',
  siteSaid: 'here',
  by: '223456789012345678',
  at: AFTER,
  version: 1,
  ...over,
});

async function setup(
  over: {
    who?: HostResolution;
    now?: Date;
    marks?: CheckinMark[];
    finished?: boolean;
    event?: Partial<CheckinEvent>;
    going?: Parameters<typeof sampleEvent>[0];
    side?: Partial<NoShowSide> | 'off' | 'down';
    save?: Awaited<ReturnType<CheckinRouteDeps['noShows']['forgive']>> | Error;
    /** The check-in tables cannot be read from the n-th read on. */
    storeDownAfter?: number;
    outlived?: Error;
  } = {},
) {
  let marks =
    over.marks ??
    PEOPLE.map((name) =>
      markOf(name, name === 'Linh' || name === 'Theo' ? 'no-show' : 'here'),
    );
  const side: NoShowSide = {
    since: new Date(START.getTime() - 30 * DAY),
    decisions: [],
    forgiveness: [],
    ...(typeof over.side === 'object' && over.side),
  };
  let reads = 0;
  const live = vi.fn(async () => {
    if (over.side === 'down') {
      throw new Error('relation "secret" does not exist');
    }
    return over.side === 'off' ? undefined : { marks: [], ...side };
  });
  const forgive = vi.fn(
    async (input: Parameters<CheckinRouteDeps['noShows']['forgive']>[0]) => {
      if (over.save instanceof Error) {
        throw over.save;
      }
      if (over.save !== undefined && over.save !== 'saved') {
        return over.save;
      }
      const last = side.forgiveness.find((f) => f.memberId === input.memberId);
      side.forgiveness = [
        ...side.forgiveness.filter((f) => f !== last),
        forgiven({
          memberId: input.memberId,
          forgiven: input.forgiven,
          by: input.by,
          version: (last?.version ?? 0) + 1,
          ...(input.reason && { reason: input.reason }),
        }),
      ];
      return 'saved' as const;
    },
  );
  const outlived = vi.fn(async (_input: object) => {
    if (over.outlived) {
      throw over.outlived;
    }
    return true;
  });
  const store = {
    marksOf: async () => {
      reads += 1;
      if (over.storeDownAfter !== undefined && reads > over.storeDownAfter) {
        throw new Error('down');
      }
      return marks;
    },
    stateOf: async () => ({
      eventId: EVENT_ID,
      finishedAt: over.finished ? END : null,
      finishedBy: over.finished ? HOST_ID : null,
    }),
    photoChecked: async () =>
      new Set(PEOPLE.filter((p) => !UNCHECKED.includes(p)).map(idOf)),
    notesOf: async () => [],
    countHereOnOpening: vi.fn(async () => null),
    finish: vi.fn(async () => true),
    mark: vi.fn(async (_input: object) => null),
  };
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(over.who ?? HOST),
    checkin: async () => true,
    pages: (router) =>
      registerCheckinRoutes(router, {
        features: { decide: async () => true },
        event: async () => ({ ...sampleEvent(over.going), ...over.event }),
        store: async () => store as never,
        photos: async () => ({
          facts: async () =>
            new Map(
              PEOPLE.map((p) => [
                idOf(p),
                { name: `Sample ${p}`, hasPhoto: true },
              ]),
            ),
          thumb: async () => undefined,
        }),
        isLeadership: async () => true,
        alert: async () => true,
        noShows: { live, forgive, outlived },
        now: () => over.now ?? AFTER,
      }),
  });
  const sid = await signInWithDiscord(req);
  const raw = [...cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
  const get = async (path = PAGE) =>
    req
      .get(path.startsWith('/host') ? path : `/host${path}`)
      .set('Cookie', sid);
  const post = async (body: Record<string, string>, json = false) =>
    req
      .post(`/host${FORGIVE}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .set('Accept', json ? 'application/json' : 'text/html')
      .type('form')
      .send({
        _csrf: csrfToken,
        memberId: LINH,
        siteSaid: 'no-show',
        version: '0',
        forgive: 'yes',
        ...body,
      });
  const postMark = async (answer: string, seen: string) =>
    req
      .post(`/host${PAGE}/mark`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrfToken, memberId: LINH, answer, seen });
  /** The row or card of one person. */
  const row = (page: string, memberId = LINH) =>
    windowOf(page)
      .document.getElementById(`p-${memberId}`)
      ?.closest('li,.ci-card');
  const said = (page: string, memberId = LINH) =>
    (row(page, memberId)?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return {
    get,
    post,
    postMark,
    row,
    said,
    forgive,
    outlived,
    live,
    store,
    side,
    mark: (name: 'Linh' | 'Theo', answer: CheckinAnswer) => {
      marks = marks
        .filter((m) => m.memberId !== idOf(name))
        .concat(markOf(name, answer));
    },
  };
}

const HELP =
  'Forgive a no-show if they had a good reason. If they were there after all, change the mark to Here instead.';

describe('forgiving a no-show', () => {
  it('Forgive asks why, saves, says so, and Take back undoes it', async () => {
    const app = await setup();
    const before = (await app.get()).text;
    expect(squash(before)).toContain(HELP);
    expect(app.said(before)).toContain('Had a good reason?');
    const box = app.row(before)?.querySelector('dialog');
    const words = (box?.textContent ?? '').replace(/\s+/g, ' ').trim();
    expect(words).toBe(
      'Forgive Sample Linh? They missed it, but had a good reason. The no-show ' +
        'stays on record and does not count. What was the reason? (optional) ' +
        'Other hosts of this event and the Leadership Team can read it. Leave ' +
        'out anything private, such as health. Cancel Forgive',
    );
    expect(
      app.row(before)?.querySelector('summary')?.getAttribute('aria-label'),
    ).toBe('Forgive, Sample Linh');
    expect(
      box?.querySelector('input[name=reason]')?.getAttribute('maxlength'),
    ).toBe('200');

    const saved = await app.post({ reason: `  ${CAR}  ` });
    expect(saved.status).toBe(303);
    expect(saved.headers.location).toBe(
      `/host${PAGE}?forgave=${LINH}#p-${LINH}`,
    );
    expect(app.forgive).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      memberId: LINH,
      siteSaid: 'no-show',
      version: 0,
      forgiven: true,
      role: 'host',
      by: HOST_ID,
      reason: CAR,
    });
    const after = (await app.get(saved.headers.location)).text;
    expect(app.said(after)).toContain('Sample Linh is forgiven.');
    expect(app.said(after)).toContain('No-show, forgiven');
    expect(app.said(after)).toContain(
      `Forgiven by you. It stays on record and does not count. Reason: ${CAR}`,
    );
    expect(app.said(after)).not.toContain('Had a good reason?');

    const back = await app.post({ version: '1', forgive: 'no' });
    expect(back.headers.location).toBe(
      `/host${PAGE}?tookback=${LINH}#p-${LINH}`,
    );
    const again = (await app.get(back.headers.location)).text;
    expect(app.said(again)).toContain(
      "Taken back. Sample Linh's no-show counts again.",
    );
    expect(again).not.toContain('car broke');
  });

  it('no reason is fine', async () => {
    const app = await setup();
    expect((await app.post({ reason: '   ' })).status).toBe(303);
    expect(app.forgive.mock.calls[0][0]).not.toHaveProperty('reason');
    expect(app.said((await app.get()).text)).not.toContain('Reason:');
  });

  it('a co-host sees who forgave it and why, and can take it back', async () => {
    const app = await setup({
      who: COHOST,
      side: { forgiveness: [forgiven({ reason: '<b>Late</b> "bus" & rain' })] },
    });
    const { text } = await app.get();
    expect(app.said(text)).toContain(
      'Forgiven by Sample Dee. It stays on record and does not count. Reason: <b>Late</b> "bus" & rain',
    );
    expect(text).not.toContain('<b>Late');
    expect((await app.post({ version: '2', forgive: 'no' })).status).toBe(303);
    expect(app.forgive).toHaveBeenCalledWith(
      expect.objectContaining({ by: COHOST_ID, forgiven: false }),
    );
  });

  it('a first-time host can, on their own event', async () => {
    const app = await setup({ who: FIRST_TIME });
    expect(app.said((await app.get()).text)).toContain('Had a good reason?');
    expect((await app.post({ reason: CAR })).status).toBe(303);
  });

  it('a photo check card has the same line', async () => {
    const app = await setup({
      marks: PEOPLE.map((p) => markOf(p, p === 'Ana' ? 'no-show' : 'here')),
    });
    const { text } = await app.get();
    expect(app.row(text, ANA)?.className).toContain('ci-card');
    expect(app.said(text, ANA)).toContain('Had a good reason?');
    expect(squash(text).split(HELP)).toHaveLength(2);
  });

  it('while the buttons of a row show, there is no Forgive in it', async () => {
    const app = await setup();
    const { text } = await app.get(`${PAGE}?change=${LINH}`);
    expect(app.said(text)).not.toContain('Had a good reason?');
    expect(app.said(text, THEO)).toContain('Had a good reason?');
  });

  it('marked only on Meetup: marked, can be forgiven, and nothing waits before Finish', async () => {
    const app = await setup({
      marks: PEOPLE.filter((p) => p !== 'Linh').map((p) => markOf(p, 'here')),
      event: { meetupSays: new Map([[LINH, 'no-show']]) },
    });
    const { text } = await app.get();
    expect(app.said(text)).toContain('No-showMarked on Meetup');
    expect(app.said(text)).toContain('Change');
    expect(app.said(text)).toContain('Had a good reason?');
    expect(text).toContain('Finish check-in');
    expect((await app.post({ siteSaid: 'unmarked' })).status).toBe(303);
  });

  it('someone who left the list and still counts can be forgiven', async () => {
    const app = await setup({
      going: { going: PEOPLE.filter((p) => p !== 'Linh') },
    });
    expect(squash((await app.get()).text)).toContain('Had a good reason?');
    const saved = await app.post({ reason: CAR });
    expect(saved.headers.location).toBe(`/host${PAGE}?forgave=${LINH}#ci-left`);
    const { text } = await app.get(saved.headers.location);
    expect(text).toContain('id="ci-left"');
    expect(squash(text)).toContain('Sample Linh is forgiven.');
  });

  it('after Finish it still works, and the page says until when', async () => {
    const app = await setup({ finished: true });
    const { text } = await app.get();
    expect(squash(text)).toContain(
      'This is saved on this site. You can change a mark or forgive a no-show until Sat, Dec 19 at 8:00 PM.',
    );
    expect(squash(text)).toContain('What was marked.');
    expect(app.said(text)).toContain('Had a good reason?');
    expect(squash(text)).toContain('10 here');
    expect(squash(text)).toContain('2 no-shows');
    await app.post({});
    const after = squash((await app.get()).text);
    expect(after).toContain('1 no-show 1 forgiven');
  });
});

describe('who may not', () => {
  it('someone about their own no-show, who never sees the reason either', async () => {
    const hosts = {
      going: { hostsGoing: true },
      marks: [
        ...PEOPLE.map((p) => markOf(p, 'here')),
        { ...markOf('Linh', 'no-show', COHOST_ID), memberId: HOST_ID },
      ],
    };
    const app = await setup(hosts);
    const { text } = await app.get();
    expect(app.said(text, HOST_ID)).toContain(
      'You cannot forgive your own no-show. A co-host or the Leadership Team can.',
    );
    expect(app.row(text, HOST_ID)?.querySelector('dialog')).toBeNull();
    const refused = await app.post({ memberId: HOST_ID });
    expect(refused.status).toBe(400);
    expect(app.forgive).not.toHaveBeenCalled();

    const later = await setup({
      ...hosts,
      side: {
        forgiveness: [
          forgiven({ memberId: HOST_ID, by: COHOST_ID, reason: CAR }),
        ],
      },
    });
    const own = await later.get();
    expect(later.said(own.text, HOST_ID)).toContain('Forgiven by Sample Cho.');
    expect(own.text).not.toContain('car broke');
    expect(own.text).not.toContain('Take back');
    const takeBack = await later.post({
      memberId: HOST_ID,
      forgive: 'no',
      version: '2',
    });
    expect(takeBack.status).toBe(400);
    expect(takeBack.text).not.toContain('car broke');
  });

  it('leadership looking in reads the reason and is sent to the staff page', async () => {
    const app = await setup({
      who: LEADER,
      side: { forgiveness: [forgiven({ reason: CAR })] },
    });
    const { text } = await app.get();
    expect(app.said(text)).toContain(
      `Forgiven by Sample Dee. It stays on record and does not count. Reason: ${CAR}`,
    );
    expect(text).not.toContain('Take back');
    expect(text).not.toContain('Had a good reason?');
    expect(text).toContain('href="/dashboard/no-shows/2026-12"');
    expect((await app.post({ memberId: THEO })).status).toBe(403);
    expect(app.forgive).not.toHaveBeenCalled();
  });

  it('a leader who hosts the event forgives as its host', async () => {
    const app = await setup({ who: LEADER_HOST });
    await app.post({});
    expect(app.forgive).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'host', by: HOST_ID }),
    );
  });

  it('nobody on this page once the seven days are over: it only says what was', async () => {
    const app = await setup({
      now: CLOSED,
      finished: true,
      side: { forgiveness: [forgiven({ by: COHOST_ID, reason: CAR })] },
    });
    const { text } = await app.get();
    expect(squash(text)).toContain(
      'It closed on Sat, Dec 19 at 8:00 PM, seven days after the event. You ' +
        'can still see what was marked, but not change it. To forgive a no-show ' +
        'or correct a mark, message the Leadership Team on Discord.',
    );
    expect(app.said(text)).toContain('No-show, forgiven');
    expect(app.said(text)).toContain(
      `Forgiven by Sample Cho. It stays on record and does not count. Reason: ${CAR}`,
    );
    expect(text).not.toContain('/checkin/forgive"');
    const refused = await app.post({ memberId: THEO, reason: 'A late train.' });
    expect(refused.status).toBe(400);
    expect(squash(refused.text)).toContain('A late train.');
    expect(app.forgive).not.toHaveBeenCalled();
  });

  it('before check-in opens', async () => {
    const app = await setup({
      now: new Date(START.getTime() - 2 * HOUR),
      event: { meetupSays: new Map([[LINH, 'no-show']]) },
    });
    expect((await app.post({ siteSaid: 'unmarked' })).status).toBe(400);
    expect(app.forgive).not.toHaveBeenCalled();
  });
});

describe('a forgiven no-show, and the mark is changed to Here', () => {
  const READ = new Date(AFTER.getTime() + HOUR);
  const says = (what?: 'no-show' | 'attended') =>
    new Map(what ? [[LINH, what]] : []);
  it.each([
    ['Meetup has the no-show too', { meetupSays: says('no-show') }, {}, true],
    [
      'a whole read has it nowhere',
      { meetupSays: says(), readAt: READ },
      {},
      undefined,
    ],
    ['Meetup says attended', { meetupSays: says('attended') }, {}, undefined],
    ['a read that may miss someone', { meetupSays: says() }, {}, true],
    ['a read that does not say', { readAt: READ }, {}, true],
    [
      'our answers cannot be read',
      { meetupSays: says('no-show') },
      { side: 'down' },
      true,
    ],
    [
      'the switch is Off',
      { meetupSays: says('no-show') },
      { side: 'off' },
      undefined,
    ],
  ] as [
    string,
    Partial<CheckinEvent>,
    Parameters<typeof setup>[0],
    true | undefined,
  ][])(
    '%s: what the store is told about the forgiveness',
    async (_what, event, over, keep) => {
      const app = await setup({
        side: { forgiveness: [forgiven()] },
        event,
        ...over,
      });
      expect((await app.postMark('here', 'no-show')).status).toBe(303);
      const [[sent]] = app.store.mark.mock.calls as [
        [{ answer: string; keepForgiveness?: boolean }],
      ];
      expect(sent.answer).toBe('here');
      expect(sent.keepForgiveness).toBe(keep);
    },
  );
});

describe('marked Here, and the mark is changed to No-show', () => {
  it.each([
    ['Meetup says no-show', 'no-show', {}, true],
    [
      'Meetup says no-show, the switch is Off',
      'no-show',
      { side: 'off' },
      true,
    ],
    ['Meetup says attended', 'attended', {}, undefined],
    ['a read that may miss someone', undefined, {}, undefined],
  ] as [
    string,
    'no-show' | 'attended' | undefined,
    Parameters<typeof setup>[0],
    true | undefined,
  ][])(
    '%s: whether an older forgiveness may stay',
    async (_what, says, over, keep) => {
      const app = await setup({
        marks: PEOPLE.map((p) => markOf(p, 'here')),
        side: { forgiveness: [forgiven()] },
        event: { meetupSays: new Map(says ? [[LINH, says]] : []) },
        ...over,
      });
      expect((await app.postMark('no-show', 'here')).status).toBe(303);
      expect(app.store.mark).toHaveBeenCalledTimes(1);
      const [[sent]] = app.store.mark.mock.calls as [
        [{ answer: string; keepForgiveness?: boolean }],
      ];
      expect(sent.answer).toBe('no-show');
      expect(sent.keepForgiveness).toBe(keep);
    },
  );
});

describe('our site and Meetup differ', () => {
  const marksWith = (answer: CheckinAnswer) =>
    PEOPLE.map((p) => markOf(p, p === 'Linh' ? answer : 'here'));
  const here = {
    marks: marksWith('here'),
    event: { meetupSays: new Map([[LINH, 'no-show']]) },
  } satisfies Parameters<typeof setup>[0];
  const noShow = {
    marks: marksWith('no-show'),
    event: { meetupSays: new Map([[LINH, 'attended']]) },
  } satisfies Parameters<typeof setup>[0];
  const STILL =
    'so it does not count as a no-show. Meetup still says no-show, so they do ' +
    'not count as attended. If they came, change it on Meetup too.';

  it('marked Here, no-show on Meetup: fix it there first, else forgive it here', async () => {
    const app = await setup(here);
    const { text } = await app.get();
    expect(app.said(text)).toContain(
      'Meetup says no-show, so this counts as a no-show. If they came, change it on Meetup too. The Leadership Team can also clear it.',
    );
    expect(app.said(text)).toContain("Can't change it there? Forgive");
    expect(app.said(text)).not.toContain('Had a good reason?');
    // "Change the mark to Here instead" is no help for this one.
    expect(squash(text)).not.toContain(HELP);
    const link = app.row(text)?.querySelector('.ci-fg a');
    expect(link?.textContent?.trim()).toBe('Open on Meetup');
    expect(link?.getAttribute('href')).toBe(sampleEvent().eventUrl);
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    const box = app.row(text)?.querySelector('dialog')?.textContent ?? '';
    expect(box.replace(/\s+/g, ' ')).toContain(
      'They are marked Here, but Meetup says no-show. If you forgive it, it ' +
        'does not count as a no-show. They count as attended only once Meetup is changed.',
    );
    expect(box).not.toContain('They missed it');

    const saved = await app.post({ siteSaid: 'here', reason: CAR });
    expect(saved.status).toBe(303);
    expect(app.forgive).toHaveBeenCalledWith(
      expect.objectContaining({ siteSaid: 'here', forgiven: true }),
    );
    const after = (await app.get(saved.headers.location)).text;
    expect(app.said(after)).toContain('Sample Linh is forgiven.');
    expect(app.said(after)).toContain(
      `Forgiven by you, ${STILL} Reason: ${CAR}`,
    );
    expect(app.row(after)?.querySelector('.badge')?.textContent).toBe('Here');

    const back = await app.post({
      siteSaid: 'here',
      version: '1',
      forgive: 'no',
    });
    expect(back.status).toBe(303);
    expect(app.said((await app.get(back.headers.location)).text)).toContain(
      "Taken back. Sample Linh's no-show counts again.",
    );
  });

  it('marked no-show, attended on Meetup: when to forgive, and nothing about Meetup', async () => {
    const app = await setup(noShow);
    const { text } = await app.get();
    expect(app.said(text)).toContain(
      'This counts as a no-show. If they came, change the mark to Here. If they had a good reason, forgive it.',
    );
    expect(app.said(text)).toContain('They missed it, but had a good reason.');
    expect(app.said(text)).not.toContain('Meetup');
    const saved = await app.post({ reason: CAR });
    expect(saved.status).toBe(303);
    const after = (await app.get(saved.headers.location)).text;
    expect(app.said(after)).toContain(
      `Forgiven by you. It stays on record and does not count. Reason: ${CAR}`,
    );
    expect(app.said(after)).not.toContain('Meetup');
    const back = await app.post({ version: '1', forgive: 'no' });
    const again = (await app.get(back.headers.location)).text;
    expect(app.said(again)).toContain(
      "Taken back. Sample Linh's no-show counts again.",
    );
  });

  it.each([
    [COHOST, {}, `Forgiven by Sample Dee, ${STILL}`, true],
    [
      HOST,
      { role: 'leadership' },
      `Forgiven by the Leadership Team, ${STILL} Only they can take it back.`,
      false,
    ],
    [LEADER, {}, `Forgiven by Sample Dee, ${STILL}`, false],
    [HOST, { by: '9999' }, `Forgiven by a host, ${STILL}`, true],
  ] as [HostResolution, Partial<Forgiveness>, string, boolean][])(
    'names who forgave it (%#)',
    async (who, over, words, takeBack) => {
      const app = await setup({
        ...here,
        who,
        side: { forgiveness: [forgiven(over)] },
      });
      const { text } = await app.get();
      expect(app.said(text)).toContain(words);
      expect(app.said(text).includes('Take back')).toBe(takeBack);
    },
  );

  it('a co-host forgives it, and takes back what the other host forgave', async () => {
    for (const given of [here, noShow]) {
      /* eslint-disable no-await-in-loop */
      const app = await setup({ ...given, who: COHOST });
      const siteSaid = given === here ? 'here' : 'no-show';
      expect((await app.post({ siteSaid })).status).toBe(303);
      expect(app.forgive).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'host', by: COHOST_ID, siteSaid }),
      );
      const other = await setup({
        ...given,
        who: COHOST,
        side: { forgiveness: [forgiven()] },
      });
      const back = await other.post({ siteSaid, version: '2', forgive: 'no' });
      expect(back.status).toBe(303);
      expect(
        other.said((await other.get(back.headers.location)).text),
      ).toContain("Taken back. Sample Linh's no-show counts again.");
      /* eslint-enable no-await-in-loop */
    }
  });

  it.each([
    ['a member who does not host', person('7001', [], 'member'), 403],
    ['a host of another event', person('7002'), 404],
  ] as [string, HostResolution, number][])(
    '%s: neither the page nor a press',
    async (_who, who, status) => {
      const app = await setup({ ...here, who });
      const page = await app.get();
      expect(page.status).toBe(status);
      expect(page.text).not.toContain('Sample Linh');
      expect((await app.post({ siteSaid: 'here' })).status).toBe(status);
      expect(app.live).not.toHaveBeenCalled();
      expect(app.forgive).not.toHaveBeenCalled();
    },
  );

  it('leadership’s last word stands: no Forgive, and a press is refused', async () => {
    for (const given of [here, noShow]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({
        ...given,
        side: {
          forgiveness: [forgiven({ role: 'leadership', forgiven: false })],
        },
      });
      // eslint-disable-next-line no-await-in-loop
      const { text } = await app.get();
      expect(app.said(text)).toContain(
        'The Leadership Team took the forgiveness back.',
      );
      expect(app.row(text)?.querySelector('dialog')).toBeNull();
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post({ siteSaid: given.marks[0].answer });
      expect(res.status).toBe(409);
      expect(app.said(res.text)).toContain(
        'The Leadership Team answered this one',
      );
      expect(app.forgive).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['leadership looking in', { who: LEADER }, 403],
    ['a week later', { now: CLOSED, finished: true }, 400],
  ] as [string, Parameters<typeof setup>[0], number][])(
    '%s: only a sentence',
    async (_what, over, status) => {
      const one = await setup({ ...here, ...over });
      const first = (await one.get()).text;
      expect(one.said(first)).toContain(
        'Meetup says no-show, so this counts as a no-show unless the Leadership ' +
          'Team decides they were there. If Here is right, change it on Meetup too.',
      );
      const two = await setup({ ...noShow, ...over });
      const second = (await two.get()).text;
      expect(two.said(second)).toContain(
        'This counts as a no-show unless the Leadership Team decides they were there.',
      );
      expect(two.said(second)).not.toContain('Meetup');
      for (const app of [one, two]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await app.post({})).status).toBe(status);
        expect(app.forgive).not.toHaveBeenCalled();
      }
      expect(first + second).not.toContain('/checkin/forgive"');
    },
  );

  describe('marked Here, no-show on Meetup, taken back by leadership', () => {
    const takenBack = {
      ...here,
      side: {
        forgiveness: [forgiven({ role: 'leadership', forgiven: false })],
      },
    };
    const HOST_WORDS =
      'The Leadership Team took the forgiveness back. This no-show counts, and a host cannot forgive it. ' +
      'If they came, change it on Meetup too. ' +
      'If there is something the Leadership Team should know, message them on Discord.';

    it.each([
      ['a host', {}, HOST_WORDS, true],
      ['a co-host', { who: COHOST }, HOST_WORDS, true],
      ['a week later', { now: CLOSED, finished: true }, HOST_WORDS, false],
      [
        'leadership looking in',
        { who: LEADER },
        'The Leadership Team took the forgiveness back. This no-show counts. If they came, change it on Meetup too.',
        false,
      ],
    ] as [string, Parameters<typeof setup>[0], string, boolean][])(
      '%s: what still helps is said',
      async (_who, over, words, link) => {
        const app = await setup({ ...takenBack, ...over });
        const { text } = await app.get();
        expect(app.said(text)).toContain(words);
        const a = app.row(text)?.querySelector('.ci-fg a');
        expect(a?.textContent?.trim()).toBe(
          link ? 'Open on Meetup' : undefined,
        );
        expect(app.row(text)?.querySelector('dialog')).toBeNull();
      },
    );

    it('No-show on our site, attended on Meetup: nothing about Meetup', async () => {
      const app = await setup({ ...noShow, side: takenBack.side });
      const words = app.said((await app.get()).text);
      expect(words).toContain('The Leadership Team took the forgiveness back.');
      expect(words).not.toContain('Meetup');
    });
  });

  it('their own row: nobody forgives themself', async () => {
    const app = await setup({
      going: { hostsGoing: true },
      marks: [
        ...marksWith('here'),
        { ...markOf('Bao', 'here'), memberId: HOST_ID },
      ],
      event: { meetupSays: new Map([[HOST_ID, 'no-show']]) },
    });
    const { text } = await app.get();
    expect(app.row(text, HOST_ID)?.querySelector('dialog')).toBeNull();
    const res = await app.post({ memberId: HOST_ID, siteSaid: 'here' });
    expect(res.status).toBe(400);
    expect(app.forgive).not.toHaveBeenCalled();
  });
});

describe('what leadership and Meetup said', () => {
  const ASK =
    'If there is something they should know, message them on Discord.';
  it.each([
    [
      'counted',
      { side: { decisions: [decided()] } },
      `The Leadership Team counted this no-show, so a host cannot forgive it. ${ASK}`,
    ],
    [
      'forgave',
      { side: { forgiveness: [forgiven({ role: 'leadership' })] } },
      'Forgiven by the Leadership Team. It stays on record and does not count. Only they can take it back.',
    ],
    [
      'took it back',
      {
        side: {
          forgiveness: [forgiven({ role: 'leadership', forgiven: false })],
        },
      },
      `The Leadership Team took the forgiveness back. This no-show counts, and a host cannot forgive it. ${ASK}`,
    ],
    [
      'found they were there',
      {
        meetup: 'attended',
        side: {
          decisions: [
            decided({
              counts: false,
              meetupSaid: 'attended',
              siteSaid: 'no-show',
            }),
          ],
        },
      },
      'They were there',
      'This was marked as a no-show. The Leadership Team found that they were there, so it does not count.',
    ],
    [
      'counted before the mark was changed',
      {
        answer: 'here',
        meetup: 'no-show',
        side: { decisions: [decided({ beforeMark: true })] },
      },
      'The Leadership Team counted this no-show before you changed the mark. It still counts, and they are asked to look again.',
    ],
  ] as [
    string,
    {
      side?: Partial<NoShowSide>;
      meetup?: 'no-show' | 'attended';
      answer?: CheckinAnswer;
    },
    ...string[],
  ][])('%s', async (_what, given, ...texts) => {
    const meetup =
      given.meetup ?? (given.side?.decisions ? 'no-show' : undefined);
    const app = await setup({
      marks: PEOPLE.map((p) =>
        markOf(p, p === 'Linh' ? (given.answer ?? 'no-show') : 'here'),
      ),
      event: { ...(meetup && { meetupSays: new Map([[LINH, meetup]]) }) },
      side: given.side,
    });
    const { text } = await app.get();
    for (const words of texts) {
      expect(app.said(text)).toContain(words);
    }
    expect(app.row(text)?.querySelector('form[action$=forgive]')).toBeNull();
    expect((await app.post({ reason: CAR })).status).toBe(409);
    expect(app.forgive).not.toHaveBeenCalled();
  });

  it('the same answer again says that nothing changed, with no Undo', async () => {
    const counted = await setup({
      event: { meetupSays: new Map([[LINH, 'no-show']]) },
      side: { decisions: [decided()] },
    });
    const one = (await counted.get(`${PAGE}?marked=${LINH}`)).text;
    expect(counted.said(one)).toContain(
      'Nothing changed. This was already a no-show.',
    );
    expect(counted.said(one)).not.toContain('Undo');
    const there = decided({
      counts: false,
      meetupSaid: 'attended',
      siteSaid: 'no-show',
    });
    for (const [who, whose] of [
      [HOST, 'Your'],
      [COHOST, 'The'],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({
        who,
        event: { meetupSays: new Map([[LINH, 'attended']]) },
        side: { decisions: [there] },
      });
      // eslint-disable-next-line no-await-in-loop
      const { text } = await app.get(`${PAGE}?marked=${LINH}`);
      expect(app.said(text)).toContain(
        `Nothing changed. ${whose} mark already said no-show, and the answer of the Leadership Team stands.`,
      );
    }
  });
});

describe('when it does not save', () => {
  it('the page comes back with the reason still in the open window', async () => {
    const app = await setup({ save: new Error(`syntax near ${CAR}`) });
    const res = await app.post({ reason: CAR });
    expect(res.status).toBe(503);
    expect(app.said(res.text)).toContain(
      'That did not save. This no-show still counts. Please try again.',
    );
    const window_ = app.row(res.text)?.querySelector('details');
    expect(window_?.hasAttribute('open')).toBe(true);
    expect(
      window_?.querySelector('input[name=reason]')?.getAttribute('value'),
    ).toBe(CAR);
    expect(
      windowOf(res.text)
        .document.querySelector('[role=alert] a[href="#p-1007"]')
        ?.textContent?.trim(),
    ).toBe('Sample Linh');
  });

  it('taking back that did not save says the no-show is still forgiven', async () => {
    const app = await setup({
      save: new Error('down'),
      side: { forgiveness: [forgiven()] },
    });
    const res = await app.post({ version: '2', forgive: 'no' });
    expect(app.said(res.text)).toContain(
      'That did not save. This no-show is still forgiven. Please try again.',
    );
  });

  it.each([
    [
      'stale',
      'Someone changed this while your page was open. Nothing was changed.',
    ],
    [
      'leadership',
      'The Leadership Team answered this one while your page was open. Nothing was changed.',
    ],
  ] as const)(
    'an old page (%s) says so and keeps the words',
    async (save, words) => {
      const app = await setup({ save });
      const res = await app.post({ reason: CAR });
      expect(res.status).toBe(409);
      expect(app.said(res.text)).toContain(words);
      expect(res.text).toContain(CAR);
    },
  );

  it('leadership answered meanwhile: no window to put the words in, so they are shown', async () => {
    const app = await setup({
      event: { meetupSays: new Map([[LINH, 'no-show']]) },
      side: { decisions: [decided()] },
    });
    const res = await app.post({ reason: CAR });
    expect(res.status).toBe(409);
    expect(app.said(res.text)).toContain(
      'The Leadership Team answered this one while your page was open. Nothing was changed.',
    );
    expect(app.said(res.text)).toContain(`Your reason was not saved: ${CAR}`);
  });

  it('too long: nothing is cut, and the page says so', async () => {
    const app = await setup();
    const long = 'word '.repeat(50).trim();
    const res = await app.post({ reason: long });
    expect(res.status).toBe(400);
    expect(app.said(res.text)).toContain(
      'That did not save. The reason can be 200 characters at most.',
    );
    expect(res.text).toContain(long);
    expect(app.forgive).not.toHaveBeenCalled();
  });

  it('the list cannot be read either: the words are still given back', async () => {
    const app = await setup({ storeDownAfter: 0 });
    const res = await app.post({ reason: CAR });
    expect(res.status).toBe(503);
    expect(res.text).toContain(CAR);
  });

  it('the page script gets the words, and where to go', async () => {
    const app = await setup();
    const ok = await app.post({ reason: CAR }, true);
    expect([ok.status, ok.body]).toEqual([
      200,
      { to: `/host${PAGE}?forgave=${LINH}#p-${LINH}` },
    ]);
    const old = await setup({ save: 'stale' });
    const no = await old.post({ reason: CAR }, true);
    expect([no.status, no.body]).toEqual([
      409,
      {
        message:
          'Someone changed this while your page was open. Nothing was changed.',
      },
    ]);
  });

  it('nonsense is refused before anything is saved', async () => {
    const app = await setup();
    for (const bad of [
      { memberId: 'x' },
      { memberId: '99999' },
      { version: '-1' },
      { version: '1e3' },
      { siteSaid: 'maybe' },
      { forgive: 'perhaps' },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const { status } = await app.post(bad);
      expect([400, 409], JSON.stringify(bad)).toContain(status);
    }
    expect(app.forgive).not.toHaveBeenCalled();
  });

  it('the reason is in no log and no address', async () => {
    const lines: string[] = [];
    for (const out of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, out).mockImplementation((...args) => {
        lines.push(args.map(String).join(' '));
      });
    }
    vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      lines.push(String(text));
      return true;
    });
    const app = await setup({ save: new Error(CAR) });
    const res = await app.post({ reason: CAR });
    vi.restoreAllMocks();
    expect(res.status).toBe(503);
    expect(lines.join('\n')).not.toContain('car broke');
  });
});

describe('a no-show that Meetup alone had, and has no more', () => {
  const READ = new Date(AFTER.getTime() + HOUR);
  const others = PEOPLE.filter((name) => name !== 'Linh');
  const without = others.map((name) => markOf(name, 'here'));
  const base = {
    now: READ,
    marks: without,
    event: { readAt: READ, meetupSays: new Map() },
    side: { forgiveness: [forgiven({ reason: CAR })] },
  };

  it.each([
    ['a plain yes again', {}],
    [
      'marked as attended',
      { event: { readAt: READ, meetupSays: new Map([[LINH, 'attended']]) } },
    ],
    ['off the list', { going: { going: others } }],
    ['here on our site', { marks: [...without, markOf('Linh', 'here')] }],
  ] as [string, Parameters<typeof setup>[0]][])(
    '%s: the host’s forgiveness ends',
    async (_what, over) => {
      const app = await setup({ ...base, ...over });
      const { status, text } = await app.get();
      expect(status).toBe(200);
      expect(text).not.toContain('car broke');
      expect(app.outlived.mock.calls).toEqual([
        [{ eventId: EVENT_ID, memberId: LINH, readAt: READ }],
      ]);
    },
  );

  it.each([
    [
      'Meetup still has it',
      { event: { readAt: READ, meetupSays: new Map([[LINH, 'no-show']]) } },
    ],
    [
      'our site has a no-show',
      { marks: [...without, markOf('Linh', 'no-show')] },
    ],
    [
      'leadership forgave it',
      { side: { forgiveness: [forgiven({ role: 'leadership' })] } },
    ],
    [
      'it was taken back',
      { side: { forgiveness: [forgiven({ forgiven: false })] } },
    ],
    ['the read does not say', { event: { readAt: READ } }],
    ['nobody knows when it was read', { event: { meetupSays: new Map() } }],
    ['the list came back empty', { going: { going: [] } }],
    ['the switch is off', { side: 'off' }],
    ['our answers cannot be read', { side: 'down' }],
  ] as [string, Parameters<typeof setup>[0]][])(
    '%s: nothing is touched',
    async (_what, over) => {
      const app = await setup({ ...base, ...over });
      expect((await app.get()).status).toBe(200);
      expect(app.outlived).not.toHaveBeenCalled();
    },
  );

  it('when that cannot be saved the page still works', async () => {
    const app = await setup({ ...base, outlived: new Error('down') });
    expect((await app.get()).status).toBe(200);
  });
});

describe('the switch', () => {
  it('off: the page is as before, and nothing can be forgiven', async () => {
    const app = await setup({
      side: 'off',
      event: { meetupSays: new Map([[LINH, 'attended']]) },
    });
    const { text } = await app.get();
    for (const words of [
      'orgive',
      'orgave',
      'Marked on Meetup',
      'Meetup says',
    ]) {
      expect(squash(text)).not.toContain(words);
    }
    expect((await app.post({ reason: CAR })).status).toBe(409);
    expect(app.forgive).not.toHaveBeenCalled();
  });

  it('our tables cannot be read: Forgive is hidden, marking goes on, and the page says so', async () => {
    const app = await setup({ side: 'down' });
    const { status, text } = await app.get();
    expect(status).toBe(200);
    expect(squash(text)).toContain(
      'No-shows cannot be forgiven right now, and one that is forgiven shows as a no-show. You can still mark everyone.',
    );
    expect(text).not.toContain('/checkin/forgive"');
    expect(app.said(text)).toContain('Change');
    const res = await app.post({ reason: CAR });
    expect(res.status).toBe(503);
    expect(res.text).toContain(CAR);
  });
});
