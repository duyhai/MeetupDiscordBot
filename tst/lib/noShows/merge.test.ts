import { describe, expect, it } from 'vitest';

import {
  LateDrop,
  MeetupSaid,
  MeetupStatus,
  NoShowDecision,
  NoShowForgiveness,
  SiteAnswer,
  SiteSays,
  canBeDecided,
  mergeNoShows,
} from '../../../src/lib/noShows/merge.js';

const AT = { eventId: '9005', memberId: '1001' };
const INSIDE: LateDrop = {
  ...AT,
  timing: 'inside',
  eventMoved: false,
  isHost: false,
};

/** One person at one event, in one word. */
function outcome(
  site: SiteAnswer | undefined,
  meetup: MeetupStatus | undefined,
  drop?: LateDrop,
  decisions: NoShowDecision[] = [],
  forgiveness: NoShowForgiveness[] = [],
): string {
  const merged = mergeNoShows(
    meetup ? [{ ...AT, status: meetup }] : [],
    site ? [{ ...AT, answer: site }] : [],
    drop ? [drop] : [],
    decisions,
    forgiveness,
  );
  return (
    [
      ...merged.counted.map((c) => `counts:${c.source}`),
      ...merged.differences.map(
        (d) =>
          `differs:${d.siteSays}/${d.meetupSays}${d.decision ? `:${d.decision}` : ''}${d.again ? ':again' : ''}`,
      ),
      ...merged.forgiven.map((f) => `forgiven:${f.by}`),
    ].join(' ') || 'nothing'
  );
}

type Site = SiteAnswer | undefined;
type Meetup = MeetupStatus | undefined;
/** Nobody marked them there. */
const NOBODY: Site & Meetup = undefined;
/** They did not drop out. */
const NONE: LateDrop | undefined = undefined;
const CAME = ['here', 'matched', 'not-sure', 'came-anyway'] as const;
const ANSWERS = [...CAME, 'no-show', 'forgiven'] as const;

describe('one person at one event, marked in two places', () => {
  it.each<[Site, Meetup, string]>([
    // our site, Meetup, result
    ['no-show', 'no-show', 'counts:both'],
    ['no-show', 'yes', 'counts:site'],
    ['no-show', NOBODY, 'counts:site'],
    [NOBODY, 'no-show', 'counts:meetup'],
    ['no-show', 'attended', 'counts:site differs:no-show/attended'],
    ['forgiven', 'no-show', 'forgiven:host'],
    ['forgiven', 'yes', 'forgiven:host'],
    ['forgiven', 'attended', 'forgiven:host'],
    ['forgiven', NOBODY, 'forgiven:host'],
    [NOBODY, 'yes', 'nothing'],
    [NOBODY, 'attended', 'nothing'],
    [NOBODY, NOBODY, 'nothing'],
  ])('site %s, Meetup %s: %s', (site, meetup, expected) => {
    expect(outcome(site, meetup)).toBe(expected);
  });

  it.each(CAME)('%s on our site: only a no-show on Meetup counts', (answer) => {
    expect(outcome(answer, 'no-show')).toBe(
      `counts:meetup differs:${answer}/no-show`,
    );
    expect(outcome(answer, 'yes')).toBe('nothing');
    expect(outcome(answer, 'attended')).toBe('nothing');
    expect(outcome(answer, NOBODY)).toBe('nothing');
  });

  it.each<Site>([NOBODY, ...ANSWERS])(
    'excused on Meetup never counts, whatever our site says (%s)',
    (answer) => {
      expect(outcome(answer, 'excused')).toBe('forgiven:meetup');
      expect(outcome(answer, 'excused', INSIDE)).toBe('forgiven:meetup');
    },
  );
});

describe('someone who dropped out late', () => {
  it.each<[Meetup, string]>([
    ['yes', 'counts:late-drop'],
    [NOBODY, 'counts:late-drop'],
    ['no-show', 'counts:meetup'],
    ['attended', 'differs:late-drop/attended'],
  ])('no answer yet, Meetup %s: %s', (meetup, expected) => {
    expect(outcome(NOBODY, meetup, INSIDE)).toBe(expected);
  });

  it.each([
    ['may have left before the 2-day line', { timing: 'straddles' }],
    ['may have left after the start', { timing: 'after-start' }],
    ['the event had moved', { eventMoved: true }],
    ['one of its own hosts', { isHost: true }],
  ] as const)('does not count by itself: %s', (_why, over) => {
    const unsure = { ...INSIDE, ...over };
    expect(outcome(NOBODY, 'yes', unsure)).toBe('nothing');
    expect(outcome(NOBODY, NOBODY, unsure)).toBe('nothing');
    expect(outcome(NOBODY, 'attended', unsure)).toBe('nothing');
    // Meetup's own mark, and the host's, still do.
    expect(outcome(NOBODY, 'no-show', unsure)).toBe('counts:meetup');
    expect(outcome('no-show', 'yes', unsure)).toBe('counts:site');
  });

  it.each<Meetup>([NOBODY, 'yes', 'attended', 'no-show'])(
    'then answered by the host: as that answer (Meetup %s)',
    (meetup) => {
      ANSWERS.forEach((answer) => {
        expect(outcome(answer, meetup, INSIDE), answer).toBe(
          outcome(answer, meetup),
        );
      });
    },
  );
});

const decision = (over: Partial<NoShowDecision> = {}): NoShowDecision => ({
  ...AT,
  counts: true,
  meetupSaid: 'no-show',
  siteSaid: 'here',
  ...over,
});

describe('leadership decides a difference', () => {
  it('count: it counts once, and our record says no-show from then on', () => {
    // Shown with what our site said before it was corrected.
    expect(outcome('no-show', 'no-show', undefined, [decision()])).toBe(
      'counts:both differs:here/no-show:count',
    );
    expect(
      outcome('no-show', 'attended', undefined, [
        decision({ meetupSaid: 'attended', siteSaid: 'no-show' }),
      ]),
    ).toBe('counts:site differs:no-show/attended:count');
    // A late drop has no record to correct.
    expect(
      outcome(undefined, 'attended', INSIDE, [
        decision({ meetupSaid: 'attended', siteSaid: 'late-drop' }),
      ]),
    ).toBe('counts:late-drop differs:late-drop/attended:count');
  });

  it('they were there: it does not count, and stays on the list', () => {
    expect(
      outcome('here', 'no-show', undefined, [decision({ counts: false })]),
    ).toBe('differs:here/no-show:were-there');
  });

  it('a host changes our mark after leadership counted it: it still counts, and is asked again', () => {
    for (const answer of [...CAME, 'forgiven'] as const) {
      expect(outcome(answer, 'no-show', undefined, [decision()]), answer).toBe(
        `counts:meetup differs:${answer}/no-show:count:again`,
      );
    }
    expect(outcome(NOBODY, 'excused', undefined, [decision()])).toBe(
      'counts:site differs:unmarked/excused:count:again',
    );
    expect(outcome('here', 'attended', undefined, [decision()])).toBe(
      'counts:site differs:here/attended:count:again',
    );
  });

  it('a host marks the same no-show again: nothing to ask', () => {
    expect(
      outcome('no-show', 'no-show', undefined, [
        decision({ beforeMark: true }),
      ]),
    ).toBe('counts:both differs:no-show/no-show:count');
  });

  it('a mark changes after "they were there": it still does not count, and is asked again', () => {
    const were = decision({ counts: false });
    expect(outcome('no-show', 'no-show', undefined, [were])).toBe(
      'differs:no-show/no-show:were-there:again',
    );
    expect(outcome('matched', 'no-show', undefined, [were])).toBe(
      'differs:matched/no-show:were-there:again',
    );
    // Our mark was taken away: Meetup's no-show does not come back by itself.
    expect(outcome(undefined, 'no-show', undefined, [were])).toBe(
      'differs:unmarked/no-show:were-there:again',
    );
    // The same mark, made again after the answer.
    expect(
      outcome('here', 'no-show', undefined, [{ ...were, beforeMark: true }]),
    ).toBe('differs:here/no-show:were-there:again');
    // Nobody says they missed it any more.
    expect(outcome('here', 'attended', undefined, [were])).toBe('nothing');
    expect(outcome('here', 'excused', undefined, [were])).toBe(
      'forgiven:meetup',
    );
  });

  it('is only about that person at that event', () => {
    for (const other of [{ eventId: '9019' }, { memberId: '1002' }]) {
      expect(
        outcome('here', 'no-show', undefined, [
          decision({ ...other, counts: false }),
        ]),
      ).toBe('counts:meetup differs:here/no-show');
    }
  });
});

describe('a no-show is forgiven, or that is taken back', () => {
  const forgive = (
    role: NoShowForgiveness['role'],
    forgiven = true,
  ): NoShowForgiveness[] => [{ ...AT, role, forgiven }];

  it.each(['host', 'leadership'] as const)(
    'by %s: no no-show counts, wherever it was marked',
    (role) => {
      const by = `forgiven:${role}`;
      expect(outcome('no-show', 'no-show', NONE, [], forgive(role))).toBe(by);
      expect(outcome('no-show', 'yes', NONE, [], forgive(role))).toBe(by);
      expect(outcome(NOBODY, 'no-show', NONE, [], forgive(role))).toBe(by);
      expect(outcome(NOBODY, 'yes', INSIDE, [], forgive(role))).toBe(by);
      // Nor does one the two places differ about.
      expect(outcome('here', 'no-show', NONE, [], forgive(role))).toBe(by);
    },
  );

  it('there is nothing to forgive without a no-show, or when they were there', () => {
    for (const role of ['host', 'leadership'] as const) {
      expect(outcome('here', 'attended', NONE, [], forgive(role))).toBe(
        'nothing',
      );
      expect(
        outcome(
          'here',
          'no-show',
          NONE,
          [decision({ counts: false })],
          forgive(role),
        ),
      ).toBe('differs:here/no-show:were-there');
    }
  });

  it('counted by leadership: a host cannot forgive it, leadership can', () => {
    const counted = [decision()];
    expect(outcome('no-show', 'no-show', NONE, counted, forgive('host'))).toBe(
      'counts:both differs:here/no-show:count',
    );
    expect(
      outcome('no-show', 'no-show', NONE, counted, forgive('leadership')),
    ).toBe('forgiven:leadership');
  });

  it('taken back by leadership: it counts, and no host mark undoes that', () => {
    const back = forgive('leadership', false);
    expect(outcome('no-show', 'yes', NONE, [], back)).toBe('counts:site');
    expect(outcome('forgiven', 'no-show', NONE, [], back)).toBe('counts:both');
    expect(outcome('forgiven', 'yes', NONE, [], back)).toBe('counts:site');
    expect(outcome('no-show', 'excused', NONE, [], back)).toBe('counts:both');
    // Leadership is asked again.
    expect(outcome('here', 'no-show', NONE, [], back)).toBe(
      'counts:meetup differs:here/no-show',
    );
  });

  it('taken back by leadership, then decided: the answer holds', () => {
    const back = forgive('leadership', false);
    // The mark says forgiven, or Meetup says excused: both are a no-show now.
    for (const [site, meetup, differs, source, open] of [
      ['forgiven', 'attended', 'differs:no-show/attended', 'site', 'site'],
      ['here', 'excused', 'differs:here/no-show', 'both', 'meetup'],
    ] as const) {
      expect(outcome(site, meetup, NONE, [], back)).toBe(
        `counts:${open} ${differs}`,
      );
      expect(
        outcome(
          site,
          meetup,
          NONE,
          [{ ...AT, counts: false, meetupSaid: meetup, siteSaid: site }],
          back,
        ),
      ).toBe(`${differs}:were-there`);
      // Counting it made our record a no-show.
      expect(
        outcome(
          'no-show',
          meetup,
          NONE,
          [{ ...AT, counts: true, meetupSaid: meetup, siteSaid: site }],
          back,
        ),
      ).toBe(`counts:${source} ${differs}:count`);
    }
  });

  it('taken back by the host: as if nobody had forgiven it', () => {
    const back = forgive('host', false);
    ANSWERS.forEach((answer) =>
      expect(outcome(answer, 'no-show', NONE, [], back), answer).toBe(
        outcome(answer, 'no-show'),
      ),
    );
  });

  it('is only about that person at that event', () => {
    expect(
      outcome(
        'no-show',
        'yes',
        NONE,
        [],
        [
          { ...forgive('host')[0], memberId: '1002' },
          { ...forgive('host')[0], eventId: '9019' },
        ],
      ),
    ).toBe('counts:site');
  });
});

describe('many people and events', () => {
  it('counts each person once per event, however often they are listed', () => {
    const merged = mergeNoShows(
      [
        { ...AT, status: 'no-show' },
        { ...AT, status: 'no-show' },
        { ...AT, eventId: '9019', status: 'yes' },
        { ...AT, memberId: '1002', status: 'yes' },
        { ...AT, memberId: '1002', status: 'no-show' },
      ],
      [
        { ...AT, answer: 'no-show' },
        { ...AT, eventId: '9019', answer: 'no-show' },
      ],
      [INSIDE],
      [],
    );
    expect(merged).toEqual({
      counted: [
        { ...AT, source: 'both' },
        { ...AT, eventId: '9019', source: 'site' },
        { ...AT, memberId: '1002', source: 'meetup' },
      ],
      differences: [],
      forgiven: [],
    });
  });
});

describe('what can be decided at all', () => {
  const SAID = ['no-show', 'attended', 'yes', 'excused', 'unmarked'] as const;
  const pairs = SAID.flatMap((meetupSaid) =>
    [...ANSWERS, 'late-drop' as const].map(
      (siteSaid): [MeetupSaid, SiteSays] => [meetupSaid, siteSaid],
    ),
  );

  it.each(pairs)(
    'Meetup %s and our site %s: exactly the ones leadership is asked about',
    (meetupSaid, siteSaid) => {
      const now = outcome(
        siteSaid === 'late-drop' ? undefined : (siteSaid as SiteAnswer),
        meetupSaid === 'unmarked' ? undefined : meetupSaid,
        siteSaid === 'late-drop' ? INSIDE : undefined,
      );
      expect(canBeDecided(meetupSaid, siteSaid)).toBe(now.includes('differs:'));
    },
  );
});
