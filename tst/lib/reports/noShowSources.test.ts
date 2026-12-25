import { describe, expect, it } from 'vitest';

import { buildMonthReports } from '../../../src/lib/reports/monthReports.js';
import { waitingDifferencesText } from '../../../src/lib/reports/noShowSources.js';
import type { NoShowPayload } from '../../../src/lib/reports/types.js';
import {
  FakeSuspension,
  fakeSuspensionRepository,
} from '../../fixtures/meetup/fakeSuspensions.js';
import {
  NoShowWorld,
  PINNED_SUSPENSIONS,
  SEPTEMBER_2026,
  SEPTEMBER_ASOF,
  SEPTEMBER_CUTOFF,
  pinnedWorld,
  sampleEvent,
} from '../../fixtures/meetup/noShowWorld.js';
import type { NoShowSiteFacts } from '../../../src/lib/noShows/facts.js';
import { FakeSide, fakeSiteFacts } from '../../fixtures/meetup/siteFacts.js';

// The September report with our own marks merged in. Invented people only.

const A = '9005';
const B = '9019';
const OLD = '8410';

/** Two September events and one in April; everybody said yes. */
const world = () =>
  new NoShowWorld()
    .event(sampleEvent(OLD, '2026-04-10T19:00:00-07:00'), {
      '1001': 'YES',
      '1002': 'YES',
    })
    .event(sampleEvent(A, '2026-09-05T19:00:00-07:00'), {
      '1001': 'YES',
      '1002': 'YES',
      '1003': 'YES',
    })
    .event(sampleEvent(B, '2026-09-19T19:00:00-07:00'), {
      '1001': 'YES',
      '1002': 'YES',
    });

async function build(
  meetup: NoShowWorld,
  side: FakeSide,
  suspensions: FakeSuspension[] = [],
  asOf = SEPTEMBER_ASOF,
): Promise<NoShowPayload> {
  const { noShow } = await buildMonthReports(meetup.client(), SEPTEMBER_2026, {
    asOf,
    suspensionCutoff: SEPTEMBER_CUTOFF,
    groupId: 'g',
    suspensions: fakeSuspensionRepository(suspensions),
    siteFacts: fakeSiteFacts(side),
  });
  return noShow;
}

it('the Hall of Fame built with it counts RSVPs without our no-shows', async () => {
  const attendance = async (siteFacts?: NoShowSiteFacts) => {
    const { hallOfFame } = await buildMonthReports(
      world().client(),
      SEPTEMBER_2026,
      {
        asOf: SEPTEMBER_ASOF,
        suspensionCutoff: SEPTEMBER_CUTOFF,
        groupId: 'g',
        suspensions: fakeSuspensionRepository([]),
        siteFacts,
      },
    );
    return Object.fromEntries(
      hallOfFame.hosts.flatMap((h) =>
        h.events.map((e) => [e.id, e.attendance]),
      ),
    );
  };
  expect(await attendance()).toEqual({ [A]: 3, [B]: 2 });
  expect(
    await attendance(fakeSiteFacts({ marks: [[A, '1001', 'no-show']] })),
  ).toEqual({ [A]: 2, [B]: 2 });
});

/** `member: event/source event/source`, one line per case. */
const cards = (report: NoShowPayload) =>
  report.cases.map(
    (c) =>
      `${c.member.id} ${c.classification}: ${c.counted
        .map((e) => `${e.id}/${e.source}`)
        .join(' ')}`,
  );
const differences = (report: NoShowPayload) =>
  report.differences?.map(
    (d) =>
      `${d.member.id}@${d.event.id} ${d.siteSays}/${d.meetupSays} ${d.decision ?? 'waits'}`,
  );

describe('the month from both places', () => {
  it('with nothing marked on our side it is the same report, plus where each was marked', async () => {
    const both = await build(pinnedWorld(), {}, PINNED_SUSPENSIONS);
    const { noShow: alone } = await buildMonthReports(
      pinnedWorld().client(),
      SEPTEMBER_2026,
      {
        asOf: SEPTEMBER_ASOF,
        suspensionCutoff: SEPTEMBER_CUTOFF,
        groupId: 'g',
        suspensions: fakeSuspensionRepository(PINNED_SUSPENSIONS),
      },
    );
    const { differences: d, forgiven, siteRead, attendance, ...rest } = both;
    const { attendance: attendanceAlone, ...aloneRest } = alone;
    expect(
      JSON.parse(
        JSON.stringify(rest, (key, value: unknown) => {
          return key === 'source' ? undefined : value;
        }),
      ),
    ).toEqual(aloneRest);
    expect(d).toEqual([]);
    expect(forgiven).toEqual([
      expect.objectContaining({
        by: 'meetup',
        member: expect.objectContaining({ id: '1009' }) as unknown,
      }),
    ]);
    expect(siteRead).toEqual({
      eventIds: [A, B, '9022', '9026'],
      marks: '0 marks',
      allDecisions: 0,
      allForgiveness: 0,
    });
    // The excused person is a recorded one for the attendance warning.
    expect(attendanceAlone.noShows).toBe(6);
    expect(attendance.noShows).toBe(7);
  });

  it('counts a mark from either place, once', async () => {
    const meetup = world().set(A, '1001', 'NO_SHOW').set(A, '1002', 'NO_SHOW');
    const report = await build(meetup, {
      marks: [
        [A, '1001', 'no-show'],
        [B, '1001', 'no-show'],
      ],
    });
    expect(cards(report)).toEqual([
      `1001 suspension: ${A}/both ${B}/site`,
      `1002 warning: ${A}/meetup`,
    ]);
    expect(report.summary).toMatchObject({ noShows: 3, members: 2 });
  });

  it('a no-show on either side counts at once, and leadership is asked', async () => {
    const meetup = () =>
      world().set(A, '1001', 'NO_SHOW').set(B, '1002', 'ATTENDED');
    const marks: FakeSide['marks'] = [
      [A, '1001', 'here'],
      [B, '1002', 'no-show'],
    ];
    const waiting = await build(meetup(), { marks });
    expect(cards(waiting)).toEqual([
      `1001 warning: ${A}/meetup`,
      `1002 warning: ${B}/site`,
    ]);
    expect(waiting.summary).toMatchObject({ noShows: 2, members: 2 });
    expect(differences(waiting)).toEqual([
      `1001@${A} here/no-show waits`,
      `1002@${B} no-show/attended waits`,
    ]);

    const decided = await build(meetup(), {
      // Counting it corrected our record.
      marks: [[A, '1001', 'no-show'], marks[1]],
      decisions: [
        {
          eventId: A,
          memberId: '1001',
          counts: true,
          meetupSaid: 'no-show',
          siteSaid: 'here',
        },
        {
          eventId: B,
          memberId: '1002',
          counts: false,
          meetupSaid: 'attended',
          siteSaid: 'no-show',
        },
      ],
    });
    expect(cards(decided)).toEqual([`1001 warning: ${A}/both`]);
    expect(differences(decided)).toEqual([
      `1001@${A} here/no-show count`,
      `1002@${B} no-show/attended were-there`,
    ]);
  });

  it('a no-show cleared in the month is not let back in through the 12-month history', async () => {
    const meetup = world().set(A, '1001', 'NO_SHOW').set(B, '1001', 'NO_SHOW');
    const report = await build(meetup, {
      marks: [[A, '1001', 'here']],
      decisions: [
        {
          eventId: A,
          memberId: '1001',
          counts: false,
          meetupSaid: 'no-show',
          siteSaid: 'here',
        },
      ],
    });
    expect(cards(report)).toEqual([`1001 warning: ${B}/meetup`]);
  });

  it('forgiven by the host or excused on Meetup does not count, and is listed', async () => {
    const meetup = world()
      .set(A, '1001', 'NO_SHOW')
      .set(A, '1002', 'EXCUSED_ABSENCE');
    const report = await build(meetup, {
      marks: [
        [A, '1001', 'forgiven'],
        [A, '1002', 'no-show'],
        [A, '1003', 'forgiven'],
      ],
    });
    expect(cards(report)).toEqual([]);
    expect(report.forgiven?.map((f) => `${f.member.id} ${f.by}`)).toEqual([
      '1001 host',
      '1002 meetup',
      // Nobody marked them on Meetup: listed all the same.
      '1003 host',
    ]);
    // All three were recorded, so no "were they marked?" warning.
    expect(report.attendance).toMatchObject({
      eventsWithNoShow: 1,
      noShows: 3,
    });
  });

  it('the attendance warning counts what leadership is asked about', async () => {
    const report = await build(world().set(A, '1001', 'NO_SHOW'), {
      marks: [
        [A, '1001', 'here'],
        [B, '1002', 'no-show'],
      ],
    });
    expect(report.attendance).toEqual({
      pastEventsWithRsvps: 2,
      eventsWithNoShow: 2,
      noShows: 2,
    });
  });
});

describe('a no-show that was forgiven', () => {
  const forgive = (
    eventId: string,
    role: 'host' | 'leadership' = 'leadership',
    memberId = '1001',
  ) => ({ eventId, memberId, forgiven: true, role });
  const listed = (report: NoShowPayload) =>
    report.forgiven?.map(
      (f) =>
        `${f.member.id}@${f.event.id} ${f.by} ${f.siteSays}/${f.meetupSays}`,
    );

  it('does not count in the month, is listed, and is still a recorded one', async () => {
    const report = await build(world().set(A, '1002', 'NO_SHOW'), {
      marks: [[A, '1001', 'no-show']],
      forgiveness: [forgive(A), forgive(A, 'host', '1002')],
    });
    expect(cards(report)).toEqual([]);
    expect(report.summary).toMatchObject({ noShows: 0, members: 0 });
    expect(listed(report)?.sort()).toEqual([
      `1001@${A} leadership no-show/unmarked`,
      `1002@${A} host unmarked/no-show`,
    ]);
    expect(report.differences).toEqual([]);
    expect(report.attendance.noShows).toBe(2);
  });

  it('two no-shows with one forgiven are a warning, not a suspension', async () => {
    const meetup = () =>
      world().set(A, '1001', 'NO_SHOW').set(B, '1001', 'NO_SHOW');
    expect(cards(await build(meetup(), {}))).toEqual([
      `1001 suspension: ${A}/meetup ${B}/meetup`,
    ]);
    expect(cards(await build(meetup(), { forgiveness: [forgive(A)] }))).toEqual(
      [`1001 warning: ${B}/meetup`],
    );
  });

  it('does not count in the 12 months either, and is listed with the case', async () => {
    const report = await build(world().set(OLD, '1001', 'NO_SHOW'), {
      // Also a no-show on Meetup from before the switch was first on.
      since: new Date('2026-06-01T00:00:00Z'),
      marks: [[A, '1001', 'no-show']],
      forgiveness: [forgive(OLD)],
    });
    expect(cards(report)).toEqual([`1001 warning: ${A}/site`]);
    expect(listed(report)).toEqual([`1001@${OLD} leadership unmarked/no-show`]);
  });

  it("someone on none of the month's lists has a name there too", async () => {
    const report = await build(world().set(A, '1003', null), {
      marks: [[A, '1003', 'no-show']],
      forgiveness: [forgive(A, 'host', '1003')],
      names: { '1003': 'Sample Gone' },
    });
    expect(cards(report)).toEqual([]);
    expect(listed(report)).toEqual([`1003@${A} host no-show/unmarked`]);
    expect(report.forgiven?.[0].member.name).toMatch(/^Sample /);
  });

  it('an older one is listed only while its event could still count', async () => {
    const OLDER = '8206';
    const meetup = world().event(
      sampleEvent(OLDER, '2025-09-29T19:00:00-07:00'),
      { '1001': 'YES' },
    );
    const report = await build(meetup, {
      since: new Date('2025-01-01T00:00:00Z'),
      marks: [
        [A, '1001', 'no-show'],
        [OLD, '1001', 'no-show', '2026-04-11T03:00:00Z'],
        [OLDER, '1001', 'no-show', '2025-09-30T03:00:00Z'],
      ],
      forgiveness: [forgive(OLD), forgive(OLDER)],
    });
    expect(listed(report)).toEqual([`1001@${OLD} leadership no-show/unmarked`]);
  });

  it('counted by leadership and changed by the host since: it counts, and is asked again', async () => {
    const report = await build(world().set(A, '1001', 'NO_SHOW'), {
      marks: [[A, '1001', 'here']],
      decisions: [
        {
          eventId: A,
          memberId: '1001',
          counts: true,
          meetupSaid: 'no-show',
          siteSaid: 'here',
        },
      ],
      forgiveness: [forgive(A, 'host')],
    });
    expect(cards(report)).toEqual([`1001 warning: ${A}/meetup`]);
    expect(report.differences).toEqual([
      expect.objectContaining({ decision: 'count', again: true }),
    ]);
    expect(report.forgiven).toEqual([]);
  });
});

describe('older contradictions', () => {
  const OLDER = '8206';
  const held = (counts?: boolean): FakeSide => ({
    marks: [
      [A, '1001', 'no-show'],
      [OLD, '1001', counts ? 'no-show' : 'here', '2026-04-11T03:00:00Z'],
    ],
    decisions:
      counts === undefined
        ? []
        : [
            {
              eventId: OLD,
              memberId: '1001',
              counts,
              meetupSaid: 'no-show',
              siteSaid: 'here',
            },
          ],
  });

  it.each<[boolean | undefined, string, string[]]>([
    [undefined, 'waits', [`1001 suspension: ${OLD}/meetup ${A}/site`]],
    [false, 'were-there', [`1001 warning: ${A}/site`]],
    [true, 'count', [`1001 suspension: ${OLD}/both ${A}/site`]],
  ])(
    "someone on none of the month's lists has a name there too (decided: %s)",
    async (counts, says, expected) => {
      const meetup = world()
        .set(OLD, '1001', 'NO_SHOW')
        .set(A, '1001', null)
        .set(B, '1001', null);
      const report = await build(meetup, held(counts));
      expect(cards(report)).toEqual(expected);
      expect(differences(report)).toEqual([`1001@${OLD} here/no-show ${says}`]);
      expect(report.differences?.[0].member.name).toBe('Sample 1001');
    },
  );

  it('are listed only while their event could still count for that person', async () => {
    const meetup = () =>
      world()
        .event(sampleEvent(OLDER, '2025-09-29T19:00:00-07:00'), {
          '1001': 'NO_SHOW',
        })
        .set(OLD, '1001', 'NO_SHOW');
    const side: FakeSide = {
      ...held(),
      since: new Date('2025-01-01T00:00:00Z'),
    };
    side.marks?.push([OLDER, '1001', 'here', '2025-09-30T03:00:00Z']);
    // More than 12 months ago: gone. The other one stays.
    expect(differences(await build(meetup(), side))).toEqual([
      `1001@${OLD} here/no-show waits`,
    ]);
    // Used up by a suspension: gone too.
    const suspended = await build(meetup(), side, [
      { memberId: '1001', suspendedDay: '2026-05-01', durationDays: 30 },
    ]);
    expect(cards(suspended)).toEqual([`1001 warning: ${A}/site`]);
    expect(differences(suspended)).toEqual([]);
  });
});

describe('which events our marks may count for', () => {
  const marks: FakeSide['marks'] = [[A, '1001', 'no-show']];

  it('only those that start after the switch was first on', async () => {
    const side = { marks, since: new Date('2026-09-06T02:00:00Z') };
    // The event starts at that very moment.
    expect(cards(await build(world(), side))).toEqual([]);
    expect(
      cards(
        await build(world(), {
          marks,
          since: new Date('2026-09-06T01:59:59Z'),
        }),
      ),
    ).toEqual([`1001 warning: ${A}/site`]);
    // Nor does an old "here" hold back Meetup's no-show.
    expect(
      cards(
        await build(world().set(A, '1001', 'NO_SHOW'), {
          ...side,
          marks: [[A, '1001', 'here']],
        }),
      ),
    ).toEqual([`1001 warning: ${A}/meetup`]);
  });

  it.each([
    ['cancelled on Meetup', { status: 'CANCELLED' as const }],
    ['cancelled by its title', { title: 'Cancelled: sample walk' }],
    ['still running', { status: 'ACTIVE' as const }],
  ])('not one that is %s; Meetup keeps its own', async (_why, over) => {
    const meetup = world().event(
      sampleEvent(A, '2026-09-05T19:00:00-07:00', over),
      { '1001': 'YES', '1002': 'YES' },
    );
    expect(cards(await build(meetup, { marks }))).toEqual([]);
  });

  it('a Meetup no-show on a cancelled event still counts', async () => {
    const meetup = world().event(
      sampleEvent(A, '2026-09-05T19:00:00-07:00', {
        title: 'Cancelled: sample walk',
      }),
      { '1001': 'YES', '1002': 'NO_SHOW' },
    );
    expect(cards(await build(meetup, { marks }))).toEqual([
      `1002 warning: ${A}/meetup`,
    ]);
  });

  it('not one that starts after the report is cut', async () => {
    const report = await build(
      world(),
      { marks: [[B, '1001', 'no-show']] },
      [],
      new Date('2026-09-10T00:00:00Z'),
    );
    expect(cards(report)).toEqual([]);
  });
});

describe('names for people only our side has', () => {
  it('from the group, then as last seen, then "A member"', async () => {
    const meetup = world();
    meetup.left.add('2002').add('2003');
    const report = await build(meetup, {
      marks: [
        [A, '2001', 'no-show'],
        [A, '2002', 'no-show'],
        [A, '2003', 'no-show'],
      ],
      names: { '2002': 'Sample Gone' },
    });
    expect(report.cases.map((c) => c.member.name)).toEqual(['Sample 2001']);
    expect(report.departed.map((m) => m.name).sort()).toEqual([
      'A member',
      'Sample Gone',
    ]);
    expect(meetup.callsTo('getGroupMembersByIds')).toHaveLength(1);
  });

  it('asks nothing when Meetup listed everyone', async () => {
    const meetup = world();
    await build(meetup, { marks: [[A, '1001', 'no-show']] });
    expect(meetup.callsTo('getGroupMembersByIds')).toEqual([]);
  });
});

describe('the 12 months from both places', () => {
  const SEPT: [string, string, 'no-show'][] = [
    [A, '1001', 'no-show'],
    [A, '1002', 'no-show'],
  ];
  const IN_APRIL = '2026-04-11T03:00:00Z';

  it('an older no-show only our site has makes the second one, read once for everybody', async () => {
    const meetup = world();
    const report = await build(meetup, {
      marks: [
        ...SEPT,
        [OLD, '1001', 'no-show', IN_APRIL],
        [OLD, '1002', 'no-show', IN_APRIL],
      ],
    });
    expect(cards(report)).toEqual([
      `1001 suspension: ${OLD}/site ${A}/site`,
      `1002 suspension: ${OLD}/site ${A}/site`,
    ]);
    expect(meetup.callsTo('getEventForFees')).toEqual([
      `getEventForFees:${OLD}`,
    ]);
    expect(
      meetup.callsTo('getEventRsvps').filter((c) => c.endsWith(OLD)),
    ).toHaveLength(1);
  });

  it('counts one marked in both places once, and reads nothing more', async () => {
    const meetup = world().set(OLD, '1001', 'NO_SHOW');
    const report = await build(meetup, {
      marks: [
        [A, '1001', 'no-show'],
        [OLD, '1001', 'no-show', IN_APRIL],
      ],
    });
    expect(cards(report)).toEqual([`1001 suspension: ${OLD}/both ${A}/site`]);
    expect(meetup.callsTo('getEventForFees')).toEqual([]);
  });

  it.each([
    ['here', 'NO_SHOW', 'here/no-show', 'meetup'],
    ['no-show', 'ATTENDED', 'no-show/attended', 'site'],
  ] as const)(
    'an older contradiction (%s, Meetup %s) counts, and is listed with the case',
    async (answer, status, said, source) => {
      const report = await build(world().set(OLD, '1001', status), {
        marks: [
          [A, '1001', 'no-show'],
          [OLD, '1001', answer, IN_APRIL],
        ],
      });
      expect(cards(report)).toEqual([
        `1001 suspension: ${OLD}/${source} ${A}/site`,
      ]);
      expect(differences(report)).toEqual([`1001@${OLD} ${said} waits`]);
    },
  );

  it.each([
    ['excused on Meetup', 'EXCUSED_ABSENCE', 'no-show'],
    ['forgiven by the host', 'NO_SHOW', 'forgiven'],
  ] as const)('an older one %s does not count', async (_w, status, answer) => {
    const report = await build(world().set(OLD, '1001', status), {
      marks: [
        [A, '1001', 'no-show'],
        [OLD, '1001', answer, IN_APRIL],
      ],
    });
    expect(cards(report)).toEqual([`1001 warning: ${A}/site`]);
  });

  it.each([
    [
      'cancelled',
      sampleEvent(OLD, '2026-04-10T19:00:00-07:00', { status: 'CANCELLED' }),
      {},
    ],
    [
      'before the switch',
      sampleEvent(OLD, '2026-04-10T19:00:00-07:00'),
      { since: new Date('2026-05-01T00:00:00Z') },
    ],
    ['now after the report', sampleEvent(OLD, '2026-10-10T19:00:00-07:00'), {}],
  ])(
    'an older event that is %s: our mark does not count',
    async (_w, event, over) => {
      const meetup = world().event(event, { '1001': 'YES' });
      const report = await build(meetup, {
        marks: [
          [A, '1001', 'no-show'],
          [OLD, '1001', 'no-show', IN_APRIL],
        ],
        ...over,
      });
      expect(cards(report)).toEqual([`1001 warning: ${A}/site`]);
      // Its list was not worth asking for.
      expect(
        meetup.callsTo('getEventRsvps').filter((c) => c.endsWith(OLD)),
      ).toEqual([]);
    },
  );

  it('an event Meetup no longer has is left out', async () => {
    const report = await build(world().remove(OLD), {
      marks: [
        [A, '1001', 'no-show'],
        [OLD, '1001', 'no-show', IN_APRIL],
      ],
    });
    expect(cards(report)).toEqual([`1001 warning: ${A}/site`]);
  });

  it('a mark far outside the 12 months asks nothing', async () => {
    const meetup = world();
    await build(meetup, {
      since: new Date('2024-01-01T00:00:00Z'),
      marks: [
        [A, '1001', 'no-show'],
        [OLD, '1001', 'no-show', '2025-08-01T00:00:00Z'],
      ],
    });
    expect(meetup.callsTo('getEventForFees')).toEqual([]);
  });

  it('an older no-show that leadership recorded long after the event counts', async () => {
    const report = await build(world(), {
      marks: [
        [A, '1001', 'no-show'],
        [OLD, '1001', 'no-show', '2026-12-20T00:00:00Z'],
      ],
    });
    expect(cards(report)).toEqual([`1001 suspension: ${OLD}/site ${A}/site`]);
  });

  it('a no-show before a suspension is still used up', async () => {
    const report = await build(
      world(),
      {
        marks: [
          [A, '1001', 'no-show'],
          [OLD, '1001', 'no-show', IN_APRIL],
        ],
      },
      [{ memberId: '1001', suspendedDay: '2026-05-01', durationDays: 30 }],
    );
    expect(cards(report)).toEqual([`1001 warning: ${A}/site`]);
  });
});

describe('a read that fails fails the report', () => {
  const side: FakeSide = {
    marks: [
      [A, '1001', 'no-show'],
      [A, '2001', 'no-show'],
      [OLD, '1001', 'no-show', '2026-04-11T03:00:00Z'],
    ],
  };

  it.each([
    `getEventForFees:${OLD}`,
    `getEventRsvps:${OLD}`,
    `getEventRsvps:${A}`,
    'getGroupMembersByIds',
  ])('Meetup: %s', async (call) => {
    const meetup = world();
    meetup.broken.add(call);
    await expect(build(meetup, side)).rejects.toThrow('failed');
  });

  it.each(['forEvents', 'forMembers', 'storedNames'] as const)(
    'our own: %s',
    async (method) => {
      const meetup = world();
      meetup.left.add('2001');
      const facts = {
        ...fakeSiteFacts(side),
        [method]: () => Promise.reject(new Error('our side is down')),
      };
      await expect(
        buildMonthReports(meetup.client(), SEPTEMBER_2026, {
          asOf: SEPTEMBER_ASOF,
          suspensionCutoff: SEPTEMBER_CUTOFF,
          groupId: 'g',
          suspensions: fakeSuspensionRepository([]),
          siteFacts: facts,
        }),
      ).rejects.toThrow('our side is down');
    },
  );
});

it('says how many marks differ and what holds until then, and nothing when none does', () => {
  const on = (id: string, decision?: 'count') => ({
    event: { id },
    siteSays: 'here' as const,
    ...(decision && { decision }),
  });
  const drop = { event: { id: A }, siteSays: 'late-drop' as const };
  const one =
    '1 mark differs between our site and Meetup. It counts as a no-show unless the Leadership Team decides they were there.';
  const two =
    '2 marks differ between our site and Meetup. They count as no-shows unless the Leadership Team decides they were there.';
  expect(waitingDifferencesText(undefined, [])).toBe('');
  expect(waitingDifferencesText([on(A, 'count')], [A])).toBe('');
  expect(waitingDifferencesText([on(A), on(A, 'count')], [A])).toBe(one);
  expect(waitingDifferencesText([on(A), on(B)], [A, B])).toBe(two);
  // A late drop-out is nobody's mark: that one waits.
  expect(waitingDifferencesText([on(A), drop], [A])).toBe(
    `${one}\n1 late drop-out differs from Meetup. It is not counted until the Leadership Team decides.`,
  );
  // Older ones have a line of their own, after the same first line.
  expect(waitingDifferencesText([on(A), on(B), on(OLD)], [A, B])).toBe(
    `${two}\nFrom earlier months: 1 more mark waits, about someone in this report.`,
  );
  expect(waitingDifferencesText([on(OLD), on(OLD)], [A])).toBe(
    'From earlier months: 2 more marks wait, about people in this report.',
  );
  // Decided, and a mark is newer: it stands, and is no longer one that waits.
  expect(
    waitingDifferencesText([{ ...on(A, 'count'), again: true }], [A]),
  ).toBe(
    '1 mark changed after the Leadership Team decided. Their decision stands until they look again.',
  );
});
