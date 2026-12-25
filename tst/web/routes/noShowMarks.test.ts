import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  DecideMarkInput,
  ForgiveMarkInput,
} from '../../../src/lib/noShows/decide.js';
import type {
  LiveDecision,
  LiveForgiveness,
  LiveSide,
} from '../../../src/lib/noShows/marks.js';
import type { SiteAnswer } from '../../../src/lib/noShows/merge.js';
import type {
  NoShowDifferencePayload,
  NoShowForgivenPayload,
  NoShowPayload,
} from '../../../src/lib/reports/types.js';
import type { WorkspaceRow } from '../../../src/lib/workspace/types.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { ORIGIN, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  SEPT,
  banRow,
  fakeBans,
  fakeOrganizerDeps,
  fakePageDeps,
  fakeSnapshots,
  fakeSuspensions,
  fakeWorkspace,
  fakeWorkspaceActions,
  noShowCase,
  noShowPayload,
  seedRow,
  suspensionRecord,
  workspaceRow,
} from './pageFakes.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeServers();
});

const MONTH = '/dashboard/no-shows/2026-09';
const MARKS = `${MONTH}/marks`;
const HISTORY = '/dashboard/no-show-history/2026-09';
const LEAD = '223456789012345678';
const BUILT_AT = new Date('2026-10-01T15:00:00Z');

const event = (id: string, title: string, day = '13') => ({
  id,
  title,
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
  dateTime: `2026-09-${day}T19:00:00-07:00`,
});
const member = (id: string, name: string) => ({
  id,
  name,
  memberUrl: `https://www.meetup.com/members/${id}/`,
});
const GAMES = event('9005', 'Sample Board Games');
const HIKE = event('9019', 'Sample Hike', '19');
const CASEY = member('1001', 'Sample Casey');
const DREW = member('1002', 'Sample Drew');

const difference = (
  over: Partial<NoShowDifferencePayload> = {},
): NoShowDifferencePayload => ({
  event: GAMES,
  member: CASEY,
  meetupSays: 'no-show',
  siteSays: 'here',
  ...over,
});
const siteRead = {
  eventIds: ['9005', '9019', '9026'],
  marks: 'x',
  allDecisions: 0,
  allForgiveness: 0,
};
/** Casey: one no-show from both places, and a mark at Sample Board Games that waits. */
const payload = (over: Partial<NoShowPayload> = {}) =>
  noShowPayload({
    cases: [
      noShowCase(1, {
        member: CASEY,
        counted: [{ ...HIKE, source: 'both' }],
      }),
    ],
    cleared: [],
    departed: [],
    differences: [difference()],
    forgiven: [],
    siteRead,
    ...over,
  });
const mark = (eventId: string, memberId: string, answer: SiteAnswer) => ({
  eventId,
  memberId,
  answer,
});
const decision = (over: Partial<LiveDecision> = {}): LiveDecision => ({
  eventId: '9005',
  memberId: '1001',
  counts: true,
  meetupSaid: 'no-show',
  siteSaid: 'here',
  by: LEAD,
  at: new Date('2026-10-06T23:10:00Z'),
  version: 7,
  ...over,
});
const forgiveness = (over: Partial<LiveForgiveness> = {}): LiveForgiveness => ({
  eventId: '9019',
  memberId: '1001',
  forgiven: true,
  role: 'leadership',
  by: LEAD,
  at: new Date('2026-10-06T23:10:00Z'),
  version: 3,
  ...over,
});
/** Our side now; Casey's no-show at the hike is on our site too. */
const side = (over: Partial<LiveSide> = {}): LiveSide => ({
  since: new Date('2026-01-01T00:00:00Z'),
  marks: [mark('9005', '1001', 'here'), mark('9019', '1001', 'no-show')],
  decisions: [],
  forgiveness: [],
  ...over,
});
const forgivenRow = (
  over: Partial<NoShowForgivenPayload> = {},
): NoShowForgivenPayload => ({
  event: GAMES,
  member: DREW,
  by: 'host',
  meetupSays: 'no-show',
  siteSays: 'forgiven',
  ...over,
});

interface Options {
  payload?: NoShowPayload;
  live?: Partial<LiveSide> | Error | undefined;
  leader?: boolean | Error;
  row?: Partial<WorkspaceRow>;
  records?: Parameters<typeof fakeSuspensions>[2];
  on?: boolean;
  decide?: (input: DecideMarkInput) => Promise<string>;
  forgive?: (input: ForgiveMarkInput) => Promise<string>;
  memberIdOf?: (discordUserId: string) => Promise<string | undefined>;
  /** Members with an active ban. */
  banned?: string[];
  /** false: production before this part existed. */
  wired?: boolean;
}

async function setup(options: Options = {}) {
  const live = vi.fn(async (_ids: string[]) => {
    const now = 'live' in options ? options.live : {};
    if (now instanceof Error) {
      throw now;
    }
    return now && side(now);
  });
  const decide = vi.fn(options.decide ?? (async () => 'saved'));
  const forgive = vi.fn(options.forgive ?? (async () => 'saved'));
  const isLeadership = vi.fn(async (_userId: string) => {
    if (options.leader instanceof Error) {
      throw options.leader;
    }
    return options.leader ?? true;
  });
  const actions = fakeWorkspaceActions();
  const row = workspaceRow({
    id: 1,
    memberId: '1001',
    memberName: 'Sample Casey',
    classification: 'warning',
    ...options.row,
  });
  const workspace = fakeWorkspace({
    rows: [row],
    months: [
      {
        period: SEPT,
        snapshotId: 41,
        snapshotBuiltAt: BUILT_AT,
        syncedAt: BUILT_AT,
      },
    ],
    events: [],
  });
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership,
          workspaceActions: actions,
          workspace: async () => workspace,
          snapshots: async () =>
            fakeSnapshots([
              seedRow('no_show', SEPT, options.payload ?? payload(), {
                id: 41,
                builtAt: BUILT_AT,
              }),
            ]),
          suspensions: async () =>
            fakeSuspensions({}, [], options.records ?? []),
          staffNames: async () => ({ [LEAD]: 'Sample Lead' }),
          bans: async () =>
            fakeBans({
              active: (options.banned ?? []).map((memberId) =>
                banRow({ id: 1, memberId }),
              ),
            }),
          ...(options.wired !== false && {
            noShowMarks: {
              on: async () => options.on ?? true,
              live,
              decide: decide as never,
              forgive: forgive as never,
              waiting: async () => undefined,
              memberIdOf: options.memberIdOf ?? (async () => undefined),
            },
          }),
        }),
      }),
  });
  const cookie = await signIn(req);
  const get = async (path: string) => {
    const res = await req.get(path).set('Cookie', cookie);
    return { status: res.status, raw: res.text, text: words(res.text) };
  };
  const post = async (path: string, body: Record<string, string>) => {
    const home = await req.get('/dashboard').set('Cookie', cookie);
    return req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({
        _csrf: /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '',
        ...body,
      });
  };
  return { get, post, live, decide, forgive, isLeadership, actions, workspace };
}

/** What a reader sees of a page, on one line. */
const words = (body: string) =>
  body
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/ ([.,:)])/g, '$1');
/** The part of the page about marks, and one member card. */
const section = (raw: string) =>
  /<div id="marks">[\s\S]*?(?=<details class="ui-collapsible" open>\s*<summary>\s*<span class="ui-collapsible-title">To do)/.exec(
    raw,
  )?.[0] ?? '';
const cardOf = (raw: string) =>
  /<div class="card ws-card" data-keep-place="1">[\s\S]*?<summary>History/.exec(
    raw,
  )?.[0] ?? '';

describe('where a no-show was marked', () => {
  it('has a tag on every counted line, on the card and in the history', async () => {
    const counted = [
      { ...event('1', 'Sample One', '01'), source: 'meetup' as const },
      { ...event('2', 'Sample Two', '02'), source: 'site' as const },
      { ...event('3', 'Sample Three', '03'), source: 'both' as const },
      { ...event('4', 'Sample Four', '04'), source: 'late-drop' as const },
    ];
    const { get } = await setup({
      payload: payload({
        cases: [noShowCase(1, { member: CASEY, counted })],
        cleared: [
          { member: DREW, lastSuspendedDay: '2026-09-20', events: counted },
        ],
        differences: [],
      }),
      live: { marks: ['2', '3'].map((id) => mark(id, '1001', 'no-show')) },
    });
    const lines =
      'Sample One Sep 1, 2026 Meetup Sample Two Sep 2, 2026 Our site ' +
      'Sample Three Sep 3, 2026 Our site Meetup ' +
      'Sample Four Sep 4, 2026 Dropped out late';
    expect(words(cardOf((await get(MONTH)).raw))).toContain(lines);
    const { text: history, raw } = await get(HISTORY);
    // A tag that cannot wrap made the history wider than an 800px screen.
    expect(raw).toMatch(/class="badge neutral wrap"\s*>Dropped out late/);
    expect(raw).not.toMatch(/class="badge neutral"\s*>Dropped out late/);
    expect(history).toContain(lines);
    expect(history).toContain(
      'Sample One (Sep 1, 2026) Meetup, Sample Two (Sep 2, 2026) Our site,',
    );
  });

  it('a report from Meetup alone has none, reads nothing of ours and is the same page', async () => {
    const old = payload({
      cases: [noShowCase(1, { member: CASEY, counted: [HIKE] })],
    });
    delete old.differences;
    delete old.forgiven;
    delete old.siteRead;
    const now = await setup({ payload: old });
    const before = await setup({ payload: old, wired: false });
    const page = await now.get(MONTH);
    const strip = (raw: string) =>
      raw
        .replace(/nonce="[^"]*"/g, '')
        .replace(/nonce-[^'"]*/g, '')
        .replace(/name="_csrf" value="[^"]*"/g, '');
    expect(strip(page.raw)).toBe(strip((await before.get(MONTH)).raw));
    expect(now.live).not.toHaveBeenCalled();
    expect(page.raw).not.toContain('id="marks"');
    expect(page.text).not.toContain('Our site');
  });

  it('switched off again: the report in place keeps its tags, and nothing can be decided', async () => {
    const { get } = await setup({ live: undefined });
    const page = await get(MONTH);
    expect(page.raw).not.toContain('id="marks"');
    expect(page.text).not.toContain('not counted yet');
    expect(words(cardOf(page.raw))).toContain('Our site Meetup');
  });
});

describe('marks that differ, for leadership', () => {
  it('lists who, where and what each side says, with the two answers', async () => {
    const { get, live } = await setup();
    const page = await get(MONTH);
    expect(live).toHaveBeenCalledExactlyOnceWith(['9005', '9019']);
    const part = section(page.raw);
    expect(words(part)).toContain(
      'Marks that differ 1 to decide Our site and Meetup say different things about these people. Each one counts as a no-show ' +
        'unless someone on the Leadership Team decides they were there. Nothing is changed on Meetup. ' +
        '"Count as a no-show" also corrects our own check-in record. A mark on Meetup can only be changed on Meetup. ' +
        'Sample Casey Counted Sample Board Games Sep 13, 2026 ' +
        'Our site: Here · Meetup: No-show Count as a no-show They were there',
    );
    expect(part).toContain('<details class="ui-collapsible" open>');
    // Above To do.
    expect(page.raw.indexOf('id="marks"')).toBeLessThan(
      page.raw.indexOf('>To do</span>'),
    );
    for (const [name, value] of [
      ['event', '9005'],
      ['member', '1001'],
      ['meetupSaid', 'no-show'],
      ['siteSaid', 'here'],
      ['version', '0'],
    ]) {
      expect(part.replace(/\s+/g, ' ')).toContain(
        `name="${name}" value="${value}"`,
      );
    }
    expect(part).toContain('aria-label="They were there, Sample Casey"');
  });

  it.each([
    [true, undefined, 'Counted', 'They were there'],
    [false, undefined, 'They were there', 'Count as a no-show'],
    [true, 'count', 'Counted', 'They were there'],
    [false, 'were-there', 'They were there', 'Count as a no-show'],
  ] as [boolean, NoShowDifferencePayload['decision'], string, string][])(
    'decided count=%s, in the report %s: %s, and Change offers the other answer',
    async (counts, inReport, badge, other) => {
      const { get } = await setup({
        payload: payload({ differences: [difference({ decision: inReport })] }),
        live: {
          marks: [mark('9005', '1001', counts ? 'no-show' : 'here')],
          decisions: [decision({ counts })],
        },
      });
      const raw = section((await get(MONTH)).raw);
      const text = words(raw);
      expect(text).toContain('Marks that differ 1 decided');
      expect(text).toContain(`Sample Casey ${badge} Sample Board Games`);
      // Still what our site said before it was corrected.
      expect(text).toContain('Our site: Here · Meetup: No-show');
      expect(text).toContain('Decided by Sample Lead, Oct 6, 2026 4:10 PM');
      expect(
        text.includes(
          'Our check-in record was corrected from here to no-show. Change',
        ),
      ).toBe(counts);
      expect(text).toContain(`Cancel ${other}`);
      expect(text).toContain(
        counts
          ? 'it no longer counts and our check-in record goes back to what it was.'
          : 'it counts as a no-show and our check-in record says so too.',
      );
      // The form carries our record as it is now.
      expect(raw.replace(/\s+/g, ' ')).toContain(
        `name="siteSaid" value="${counts ? 'no-show' : 'here'}"`,
      );
    },
  );

  it('the host said no-show again after it was counted: no word that our record goes back', async () => {
    const { get } = await setup({
      payload: payload({ differences: [difference({ decision: 'count' })] }),
      live: {
        marks: [mark('9005', '1001', 'no-show')],
        decisions: [decision({ beforeMark: true })],
      },
    });
    const text = words(section((await get(MONTH)).raw));
    expect(text).toContain('If you change it, it no longer counts.');
    expect(text).not.toContain('goes back to what it was');
  });

  it('a mark changed after the decision: it stands, and both answers are there again', async () => {
    const { get } = await setup({
      payload: payload({ differences: [difference({ decision: 'count' })] }),
      live: { decisions: [decision()] },
    });
    const text = words(section((await get(MONTH)).raw));
    expect(text).toContain('Marks that differ 1 to decide');
    expect(text).toContain(
      'A mark changed after this decision (count it). The decision stands until someone decides again. ' +
        'Count as a no-show They were there',
    );
  });

  it('our mark changed since the report: no answer can be given', async () => {
    const { get } = await setup({
      live: { marks: [mark('9005', '1001', 'no-show')] },
    });
    const part = section((await get(MONTH)).raw);
    expect(words(part)).toContain(
      'The mark on our site has changed since this report. The next report settles it.',
    );
    expect(part).not.toContain('<form');
    expect(words(part)).toContain('Marks that differ nothing to decide');
  });

  it('shows 50 at a time, by a page of its own', async () => {
    const differences = Array.from({ length: 53 }, (_, i) =>
      difference({ member: member(String(5000 + i), `Sample P${i}`) }),
    );
    const { get } = await setup({
      payload: payload({ differences }),
      live: {
        marks: differences.map((d) => mark('9005', d.member.id, 'here')),
      },
    });
    const first = section((await get(MONTH)).raw);
    expect(first.match(/>Counted</g)).toHaveLength(50);
    expect(words(first)).toContain('53 to decide');
    expect(first).toContain(`href="${MONTH}?marks=2#marks"`);
    const second = section((await get(`${MONTH}?marks=2`)).raw);
    expect(second.match(/>Counted</g)).toHaveLength(3);
    expect(words(second)).toContain('Previous Page 2');
    expect(second).toContain('name="marks" value="2"');
    // Past the end is the last page, never an empty one.
    expect(
      section((await get(`${MONTH}?marks=9`)).raw).match(/>Counted</g),
    ).toHaveLength(3);
  });

  it('the ones that waited when the report was built come first', async () => {
    const { get } = await setup({
      payload: payload({
        differences: [
          difference({ decision: 'count' }),
          difference({ member: DREW }),
        ],
      }),
      live: {
        marks: [mark('9005', '1001', 'no-show'), mark('9005', '1002', 'here')],
        decisions: [decision()],
      },
    });
    const text = words(section((await get(MONTH)).raw));
    expect(text.indexOf('Sample Drew')).toBeLessThan(
      text.indexOf('Sample Casey'),
    );
    expect(text).toContain('1 to decide');
  });

  describe("a host's reason", () => {
    const WHY = 'The <car> broke down.';
    const open = async (over: Options = {}) => {
      const app = await setup({
        payload: payload({ forgiven: [forgivenRow()] }),
        live: {
          marks: [mark('9005', '1002', 'no-show')],
          forgiveness: [
            forgiveness({
              eventId: '9005',
              memberId: '1002',
              role: 'host',
              by: '4242',
              reason: WHY,
            }),
          ],
        },
        memberIdOf: async () => '8001',
        ...over,
      });
      return app.get(MONTH);
    };

    it('is shown to leadership, escaped, in the list of forgiven no-shows', async () => {
      const { text, raw } = await open();
      expect(text).toContain('forgiven by the host, Oct 6, 2026 Reason:');
      expect(raw).toContain('The &lt;car&gt; broke down.');
      expect(raw).not.toContain('<car>');
    });

    it.each([
      ['a moderator', { leader: false }],
      ['anyone while Discord cannot say', { leader: new Error('down') }],
      ['the leader it is about', { memberIdOf: async () => '1002' }],
      [
        'anyone while it is not known who is reading',
        {
          memberIdOf: async () => {
            throw new Error('down');
          },
        },
      ],
      ['a leader with no Meetup link', { memberIdOf: async () => undefined }],
    ] as [string, Options][])('is not shown to %s', async (_who, over) => {
      const { raw, status } = await open(over);
      expect(status).toBe(200);
      expect(raw).not.toContain('broke down');
    });

    it('a leader with no Meetup link is told how to see it, and nobody else is', async () => {
      const line = 'Link your Meetup account to see the reasons.';
      const none = { memberIdOf: async () => undefined };
      expect((await open(none)).text).toContain(line);
      expect((await open()).text).not.toContain(line);
      expect((await open({ ...none, leader: false })).text).not.toContain(line);
      // With no reason on the page there is nothing to link for.
      const { text } = await open({ ...none, live: {} });
      expect(text).not.toContain(line);
    });
  });

  it('who was forgiven, folded, below the marks: who forgave it, and Take back', async () => {
    const { get } = await setup({
      payload: payload({
        forgiven: [
          forgivenRow({ event: HIKE, siteSays: 'no-show', by: 'leadership' }),
          forgivenRow(),
          forgivenRow({ event: HIKE, by: 'meetup', meetupSays: 'excused' }),
        ].map((f, i) => ({
          ...f,
          member: member(String(1002 + i), `Sample P${i}`),
        })),
      }),
      live: {
        marks: [
          mark('9005', '1001', 'here'),
          mark('9019', '1001', 'no-show'),
          mark('9019', '1002', 'no-show'),
          mark('9005', '1003', 'forgiven'),
        ],
        forgiveness: [forgiveness({ memberId: '1002' })],
      },
    });
    const { raw } = await get(MONTH);
    const part = /<div id="forgiven">[\s\S]*?<\/details>/.exec(raw)?.[0] ?? '';
    expect(words(part)).toContain(
      'Forgiven 3, not counted These no-shows stay on record and do not count. ' +
        'Sample P0 · Sample Hike Sep 19, 2026 · forgiven by Sample Lead, Oct 6, 2026 Take back ' +
        'Sample P1 · Sample Board Games Sep 13, 2026 · forgiven by the host Take back ' +
        'Sample P2 · Sample Hike Sep 19, 2026 · excused on Meetup',
    );
    expect(part.match(/Take back<\/button>/g)).toHaveLength(2);
    expect(part).not.toContain('open>');
    expect(raw.indexOf('id="marks"')).toBeLessThan(
      raw.indexOf('id="forgiven"'),
    );
    // Taken back there: it opens, with what happened.
    const after = (await get(`${MONTH}?mark=taken-back`)).raw;
    expect(words(after)).toContain(
      'not counted Taken back. This no-show is no longer forgiven.',
    );
  });

  it('asks Discord on every load, not the 60-second answer', async () => {
    const { get, isLeadership } = await setup();
    await get(MONTH);
    isLeadership.mockResolvedValue(false);
    const page = await get(MONTH);
    expect(section(page.raw)).not.toContain('Sample Casey');
    expect(section(page.raw)).not.toContain('<form');
  });

  it('a failed read says so, for the list and the card', async () => {
    const { get } = await setup({ live: new Error('down') });
    const page = await get(MONTH);
    expect(page.status).toBe(200);
    expect(words(section(page.raw))).toContain(
      "Marks that differ between our site and Meetup, and forgiven no-shows, can't be read right now.",
    );
    expect(section(page.raw)).not.toContain('Sample Casey');
  });
});

describe('marks that differ, for a moderator', () => {
  it('says how many wait, without names, links or buttons', async () => {
    const { get } = await setup({
      leader: false,
      payload: payload({
        differences: [difference({ member: DREW })],
        forgiven: [forgivenRow({ event: HIKE })],
      }),
      live: {
        marks: [mark('9005', '1002', 'here'), mark('9019', '1002', 'forgiven')],
      },
    });
    const page = await get(MONTH);
    const part = section(page.raw);
    expect(words(part).trim()).toBe(
      '1 mark differs between our site and Meetup. It counts as a no-show unless the Leadership Team decides they were there.',
    );
    expect(part).not.toMatch(/<a |<form|<button/);
    expect(page.text).not.toContain('Sample Drew');
  });

  it('more than one, and none once they are decided', async () => {
    const differences = [difference(), difference({ member: DREW })];
    const marks = [mark('9005', '1001', 'here'), mark('9005', '1002', 'here')];
    const two = await setup({
      leader: false,
      payload: payload({ differences }),
      live: { marks },
    });
    expect(words(section((await two.get(MONTH)).raw))).toContain(
      '2 marks differ between our site and Meetup. They count as no-shows unless the Leadership Team decides they were there.',
    );
    const none = await setup({
      leader: false,
      live: {
        marks: [mark('9005', '1001', 'no-show')],
        decisions: [decision()],
      },
    });
    expect((await none.get(MONTH)).raw).not.toContain('id="marks"');
  });

  it.each([
    [
      1,
      '1 late drop-out differs from Meetup. It is not counted until the Leadership Team decides.',
    ],
    [
      2,
      '2 late drop-outs differ from Meetup. They are not counted until the Leadership Team decides.',
    ],
  ])('%i late drop-out(s): apart from a mark that counts', async (n, line) => {
    const drops = [HIKE, event('9026', 'Sample Tea Tasting', '26')]
      .slice(0, n)
      .map((e) =>
        difference({ event: e, meetupSays: 'attended', siteSays: 'late-drop' }),
      );
    const live = { marks: [mark('9005', '1001', 'here')] };
    const report = payload({
      cases: [],
      differences: [difference(), ...drops],
    });
    const { get } = await setup({ leader: false, payload: report, live });
    expect(words(section((await get(MONTH)).raw)).trim()).toBe(
      `1 mark differs between our site and Meetup. It counts as a no-show unless the Leadership Team decides they were there. ${line}`,
    );
    const lead = await setup({ payload: report, live });
    expect(words(section((await lead.get(MONTH)).raw))).toContain(
      'Each one counts as a no-show unless someone on the Leadership Team decides they were there. ' +
        'A late drop-out is the other way round: it is not counted until they decide. Nothing is changed on Meetup.',
    );
  });

  it('Discord cannot say who is asking: what a moderator sees, and why', async () => {
    const { get } = await setup({ leader: new Error('down') });
    const part = section((await get(MONTH)).raw);
    expect(words(part)).toContain(
      'Discord could not be reached to check your role, so the marks that differ and the forgiven no-shows are hidden. Reload in a minute.',
    );
    expect(part).not.toContain('Sample Casey');
  });
});

describe("a person's card", () => {
  it.each([
    [true, 'See marks that differ'],
    [false, 'The Leadership Team can decide they were there.'],
  ])('leadership %s: names the mark that differs', async (leader, end) => {
    const { get } = await setup({ leader });
    const card = cardOf((await get(MONTH)).raw);
    expect(words(card)).toContain(
      `1 no-show counts though our site and Meetup differ: Sample Board Games, Sep 13. Our site says here, Meetup says no-show. ${end}`,
    );
    expect(card.includes('#marks"')).toBe(leader);
  });

  it('one that counts and is not in the number yet: it will count', async () => {
    // Leadership took its forgiveness back after the report was built.
    const forgiven = [GAMES, event('9026', 'Sample Tea Tasting', '26')].map(
      (e) =>
        forgivenRow({
          event: e,
          member: CASEY,
          by: 'leadership',
          siteSays: 'here',
        }),
    );
    const live = {
      marks: [mark('9005', '1001', 'here'), mark('9026', '1001', 'here')],
      forgiveness: ['9005', '9026'].map((eventId) =>
        forgiveness({ eventId, forgiven: false }),
      ),
    };
    const textWith = async (n: number) => {
      const { get } = await setup({
        leader: false,
        payload: payload({ differences: [], forgiven: forgiven.slice(0, n) }),
        live,
      });
      return words(cardOf((await get(MONTH)).raw));
    };
    const one = await textWith(1);
    expect(one).toContain('Counted no-shows: 1 Sample Hike');
    expect(one).toContain(
      '1 no-show will count when the report is built again, though our site and Meetup differ: ' +
        'Sample Board Games, Sep 13. Our site says here, Meetup says no-show. The Leadership Team can decide they were there.',
    );
    expect(one).not.toContain('no-show counts though');
    const two = await textWith(2);
    expect(two).toContain(
      '2 no-shows will count when the report is built again, though our site and Meetup differ:',
    );
    expect(two).not.toContain('no-shows count though');
  });

  it('one in the number and one that is not yet: each is said for itself', async () => {
    const { get } = await setup({
      payload: payload({
        forgiven: [
          forgivenRow({
            event: HIKE,
            member: CASEY,
            by: 'leadership',
            siteSays: 'here',
          }),
        ],
        cases: [
          noShowCase(1, {
            member: CASEY,
            counted: [{ ...GAMES, source: 'meetup' }],
          }),
        ],
      }),
      live: {
        marks: [mark('9005', '1001', 'here'), mark('9019', '1001', 'here')],
        forgiveness: [forgiveness({ forgiven: false })],
      },
    });
    const text = words(cardOf((await get(MONTH)).raw));
    expect(text).toContain(
      '1 no-show counts though our site and Meetup differ: Sample Board Games,',
    );
    expect(text).toContain(
      '1 no-show will count when the report is built again, though our site and Meetup differ: Sample Hike,',
    );
  });

  it('they were there: the card says its numbers do not have the answer yet, until the report does', async () => {
    const both = noShowCase(1, {
      member: CASEY,
      classification: 'suspension',
      counted: [
        { ...GAMES, source: 'meetup' },
        { ...HIKE, source: 'both' },
      ],
    });
    const row = { classification: 'suspension' as const };
    const live = { decisions: [decision({ counts: false })] };
    const { get } = await setup({
      live,
      leader: false,
      row,
      payload: payload({ cases: [both] }),
    });
    const text = words(cardOf((await get(MONTH)).raw));
    expect(text).toContain(
      'An answer about Sample Board Games, Sep 13 is not in the report yet.',
    );
    expect(text).not.toContain('counts though');
    const after = await setup({
      live,
      payload: payload({
        differences: [difference({ decision: 'were-there' })],
      }),
    });
    expect(words(cardOf((await after.get(MONTH)).raw))).not.toContain(
      'in the report yet',
    );
  });

  const suspended = suspensionRecord({
    id: 77,
    memberId: '1001',
    suspendedAt: new Date('2026-10-02T00:00:00Z'),
  });
  const row = {
    status: 'suspended' as const,
    suspensionRecordId: 77,
    classification: 'warning' as const,
  };
  const STAYS = 'The suspension stays unless the Leadership Team voids it.';

  it('suspended and only one no-show left: the suspension stays', async () => {
    const { get } = await setup({ row, records: [suspended] });
    expect(words(cardOf((await get(MONTH)).raw))).toContain(
      `With the marks as they are now, this would be a warning. ${STAYS}`,
    );
  });

  it('not when it is a new no-show after that same suspension', async () => {
    const { get } = await setup({
      row,
      records: [suspended],
      payload: payload({
        cases: [
          noShowCase(1, {
            member: CASEY,
            counted: [{ ...HIKE, source: 'both' }],
            since: { day: '2026-10-02', reason: 'last-suspension' },
          }),
        ],
      }),
    });
    expect(words(cardOf((await get(MONTH)).raw))).not.toContain(STAYS);
  });

  it('suspended and no longer in the report: the suspension stays', async () => {
    const dropped = { ...row, inLatestSnapshot: false };
    const { get } = await setup({ row: dropped, records: [suspended] });
    expect(words(cardOf((await get(MONTH)).raw))).toContain(
      `No longer in the latest report for this month. ${STAYS}`,
    );
    const meetupOnly = payload();
    delete meetupOnly.siteRead;
    const off = await setup({
      row: dropped,
      records: [suspended],
      payload: meetupOnly,
    });
    expect(words(cardOf((await off.get(MONTH)).raw))).not.toContain(STAYS);
  });
});

describe('sending an answer', () => {
  const form = {
    event: '9005',
    member: '1001',
    counts: 'yes',
    meetupSaid: 'no-show',
    siteSaid: 'here',
    version: '0',
  };

  it('saves it as the session’s user after a live check, and comes back to the list', async () => {
    const { post, decide, isLeadership, get } = await setup();
    const res = await post(MARKS, {
      ...form,
      by: '999999999999999999',
      marks: '2',
      page: '3',
    });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      `${MONTH}?mark=saved&page=3&marks=2#marks`,
    );
    expect(isLeadership).toHaveBeenCalled();
    expect(decide).toHaveBeenCalledExactlyOnceWith({
      period: SEPT,
      eventId: '9005',
      memberId: '1001',
      counts: true,
      meetupSaid: 'no-show',
      siteSaid: 'here',
      version: 0,
      by: '123456789012345678',
      leadershipConfirmed: true,
    });
    expect(words(section((await get(`${MONTH}?mark=saved`)).raw))).toContain(
      'Saved. The rest of this page updates in about 15 minutes, or later if a report cannot be built right now.',
    );
    expect((await get(`${MONTH}?mark=<b>`)).raw).not.toContain('<b>');
  });

  it('a moderator is refused, nothing is saved, and it is logged without a name', async () => {
    const { post, decide, actions } = await setup({ leader: false });
    const res = await post(MARKS, form);
    expect(res.headers.location).toBe(`${MONTH}?mark=not-leadership#marks`);
    await post(MARKS, form);
    expect(decide).not.toHaveBeenCalled();
    // Once a minute per person.
    expect(actions.moderationLog).toHaveBeenCalledTimes(1);
    const [entry] = actions.moderationLog.mock.calls[0] as unknown as [
      { title: string; description: string },
    ];
    expect(entry.description).toContain('decide a no-show mark');
    expect(`${entry.title} ${entry.description}`).not.toMatch(
      /Casey|1001|9005/,
    );
  });

  it('Discord down: refused too', async () => {
    const { post, decide } = await setup({ leader: new Error('down') });
    const res = await post(MARKS, form);
    expect(res.headers.location).toBe(
      `${MONTH}?mark=leadership-unavailable#marks`,
    );
    expect(decide).not.toHaveBeenCalled();
  });

  it('out of date: 409, says nothing was saved, with a way back', async () => {
    const { post } = await setup({ decide: async () => 'stale' });
    const res = await post(MARKS, form);
    expect(res.status).toBe(409);
    expect(words(res.text)).toContain(
      'This page was out of date Nothing was saved. A mark or an answer changed after you opened it.',
    );
    expect(res.text).toContain(`href="${MONTH}#marks"`);
  });

  it.each([
    [{ counts: 'maybe' }],
    [{ version: '-1' }],
    [{ version: 'x' }],
    [{ event: '' }],
    [{ member: 'abc' }],
  ])('a broken form saves nothing: %j', async (over) => {
    const { post, decide } = await setup();
    const res = await post(MARKS, { ...form, ...over });
    expect(res.headers.location).toBe(`${MONTH}?mark=invalid#marks`);
    expect(decide).not.toHaveBeenCalled();
  });

  it('a failure says so', async () => {
    const { post } = await setup({
      decide: async () => {
        throw new Error('down');
      },
    });
    const res = await post(MARKS, form);
    expect(res.headers.location).toBe(`${MONTH}?mark=error#marks`);
  });

  it.each([
    ['off', { on: false }],
    ['not there', { wired: false }],
  ])(
    'with the switch %s there is no such page, and no refusal is logged',
    async (_n, o) => {
      const { post, decide, actions } = await setup({ ...o, leader: false });
      expect((await post(MARKS, form)).status).toBe(404);
      expect(decide).not.toHaveBeenCalled();
      expect(actions.moderationLog).not.toHaveBeenCalled();
    },
  );

  it('only a workspace month', async () => {
    const { post } = await setup();
    expect((await post('/dashboard/no-shows/2026-08/marks', form)).status).toBe(
      404,
    );
  });
});

describe('forgiving a no-show from a card', () => {
  const FORGIVE = `${MONTH}/forgive`;
  const [ONE, TWO, THREE] = [
    { ...GAMES, source: 'meetup' as const },
    { ...HIKE, source: 'site' as const },
    { ...event('9026', 'Sample Tea Tasting', '26'), source: 'both' as const },
  ];
  const suspension = (counted = [ONE, TWO, THREE]) =>
    payload({
      cases: [
        noShowCase(1, {
          member: CASEY,
          classification: 'suspension',
          counted,
        }),
      ],
      differences: [],
    });
  const marks = [
    mark('9019', '1001', 'no-show'),
    mark('9026', '1001', 'no-show'),
  ];
  const row = { classification: 'suspension' as const };
  const setupCard = (options: Options = {}) =>
    setup({ payload: suspension(), live: { marks }, row, ...options });
  const at = (eventId: string, over: Partial<LiveForgiveness> = {}) =>
    forgiveness({ eventId, ...over });

  it('one button opens the list of what counts, each with its own', async () => {
    const { get } = await setupCard();
    const card = cardOf((await get(MONTH)).raw);
    expect(words(card)).toContain(
      'Forgive a no-show Forgive a no-show Sample Casey has 3 counted no-shows. ' +
        'A forgiven one stays on record and no longer counts. Nothing changes on Meetup. ' +
        'Sample Board Games Sep 13, 2026 Meetup Forgive ' +
        'Sample Hike Sep 19, 2026 Our site Forgive ' +
        'Sample Tea Tasting Sep 26, 2026 Our site Meetup Forgive Close',
    );
    expect(card.match(/action="[^"]*\/forgive"/g)).toHaveLength(3);
    expect(card).toContain(
      'aria-label="Forgive, Sample Casey, Sample Board Games"',
    );
    // The last of the card's buttons.
    expect(card.lastIndexOf('Forgive a no-show')).toBeGreaterThan(
      card.indexOf('Edit notes'),
    );
  });

  it('a moderator has no button, and the forgiven one is out of the count for them too', async () => {
    const { get } = await setupCard({
      leader: false,
      live: { marks, forgiveness: [at('9005')] },
    });
    const page = await get(MONTH);
    const card = cardOf(page.raw);
    expect(words(card)).toContain('Counted no-shows: 2');
    expect(words(card)).toContain(
      'Forgiven, not counted: Sample Board Games Sep 13, 2026',
    );
    expect(card).not.toContain('Forgive a no-show');
    expect(page.raw).not.toContain('/forgive"');
    expect(page.raw).not.toContain('Take back');
  });

  it.each(['host', 'leadership'] as const)(
    'forgiven by %s: at once out of the count, the list and the message',
    async (role) => {
      const { get } = await setupCard({
        live: { marks, forgiveness: [at('9005', { role })] },
      });
      const card = cardOf((await get(MONTH)).raw);
      const text = words(card);
      expect(text).toContain('Counted no-shows: 2 Sample Hike');
      expect(text).toContain(
        'Forgiven, not counted: Sample Board Games Sep 13, 2026 · See forgiven',
      );
      expect(card).toContain(`href="${MONTH}#forgiven"`);
      expect(text).toContain('Sample Casey has 2 counted no-shows.');
      // Still a suspension, about the two that count.
      const message = /<textarea[\s\S]*?<\/textarea>/.exec(card)?.[0] ?? '';
      expect(message).toContain('Sample Tea Tasting');
      expect(message).not.toContain('Sample Board Games');
      expect(text).toContain('Record suspension');
    },
  );

  it('only one left: no suspension from here, and why', async () => {
    const { get, post, actions } = await setupCard({
      live: { marks, forgiveness: [at('9005'), at('9019')] },
    });
    const text = words(cardOf((await get(MONTH)).raw));
    expect(text).toContain('Counted no-shows: 1');
    expect(text).toContain(
      'With one counted no-show, this is now a warning. The card changes when the report is built again, in about 15 minutes.',
    );
    expect(text).not.toContain('Suspend member');
    expect(text).not.toContain('send the message');
    expect(text).not.toContain('Record suspension');
    // Nor from a page that was open already.
    const confirm = await get(`${MONTH}/rows/1/suspend`);
    expect(confirm.text).toContain('Too few no-shows count now');
    expect(confirm.raw).not.toContain('value="record_suspension"');
    const res = await post(`${MONTH}/rows/1`, {
      action: 'record_suspension',
      confirm: 'yes',
      version: '1',
      date: '2026-09-15',
    });
    expect(res.headers.location).toContain('result=marks-changed');
    expect(actions.perform).not.toHaveBeenCalled();
  });

  it.each([
    [2, [ONE, TWO, THREE]],
    [1, [TWO, THREE]],
  ])(
    "the month's only no-show is forgiven, %i older left: nothing to send or record",
    async (_older, counted) => {
      const { get, post, actions } = await setupCard({
        payload: {
          ...suspension(counted),
          siteRead: { ...siteRead, eventIds: ['9026'] },
        },
        live: { marks, forgiveness: [at('9026')] },
      });
      const text = words(cardOf((await get(MONTH)).raw));
      expect(text).toContain(
        "No no-show from this month counts any more. The card leaves this month's report when it is built again, in about 15 minutes.",
      );
      expect(text).toContain('Counted no-shows: 0');
      expect(text).not.toContain('this is now a warning');
      expect(text).not.toContain('Suspend member');
      expect(text).not.toContain('Send warning');
      expect(text).not.toContain('Record suspension');
      const confirm = await get(`${MONTH}/rows/1/suspend`);
      expect(confirm.text).toContain('Too few no-shows count now');
      expect(confirm.raw).not.toContain('value="record_suspension"');
      const res = await post(`${MONTH}/rows/1`, {
        action: 'record_suspension',
        confirm: 'yes',
        version: '1',
        date: '2026-09-15',
      });
      expect(res.headers.location).toContain('result=marks-changed');
      expect(actions.perform).not.toHaveBeenCalled();
    },
  );

  it('the switch off: recording a suspension reads nothing more than before', async () => {
    const { post, actions, workspace } = await setupCard({
      on: false,
      live: undefined,
    });
    // Whatever the page itself reads to come back to the card, unwired.
    const plain = await setupCard({ wired: false });
    for (const one of [post, plain.post]) {
      // eslint-disable-next-line no-await-in-loop
      await one(`${MONTH}/rows/1`, {
        action: 'record_suspension',
        confirm: 'yes',
        version: '1',
        date: '2026-09-15',
      });
    }
    expect(actions.perform).toHaveBeenCalledOnce();
    const reads = (of: typeof workspace) => vi.mocked(of).getRow.mock.calls;
    expect(reads(workspace)).toEqual(reads(plain.workspace));
  });

  it('two left, or the switch off: the suspension is recorded as before', async () => {
    for (const options of [
      { live: { marks, forgiveness: [at('9005')] } },
      { on: false, live: undefined },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const { post, actions } = await setupCard(options);
      // eslint-disable-next-line no-await-in-loop
      await post(`${MONTH}/rows/1`, {
        action: 'record_suspension',
        confirm: 'yes',
        version: '1',
        date: '2026-09-15',
      });
      expect(actions.perform).toHaveBeenCalledOnce();
    }
  });

  it('nobody is suspended when that cannot be read', async () => {
    const { post, actions } = await setupCard({ live: new Error('down') });
    const res = await post(`${MONTH}/rows/1`, {
      action: 'record_suspension',
      confirm: 'yes',
      version: '1',
      date: '2026-09-15',
    });
    expect(res.headers.location).toContain('result=error');
    expect(actions.perform).not.toHaveBeenCalled();
  });

  describe('while a no-show it depends on waits for an answer', () => {
    const SUSPEND = `${MONTH}/rows/1/suspend`;
    const TEXT =
      'Our site and Meetup disagree about a no-show this suspension depends on. ' +
      'The Leadership Team needs to answer that first. Nothing was recorded.';
    /** A line only the suspension message has. */
    const MESSAGE = 'class="copy"';
    const record = {
      action: 'record_suspension',
      confirm: 'yes',
      version: '1',
      date: '2026-09-15',
    };
    /** Meetup has a no-show at the board games, and our site says they came. */
    const here = [mark('9005', '1001', 'here'), ...marks];
    /** The board games differ, and one more counts beyond doubt. */
    const two = {
      ...suspension([ONE, TWO]),
      differences: [difference()],
    };

    it('nobody is suspended from here, and leadership gets the way back to the card', async () => {
      const { get, post, actions } = await setupCard({
        payload: two,
        live: { marks: here },
      });
      const confirm = await get(SUSPEND);
      expect(confirm.text).toContain(TEXT);
      expect(confirm.raw).toMatch(
        /href="\/dashboard\/no-shows\/2026-09\?row=1#acted"\s*>Answer on the card</,
      );
      expect(confirm.raw).not.toContain(MESSAGE);
      expect(confirm.raw).not.toContain('value="record_suspension"');
      const res = await post(`${MONTH}/rows/1`, record);
      expect(res.headers.location).toBe(
        `${MONTH}?result=needs-answer&row=1#acted`,
      );
      expect(actions.perform).not.toHaveBeenCalled();
      const card = cardOf(
        (await get(`${MONTH}?result=needs-answer&row=1`)).raw,
      );
      expect(words(card)).toContain(TEXT);
      // It counts all the same.
      expect(words(card)).toContain('Counted no-shows: 2');
    });

    it('a moderator who opens that address reads it too', async () => {
      const { get } = await setupCard({
        payload: two,
        live: { marks: here },
        leader: false,
      });
      const page = await get(`${MONTH}?result=needs-answer&row=1`);
      expect(page.text).toContain(TEXT);
      expect(page.raw).not.toContain('#marks"');
    });

    const ASK =
      'Was Sample Casey at Sample Board Games, Sep 13? Our site says here, Meetup says no-show. ' +
      "It counts as a no-show for now, and they can't be suspended until";
    const waiting = async (over: Options = {}) => {
      const all = await setupCard({
        payload: two,
        live: { marks: here },
        ...over,
      });
      const { raw, text } = await all.get(MONTH);
      return { ...all, page: text, raw: cardOf(raw), text: words(cardOf(raw)) };
    };
    /** Each answer the card offers, by its button's full name. */
    const buttons = (raw: string) =>
      [
        ...raw.matchAll(
          /<button type="submit" class="ghost" aria-label="([^"]*)"/g,
        ),
      ]
        .map(([, name]) => name)
        .filter((name) => !name.startsWith('Forgive'));

    it.each<[string, boolean | Error, string, number]>([
      ['leadership answers there', true, 'you answer.', 2],
      ['a moderator reads who does', false, 'the Leadership Team answers.', 0],
      [
        'Discord cannot say who is asking: as a moderator',
        new Error('down'),
        'the Leadership Team answers.',
        0,
      ],
    ])('the card asks: %s', async (_who, leader, end, offered) => {
      const { raw, text } = await waiting({ leader });
      expect(text).toContain(`${ASK} ${end}`);
      expect(text).not.toContain('1 no-show counts though');
      expect(buttons(raw)).toHaveLength(offered);
      expect(raw.includes('name="counts"')).toBe(offered > 0);
    });

    it.each<[string, Partial<WorkspaceRow>]>([
      ['new', {}],
      ['on hold', { status: 'on_hold' }],
      ['skipped', { status: 'skipped' }],
      ['voided', { status: 'voided' }],
    ])('%s: no message and no way to record until then', async (_s, over) => {
      for (const leader of [true, false]) {
        // eslint-disable-next-line no-await-in-loop
        const { raw, text } = await waiting({
          leader,
          row: { ...row, ...over },
        });
        expect(text).toContain(ASK);
        expect(raw).not.toContain('Suspend member');
        expect(raw).not.toContain('Record suspension');
        expect(raw).not.toContain('data-copy-box');
        expect(raw).not.toContain(MESSAGE);
        expect(raw).not.toContain('value="record_suspension"');
        expect(raw).not.toContain('Open on Meetup');
      }
    });

    it('the message is there again once it is counted', async () => {
      const { raw, text } = await waiting({
        live: { marks: here, decisions: [decision()] },
      });
      expect(raw).toContain(MESSAGE);
      expect(text).toContain('Suspend member');
      expect(text).not.toContain('Was Sample Casey at');
    });

    it('a suspended card asks nothing: today’s note, and its own message', async () => {
      const { raw, text } = await waiting({
        row: { ...row, status: 'suspended', suspensionRecordId: 5 },
        records: [
          suspensionRecord({
            id: 5,
            memberId: '1001',
            suspendedAt: new Date('2026-09-20T00:00:00Z'),
          }),
        ],
      });
      expect(text).toContain('1 no-show counts though');
      expect(text).toContain('Suspension message');
      expect(raw).not.toContain('name="counts"');
    });

    it('two it depends on: one question each, and the rest said once', async () => {
      const report = {
        ...suspension([ONE, { ...HIKE, source: 'meetup' }, THREE]),
        differences: [difference(), difference({ event: HIKE })],
      };
      const live = {
        marks: [
          mark('9005', '1001', 'here'),
          mark('9019', '1001', 'here'),
          mark('9026', '1001', 'no-show'),
        ],
      };
      const lead = await waiting({ payload: report, live });
      expect(lead.text).toContain(
        "2 no-shows need an answer. They count for now, and Sample Casey can't be suspended until you answer. " +
          'Was Sample Casey at Sample Board Games, Sep 13? Our site says here, Meetup says no-show.',
      );
      expect(lead.text).toContain(
        'Was Sample Casey at Sample Hike, Sep 19? Our site says here, Meetup says no-show.',
      );
      expect(lead.text.split("can't be suspended")).toHaveLength(2);
      expect(buttons(lead.raw)).toEqual([
        'Count as a no-show, Sample Casey, Sample Board Games',
        'They were there, Sample Casey, Sample Board Games',
        'Count as a no-show, Sample Casey, Sample Hike',
        'They were there, Sample Casey, Sample Hike',
      ]);
      const mod = await waiting({ payload: report, live, leader: false });
      expect(mod.text).toContain(
        "Sample Casey can't be suspended until the Leadership Team answers.",
      );
      expect(buttons(mod.raw)).toEqual([]);
    });

    it('one it does not depend on keeps its note', async () => {
      // Two older ones count, one of them open; only the month's own decides.
      const older = [
        { ...event('8001', 'Sample Old One', '01'), source: 'both' as const },
        { ...event('8002', 'Sample Old Two', '02'), source: 'both' as const },
        {
          ...event('8003', 'Sample Old Three', '03'),
          source: 'meetup' as const,
        },
      ];
      const { raw, text } = await waiting({
        payload: {
          ...suspension([ONE, ...older]),
          differences: [difference(), difference({ event: older[2] })],
          siteRead: { ...siteRead, eventIds: ['9005'] },
        },
        live: {
          marks: [
            mark('9005', '1001', 'here'),
            mark('8001', '1001', 'no-show'),
            mark('8002', '1001', 'no-show'),
            mark('8003', '1001', 'here'),
          ],
        },
      });
      expect(text).toContain(`${ASK} you answer.`);
      expect(text).toContain(
        '1 no-show counts though our site and Meetup differ: Sample Old Three, Sep 3.',
      );
      expect(buttons(raw)).toHaveLength(2);
    });

    it('the switch Off: the card of before', async () => {
      const off = await waiting({ live: undefined });
      expect(off.text).toContain('Suspend member');
      expect(off.text).not.toContain('Was Sample Casey at');
      expect(off.text).not.toContain(UNREAD);
      expect(off.raw).toContain(MESSAGE);
      const before = await waiting({ wired: false });
      const strip = (raw: string) =>
        raw.replace(/name="_csrf" value="[^"]*"/g, '');
      expect(strip(off.raw)).toBe(strip(before.raw));
    });

    const UNREAD =
      "We can't check right now whether this suspension waits for an answer. Reload in a minute.";

    it.each<[string, Partial<WorkspaceRow>, boolean]>([
      ['new, leadership', {}, true],
      ['new, a moderator', {}, false],
      ['on hold', { status: 'on_hold' }, true],
      ['skipped', { status: 'skipped' }, true],
      ['voided', { status: 'voided' }, true],
    ])(
      'marks that cannot be read: no message and no way to record: %s',
      async (_who, over, leader) => {
        const { raw, text } = await waiting({
          live: new Error('down'),
          leader,
          row: { ...row, ...over },
        });
        expect(text).toContain(UNREAD);
        expect(text).not.toContain('Suspend member');
        expect(text).not.toContain('Open on Meetup');
        expect(raw).not.toContain('data-copy-box');
        expect(raw).not.toContain(MESSAGE);
        expect(raw).not.toContain('value="record_suspension"');
      },
    );

    it('marks that cannot be read: a suspended card, a warning, and a report from Meetup alone stay as they are', async () => {
      const live = new Error('down');
      const suspended = await waiting({
        live,
        row: { ...row, status: 'suspended', suspensionRecordId: 5 },
        records: [
          suspensionRecord({
            id: 5,
            memberId: '1001',
            suspendedAt: new Date('2026-09-20T00:00:00Z'),
          }),
        ],
      });
      expect(suspended.text).toContain('Suspension message');
      expect(suspended.text).not.toContain(UNREAD);
      const warning = await waiting({
        live,
        payload: payload(),
        row: { classification: 'warning' },
      });
      expect(warning.raw).toContain(MESSAGE);
      expect(warning.text).not.toContain(UNREAD);
      const meetupOnly = await waiting({
        live,
        payload: { ...two, siteRead: undefined },
      });
      expect(meetupOnly.text).toContain('Suspend member');
      expect(meetupOnly.text).not.toContain(UNREAD);
    });

    it.each([true, false])(
      'a banned person: the older note, no question, still no message (leader: %s)',
      async (leader) => {
        const { raw, text } = await waiting({ leader, banned: ['1001'] });
        expect(text).toContain('Banned');
        expect(text).toContain('1 no-show counts though');
        expect(text).not.toContain("can't be suspended until");
        expect(text).not.toContain('Was Sample Casey at');
        expect(raw).not.toContain('name="counts"');
        expect(raw).not.toContain(MESSAGE);
        expect(text).not.toContain('Suspend member');
      },
    );

    /** What pressing one of the card's two buttons sends. */
    const pressed = (
      raw: string,
      counts: 'yes' | 'no',
    ): Record<string, string> => {
      const form = (raw.match(/<form[\s\S]*?<\/form>/g) ?? []).find((f) =>
        new RegExp(`name="counts"\\s+value="${counts}"`).test(f),
      );
      const sent: Record<string, string> = {};
      for (const [, name, value] of (form ?? '').matchAll(
        /name="([^"]+)"\s+value="([^"]*)"/g,
      )) {
        if (name !== '_csrf') {
          sent[name] = value;
        }
      }
      return sent;
    };

    it.each([
      ['yes', 'counted', true],
      ['no', 'were-there', false],
    ] as const)(
      'answered %s: saved as any answer, and back to the same card',
      async (counts, code, yes) => {
        const { post, decide, raw } = await waiting();
        const res = await post(MARKS, pressed(raw, counts));
        expect(res.headers.location).toBe(`${MONTH}?mark=${code}&row=1#acted`);
        expect(decide).toHaveBeenCalledExactlyOnceWith({
          period: SEPT,
          eventId: '9005',
          memberId: '1001',
          counts: yes,
          meetupSaid: 'no-show',
          siteSaid: 'here',
          version: 0,
          by: '123456789012345678',
          leadershipConfirmed: true,
        });
      },
    );

    it('the card says what the answer did', async () => {
      const counted = await setupCard({
        payload: two,
        live: { marks: here, decisions: [decision()] },
      });
      const yes = cardOf(
        (await counted.get(`${MONTH}?mark=counted&row=1`)).raw,
      );
      expect(words(yes)).toContain(
        'Saved. It counts as a no-show. To change that, see marks that differ.',
      );
      expect(yes).toContain('href="#marks"');
      expect(words(yes)).toContain('Suspend member');
      const gone = await setupCard({
        payload: { ...two, siteRead: { ...siteRead, eventIds: ['9005'] } },
        live: { marks: here, decisions: [decision({ counts: false })] },
      });
      const no = words(
        cardOf((await gone.get(`${MONTH}?mark=were-there&row=1`)).raw),
      );
      expect(no).toContain(
        'Saved. They were there, so it does not count. To change that, see marks that differ.',
      );
      expect(no).toContain(
        "No no-show from this month counts any more. The card leaves this month's report when it is built again",
      );
      expect(no).not.toContain('Suspend member');
    });

    it('a moderator who sends it, a stale page: nothing saved, back to the card', async () => {
      const { raw } = await waiting();
      const mod = await setupCard({
        payload: two,
        live: { marks: here },
        leader: false,
      });
      const refused = await mod.post(MARKS, pressed(raw, 'yes'));
      expect(refused.headers.location).toBe(
        `${MONTH}?mark=not-leadership&row=1#acted`,
      );
      expect(mod.decide).not.toHaveBeenCalled();
      const late = await setupCard({
        payload: two,
        live: { marks: here },
        decide: async () => 'stale',
      });
      const res = await late.post(MARKS, pressed(raw, 'no'));
      expect(res.status).toBe(409);
      expect(res.text).toContain('Nothing was saved.');
      expect(res.text).toContain(`href="${MONTH}?row=1#acted"`);
    });

    it('the word about it survives a card that moved or cannot be found', async () => {
      const { get, workspace } = await waiting();
      workspace.rowPosition.mockResolvedValue(999);
      const moved = await get(`${MONTH}?mark=were-there&row=1`);
      expect(moved.status).toBe(303);
      const lost = await get(`${MONTH}?mark=were-there&page=20&row=1`);
      expect(lost.text).toContain('Saved. They were there');
      expect(lost.raw).toMatch(
        /\?mark=were-there&(amp;)?page=20&(amp;)?row=1#acted/,
      );
    });

    it('the same from the pop-up on the card', async () => {
      const { post, actions } = await setupCard({
        payload: two,
        live: { marks: here },
      });
      const res = await post(`${MONTH}/rows/1`, {
        ...record,
        from: 'popup',
        date: '2026-10-05',
      });
      expect(res.headers.location).toContain('result=needs-answer');
      expect(actions.perform).not.toHaveBeenCalled();
    });

    it('also when the marks came to differ after the report', async () => {
      const { post, actions } = await setupCard({
        payload: suspension([ONE, TWO]),
        live: { marks: here },
      });
      const res = await post(`${MONTH}/rows/1`, record);
      expect(res.headers.location).toContain('result=needs-answer');
      expect(actions.perform).not.toHaveBeenCalled();
    });

    it('two of three wait: refused', async () => {
      const { post, actions } = await setupCard({
        payload: {
          ...suspension([ONE, { ...HIKE, source: 'meetup' }, THREE]),
          differences: [difference(), difference({ event: HIKE })],
        },
        live: {
          marks: [
            mark('9005', '1001', 'here'),
            mark('9019', '1001', 'here'),
            mark('9026', '1001', 'no-show'),
          ],
        },
      });
      const res = await post(`${MONTH}/rows/1`, record);
      expect(res.headers.location).toContain('result=needs-answer');
      expect(actions.perform).not.toHaveBeenCalled();
    });

    it("the month's only no-show waits, two older ones do not: refused", async () => {
      // Without it this month has no case, whatever the older ones are.
      const { post, actions } = await setupCard({
        payload: {
          ...suspension(),
          differences: [difference()],
          siteRead: { ...siteRead, eventIds: ['9005'] },
        },
        live: { marks: here },
      });
      const res = await post(`${MONTH}/rows/1`, record);
      expect(res.headers.location).toContain('result=needs-answer');
      expect(actions.perform).not.toHaveBeenCalled();
    });

    it.each<[string, NoShowPayload, Partial<LiveSide>]>([
      [
        'two others count beyond doubt',
        { ...suspension(), differences: [difference()] },
        { marks: here },
      ],
      ['leadership counted it', two, { marks: here, decisions: [decision()] }],
      [
        'leadership counted it and a mark changed since',
        two,
        {
          marks: [mark('9005', '1001', 'came-anyway'), ...marks],
          decisions: [decision()],
        },
      ],
      [
        'it was forgiven, and two others count',
        { ...suspension(), differences: [difference()] },
        { marks: here, forgiveness: [at('9005')] },
      ],
      [
        'they were there, and two others count',
        { ...suspension(), differences: [difference()] },
        { marks: here, decisions: [decision({ counts: false })] },
      ],
      [
        "someone else's waits",
        {
          ...suspension([ONE, TWO]),
          differences: [difference({ member: DREW })],
        },
        { marks: [mark('9005', '1002', 'here'), ...marks] },
      ],
    ])('%s: the suspension is recorded', async (_why, report, live) => {
      const { get, post, actions } = await setupCard({ payload: report, live });
      expect((await get(SUSPEND)).raw).toContain('value="record_suspension"');
      await post(`${MONTH}/rows/1`, record);
      expect(actions.perform).toHaveBeenCalledOnce();
    });

    it('they were there, and one is left: too few, as before', async () => {
      const { post, actions } = await setupCard({
        payload: two,
        live: { marks: here, decisions: [decision({ counts: false })] },
      });
      const res = await post(`${MONTH}/rows/1`, record);
      expect(res.headers.location).toContain('result=marks-changed');
      expect(actions.perform).not.toHaveBeenCalled();
    });

    it('a warning, a hold and a skip do not wait', async () => {
      const { post, actions } = await setup({ live: {} });
      for (const action of ['copy_warning', 'mark_sent', 'hold', 'skip']) {
        // eslint-disable-next-line no-await-in-loop
        await post(`${MONTH}/rows/1`, { action, version: '1', note: 'x' });
      }
      expect(actions.perform).toHaveBeenCalledTimes(4);
    });

    it('the switch or check-in Off: recorded as before', async () => {
      const { post, actions, live } = await setupCard({
        payload: two,
        on: false,
        live: undefined,
      });
      await post(`${MONTH}/rows/1`, record);
      expect(actions.perform).toHaveBeenCalledOnce();
      expect(live).not.toHaveBeenCalled();
    });
  });

  it('none left: no message, and it says so', async () => {
    const { get } = await setup({
      live: { forgiveness: [at('9019')] },
      payload: payload({ differences: [] }),
    });
    const text = words(cardOf((await get(MONTH)).raw));
    expect(text).toContain('Counted no-shows: 0');
    expect(text).toContain('No no-show from this month counts any more.');
    expect(text).not.toContain('Send warning');
    expect(text).not.toContain('Forgive a no-show');
  });

  const form = {
    event: '9005',
    member: '1001',
    forgive: 'yes',
    siteSaid: 'unmarked',
    version: '0',
    row: '1',
  };

  it('saves as the session’s user and comes back to the card with a word about it', async () => {
    const { get, post, forgive } = await setupCard();
    const res = await post(FORGIVE, { ...form, by: '999999999999999999' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${MONTH}?mark=forgiven&row=1#acted`);
    expect(forgive).toHaveBeenCalledExactlyOnceWith({
      period: SEPT,
      eventId: '9005',
      memberId: '1001',
      forgiven: true,
      siteSaid: 'unmarked',
      version: 0,
      by: '123456789012345678',
      leadershipConfirmed: true,
    });
    const page = await get(`${MONTH}?mark=forgiven&row=1`);
    const said = 'Forgiven. It stays on record and does not count.';
    expect(words(cardOf(page.raw))).toContain(said);
    // Said once.
    expect(page.text.split(said)).toHaveLength(2);
  });

  it('taking back comes back to the list', async () => {
    const { post, forgive } = await setupCard();
    const { row: _row, ...list } = form;
    const res = await post(FORGIVE, {
      ...list,
      forgive: 'no',
      page: '2',
      forgiven: '3',
    });
    expect(res.headers.location).toBe(
      `${MONTH}?mark=taken-back&page=2&forgiven=3#forgiven`,
    );
    expect(forgive).toHaveBeenCalledWith(
      expect.objectContaining({ forgiven: false }),
    );
  });

  it('a moderator, or Discord down: refused, nothing saved, no name in the log', async () => {
    const no = await setupCard({ leader: false });
    const res = await no.post(FORGIVE, form);
    expect(res.headers.location).toBe(
      `${MONTH}?mark=not-leadership&row=1#acted`,
    );
    expect(no.forgive).not.toHaveBeenCalled();
    expect(JSON.stringify(no.actions.moderationLog.mock.calls)).not.toMatch(
      /Casey|1001|9005/,
    );
    const down = await setupCard({ leader: new Error('down') });
    const refused = await down.post(FORGIVE, form);
    expect(refused.headers.location).toContain('leadership-unavailable');
    expect(down.forgive).not.toHaveBeenCalled();
  });

  it('out of date: 409 with a way back to the card', async () => {
    const { post } = await setupCard({ forgive: async () => 'stale' });
    const res = await post(FORGIVE, form);
    expect(res.status).toBe(409);
    expect(words(res.text)).toContain('Nothing was saved.');
    expect(res.text).toContain(`href="${MONTH}?row=1#acted"`);
  });

  it('without the token of this session nothing is saved', async () => {
    const { post, forgive, decide } = await setupCard();
    for (const path of [FORGIVE, MARKS]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await post(path, { ...form, counts: 'yes', _csrf: 'x' });
      expect(res.status).toBe(403);
    }
    expect(forgive).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
  });

  it.each([{ forgive: 'maybe' }, { event: '' }, { version: 'x' }])(
    'a broken form saves nothing: %j',
    async (over) => {
      const { post, forgive } = await setupCard();
      const res = await post(FORGIVE, { ...form, ...over });
      expect(res.headers.location).toContain('mark=invalid');
      expect(forgive).not.toHaveBeenCalled();
    },
  );

  it.each([{ on: false }, { wired: false }])(
    'no such page with the switch off: %j',
    async (options) => {
      const { post, forgive } = await setupCard(options);
      expect((await post(FORGIVE, form)).status).toBe(404);
      expect(forgive).not.toHaveBeenCalled();
    },
  );
});
