import { describe, expect, it, vi } from 'vitest';

import {
  DecideMarkInput,
  ForgiveMarkInput,
  MarkAnswerDeps,
  decideMark,
  forgiveMark,
} from '../../../src/lib/noShows/decide.js';
import type {
  LiveDecision,
  LiveForgiveness,
  LiveSide,
} from '../../../src/lib/noShows/marks.js';
import type { SiteAnswer } from '../../../src/lib/noShows/merge.js';
import type { NoShowPayload } from '../../../src/lib/reports/types.js';
import { noShowCase, noShowPayload } from '../../web/routes/pageFakes.js';

const LEAD = '223456789012345678';
const SEPT = { year: 2026, month: 9 };
const who = { eventId: '9005', memberId: '1001' };
const GAMES = {
  id: '9005',
  title: 'Sample Board Games',
  eventUrl: '',
  dateTime: '2026-09-13T19:00:00-07:00',
};
const CASEY = { id: '1001', name: 'Sample Casey', memberUrl: '' };

/** A mark that waits, or a counted no-show from Meetup. */
const waiting = (): NoShowPayload =>
  noShowPayload({
    cases: [],
    differences: [
      { event: GAMES, member: CASEY, meetupSays: 'no-show', siteSays: 'here' },
    ],
  });
const counted = (): NoShowPayload =>
  noShowPayload({
    cases: [
      noShowCase(1, {
        member: CASEY,
        counted: [{ ...GAMES, source: 'meetup' }],
      }),
    ],
  });
const side = (
  answer: SiteAnswer | null,
  over: Partial<LiveSide> = {},
): LiveSide => ({
  since: new Date('2026-01-01T00:00:00Z'),
  marks: answer ? [{ ...who, answer }] : [],
  decisions: [],
  forgiveness: [],
  ...over,
});
const said = { by: LEAD, at: new Date('2026-10-06T23:10:00Z'), version: 7 };
const decision = (over: Partial<LiveDecision> = {}): LiveDecision => ({
  ...who,
  ...said,
  counts: true,
  meetupSaid: 'no-show',
  siteSaid: 'here',
  ...over,
});
const forgiveness = (over: Partial<LiveForgiveness> = {}): LiveForgiveness => ({
  ...who,
  ...said,
  forgiven: true,
  role: 'leadership',
  ...over,
});

function made(
  payload: unknown,
  live: LiveSide | undefined,
  outcome: 'saved' | 'same' | 'stale' | undefined = 'saved',
) {
  return {
    report: vi.fn(async () => payload),
    side: vi.fn(async () => live),
    decide: vi.fn(async () => outcome),
    forgive: vi.fn(async () => outcome),
  } satisfies MarkAnswerDeps;
}
const answer = {
  ...who,
  period: SEPT,
  siteSaid: 'here',
  version: 0,
  by: LEAD,
  leadershipConfirmed: true,
};

describe('deciding a mark', () => {
  const input = (over: Partial<DecideMarkInput> = {}): DecideMarkInput => ({
    ...answer,
    counts: true,
    meetupSaid: 'no-show',
    ...over,
  });

  it('saves what both sides said, who decided and the answer that was seen', async () => {
    const deps = made(waiting(), side('here'));
    expect(await decideMark(deps, input())).toBe('saved');
    expect(deps.side).toHaveBeenCalledWith(['9005']);
    expect(deps.decide).toHaveBeenCalledExactlyOnceWith({
      ...who,
      counts: true,
      meetupSaid: 'no-show',
      siteSaid: 'here',
      version: 0,
      decidedBy: LEAD,
    });
  });

  it('changing an answer sends our record as it is now, not as it was', async () => {
    const deps = made(waiting(), side('no-show', { decisions: [decision()] }));
    const change = input({ counts: false, siteSaid: 'no-show', version: 7 });
    expect(await decideMark(deps, change)).toBe('saved');
    expect(deps.decide).toHaveBeenCalledWith(
      expect.objectContaining({ counts: false, siteSaid: 'no-show' }),
    );
  });

  it.each([
    [
      'the same answer is there already',
      side('no-show', { decisions: [decision()] }),
    ],
  ])('writes nothing twice: %s', async (_why, live) => {
    const deps = made(waiting(), live);
    expect(await decideMark(deps, input())).toBe('saved');
    expect(deps.decide).not.toHaveBeenCalled();
  });

  it('asked again, the same answer is written', async () => {
    const deps = made(waiting(), side('here', { decisions: [decision()] }));
    expect(await decideMark(deps, input({ version: 7 }))).toBe('saved');
    expect(deps.decide).toHaveBeenCalledOnce();
  });

  it.each<[string, unknown, LiveSide, Partial<DecideMarkInput>]>([
    ['no stored report', undefined, side('here'), {}],
    [
      'a person the report does not name',
      waiting(),
      side('here'),
      { memberId: '1002' },
    ],
    ['our mark changed', waiting(), side('matched'), {}],
    [
      'our mark settled it',
      waiting(),
      side('no-show'),
      { siteSaid: 'no-show' },
    ],
    ['another report', waiting(), side('here'), { meetupSaid: 'attended' }],
    [
      'the other answer came first',
      waiting(),
      side('here', { decisions: [decision({ counts: false })] }),
      {},
    ],
    [
      'somebody forgave it',
      waiting(),
      side('here', { forgiveness: [forgiveness()] }),
      { version: 7 },
    ],
    [
      'a counted one that nobody disputes',
      counted(),
      side(null),
      { siteSaid: 'unmarked' },
    ],
  ])('refuses what is out of date: %s', async (_why, payload, live, over) => {
    const deps = made(payload, live);
    expect(await decideMark(deps, input(over))).toBe('stale');
    expect(deps.decide).not.toHaveBeenCalled();
  });

  it('the store has the last word', async () => {
    for (const [outcome, code] of [
      ['stale', 'stale'],
      ['same', 'saved'],
    ] as const) {
      const deps = made(waiting(), side('here'), outcome);
      // eslint-disable-next-line no-await-in-loop
      expect(await decideMark(deps, input())).toBe(code);
    }
    const off = made(waiting(), side('here'));
    off.decide.mockResolvedValue(undefined);
    expect(await decideMark(off, input())).toBe('off');
  });

  it('off, or not leadership: nothing is saved', async () => {
    const off = made(waiting(), undefined);
    expect(await decideMark(off, input())).toBe('off');
    const deps = made(waiting(), side('here'));
    expect(await decideMark(deps, input({ leadershipConfirmed: false }))).toBe(
      'not-leadership',
    );
    expect(deps.report).not.toHaveBeenCalled();
    expect(deps.decide).not.toHaveBeenCalled();
  });
});

describe('forgiving a no-show', () => {
  const input = (over: Partial<ForgiveMarkInput> = {}): ForgiveMarkInput => ({
    ...answer,
    siteSaid: 'unmarked',
    forgiven: true,
    ...over,
  });
  const given = (over: Partial<LiveForgiveness> = {}) =>
    side(null, { forgiveness: [forgiveness(over)] });

  it('forgives a counted one, for leadership', async () => {
    const deps = made(counted(), side(null));
    expect(await forgiveMark(deps, input())).toBe('saved');
    expect(deps.forgive).toHaveBeenCalledExactlyOnceWith({
      ...who,
      forgiven: true,
      role: 'leadership',
      by: LEAD,
      siteSaid: 'unmarked',
      version: 0,
    });
  });

  it('forgives one that leadership had counted', async () => {
    const deps = made(waiting(), side('no-show', { decisions: [decision()] }));
    expect(
      await forgiveMark(deps, input({ siteSaid: 'no-show', version: 7 })),
    ).toBe('saved');
    expect(deps.forgive).toHaveBeenCalledOnce();
  });

  it.each(['host', 'leadership'] as const)(
    'takes back what %s forgave',
    async (role) => {
      const deps = made(counted(), given({ role }));
      const back = input({ forgiven: false, version: 7 });
      expect(await forgiveMark(deps, back)).toBe('saved');
      expect(deps.forgive).toHaveBeenCalledWith(
        expect.objectContaining({ forgiven: false, role: 'leadership' }),
      );
    },
  );

  it('one the two places differ about, without deciding it first', async () => {
    const deps = made(waiting(), side('here'));
    expect(await forgiveMark(deps, input({ siteSaid: 'here' }))).toBe('saved');
    expect(deps.forgive).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...who,
        forgiven: true,
        role: 'leadership',
        siteSaid: 'here',
      }),
    );
  });

  it('pressed twice: saved, and written once', async () => {
    for (const forgiven of [true, false]) {
      const deps = made(counted(), given({ forgiven }));
      // eslint-disable-next-line no-await-in-loop
      expect(await forgiveMark(deps, input({ forgiven }))).toBe('saved');
      expect(deps.forgive).not.toHaveBeenCalled();
    }
  });

  it.each<[string, unknown, LiveSide, Partial<ForgiveMarkInput>]>([
    ['our mark changed', counted(), side('no-show'), {}],
    ['answered in between', counted(), given({ forgiven: false }), {}],
    [
      'taking back what nobody forgave',
      counted(),
      side(null),
      { forgiven: false },
    ],
    [
      'an excused absence on Meetup',
      noShowPayload({
        cases: [],
        forgiven: [
          {
            event: GAMES,
            member: CASEY,
            by: 'meetup',
            meetupSays: 'excused',
            siteSays: 'unmarked',
          },
        ],
      }),
      side(null),
      { forgiven: false },
    ],
  ])('refuses: %s', async (_why, payload, live, over) => {
    const deps = made(payload, live);
    expect(await forgiveMark(deps, input(over))).toBe('stale');
    expect(deps.forgive).not.toHaveBeenCalled();
  });

  it('off, or not leadership: nothing is saved', async () => {
    expect(await forgiveMark(made(counted(), undefined), input())).toBe('off');
    const deps = made(counted(), side(null));
    expect(await forgiveMark(deps, input({ leadershipConfirmed: false }))).toBe(
      'not-leadership',
    );
    expect(deps.forgive).not.toHaveBeenCalled();
  });
});
