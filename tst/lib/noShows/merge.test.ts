import { describe, expect, it } from 'vitest';

import {
  LateDrop,
  MeetupSaid,
  MeetupStatus,
  NoShowDecision,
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
): string {
  const merged = mergeNoShows(
    meetup ? [{ ...AT, status: meetup }] : [],
    site ? [{ ...AT, answer: site }] : [],
    drop ? [drop] : [],
    decisions,
  );
  return (
    [
      ...merged.counted.map((c) => `counts:${c.source}`),
      ...merged.differences.map(
        (d) =>
          `differs:${d.siteSays}/${d.meetupSays}${d.decision ? `:${d.decision}` : ''}`,
      ),
      ...merged.forgiven.map((f) => `forgiven:${f.by}`),
      ...merged.setAside.map((s) => `set-aside:${s.siteSays}`),
    ].join(' ') || 'nothing'
  );
}

type Site = SiteAnswer | undefined;
type Meetup = MeetupStatus | undefined;
/** Nobody marked them there. */
const NOBODY: Site & Meetup = undefined;
const CAME = ['here', 'matched', 'not-sure', 'came-anyway'] as const;
const ANSWERS = [...CAME, 'no-show', 'forgiven'] as const;

describe('one person at one event, marked in two places', () => {
  it.each<[Site, Meetup, string]>([
    // our site, Meetup, result
    ['no-show', 'no-show', 'counts:both'],
    ['no-show', 'yes', 'counts:site'],
    ['no-show', NOBODY, 'counts:site'],
    [NOBODY, 'no-show', 'counts:meetup'],
    ['no-show', 'attended', 'differs:no-show/attended'],
    ['forgiven', 'no-show', 'forgiven:host'],
    ['forgiven', 'yes', 'nothing'],
    ['forgiven', 'attended', 'nothing'],
    ['forgiven', NOBODY, 'nothing'],
    [NOBODY, 'yes', 'nothing'],
    [NOBODY, 'attended', 'nothing'],
    [NOBODY, NOBODY, 'nothing'],
  ])('site %s, Meetup %s: %s', (site, meetup, expected) => {
    expect(outcome(site, meetup)).toBe(expected);
  });

  it.each(CAME)('%s on our site means they came', (answer) => {
    expect(outcome(answer, 'no-show')).toBe(`differs:${answer}/no-show`);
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

describe('leadership decides a difference', () => {
  const decision = (over: Partial<NoShowDecision> = {}): NoShowDecision => ({
    ...AT,
    counts: true,
    meetupSaid: 'no-show',
    siteSaid: 'here',
    ...over,
  });

  it('count: it counts once, and stays on the list', () => {
    expect(outcome('here', 'no-show', undefined, [decision()])).toBe(
      'counts:meetup differs:here/no-show:count',
    );
    expect(
      outcome('no-show', 'attended', undefined, [
        decision({ meetupSaid: 'attended', siteSaid: 'no-show' }),
      ]),
    ).toBe('counts:site differs:no-show/attended:count');
    expect(
      outcome(undefined, 'attended', INSIDE, [
        decision({ meetupSaid: 'attended', siteSaid: 'late-drop' }),
      ]),
    ).toBe('counts:late-drop differs:late-drop/attended:count');
  });

  it('do not count: it does not, and stays on the list', () => {
    expect(
      outcome('here', 'no-show', undefined, [decision({ counts: false })]),
    ).toBe('differs:here/no-show:do-not-count');
  });

  it('a mark that changed since brings the difference back, undecided', () => {
    // Our side changed.
    expect(outcome('matched', 'no-show', undefined, [decision()])).toBe(
      'differs:matched/no-show',
    );
    // Both changed.
    expect(outcome('no-show', 'attended', undefined, [decision()])).toBe(
      'differs:no-show/attended',
    );
    // Our mark was taken away: nothing differs, and Meetup's counts.
    expect(
      outcome(undefined, 'no-show', undefined, [decision({ counts: false })]),
    ).toBe('counts:meetup');
  });

  it('is only about that person at that event', () => {
    for (const other of [{ eventId: '9019' }, { memberId: '1002' }]) {
      expect(outcome('here', 'no-show', undefined, [decision(other)])).toBe(
        'differs:here/no-show',
      );
    }
  });
});

describe('leadership sets aside a no-show only our site has', () => {
  const not = (over: Partial<NoShowDecision> = {}): NoShowDecision => ({
    ...AT,
    counts: false,
    meetupSaid: 'unmarked',
    siteSaid: 'no-show',
    ...over,
  });

  it.each<Meetup>([NOBODY, 'yes'])(
    'it does not count, and is listed as set aside (Meetup %s)',
    (meetup) => {
      // A yes and nobody on the list are both "not marked": someone who
      // leaves the list later does not bring the no-show back.
      expect(outcome('no-show', meetup, undefined, [not()])).toBe(
        'set-aside:no-show',
      );
      expect(
        outcome(NOBODY, meetup, INSIDE, [not({ siteSaid: 'late-drop' })]),
      ).toBe('set-aside:late-drop');
    },
  );

  it('changed back to count, it counts again', () => {
    expect(outcome('no-show', 'yes', undefined, [not({ counts: true })])).toBe(
      'counts:site',
    );
  });

  it('no longer holds once either mark changed', () => {
    // Meetup marks it too, or says they came.
    expect(outcome('no-show', 'no-show', undefined, [not()])).toBe(
      'counts:both',
    );
    expect(outcome('no-show', 'attended', undefined, [not()])).toBe(
      'differs:no-show/attended',
    );
    // A late drop was set aside, then the host marked a no-show.
    expect(
      outcome('no-show', NOBODY, INSIDE, [not({ siteSaid: 'late-drop' })]),
    ).toBe('counts:site');
  });

  it('no longer holds once our mark was made again, though it says the same', () => {
    const before = { ...AT, beforeMark: true as const };
    expect(
      outcome('no-show', 'yes', undefined, [
        {
          ...before,
          counts: false,
          meetupSaid: 'unmarked',
          siteSaid: 'no-show',
        },
      ]),
    ).toBe('counts:site');
    expect(
      outcome('here', 'no-show', undefined, [
        { ...before, counts: true, meetupSaid: 'no-show', siteSaid: 'here' },
      ]),
    ).toBe('differs:here/no-show');
  });

  it('a decision about a contradiction is not one about an unmarked person', () => {
    expect(
      outcome('no-show', 'yes', undefined, [not({ meetupSaid: 'attended' })]),
    ).toBe('counts:site');
  });

  it('never takes away a no-show Meetup has', () => {
    for (const site of [NOBODY, 'no-show'] as Site[]) {
      expect(
        outcome(site, 'no-show', undefined, [not({ meetupSaid: 'no-show' })]),
      ).toBe(site ? 'counts:both' : 'counts:meetup');
    }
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
      setAside: [],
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
    'Meetup %s and our site %s: allowed only when an answer changes something',
    (meetupSaid, siteSaid) => {
      const said = (counts: boolean) =>
        outcome(
          siteSaid === 'late-drop' ? undefined : siteSaid,
          meetupSaid === 'unmarked' ? undefined : meetupSaid,
          siteSaid === 'late-drop' ? INSIDE : undefined,
          [{ ...AT, counts, meetupSaid, siteSaid }],
        );
      expect(canBeDecided(meetupSaid, siteSaid)).toBe(
        said(true) !== said(false),
      );
    },
  );
});
