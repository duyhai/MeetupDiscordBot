import { describe, expect, it } from 'vitest';

import {
  HostNoShow,
  NoShowSide,
  forgiveChoice,
  hostNoShow,
  meetupMayStillSayNoShow,
  outlivedForgiveness,
} from '../../../src/lib/checkin/forgive.js';
import { leftToMark } from '../../../src/lib/checkin/service.js';
import type { CheckinAnswer } from '../../../src/lib/checkin/types.js';
import {
  COHOST_ID,
  DAY,
  END,
  EVENT_ID,
  HOST_ID,
  START,
  idOf,
  markOf,
  sampleEvent,
  sampleView,
} from '../../web/host/checkinFakes.js';

const LINH = idOf('Linh');
const AT = new Date('2026-12-13T10:00:00Z');
const BEFORE = new Date(START.getTime() - 30 * DAY);
type Decision = NoShowSide['decisions'][number];
type Forgiveness = NoShowSide['forgiveness'][number];
const decision = (over: Partial<Decision> = {}): Decision => ({
  eventId: EVENT_ID,
  memberId: LINH,
  counts: true,
  meetupSaid: 'no-show',
  siteSaid: 'here',
  by: '223456789012345678',
  at: AT,
  version: 3,
  ...over,
});
const forgiveness = (over: Partial<Forgiveness> = {}): Forgiveness => ({
  eventId: EVENT_ID,
  memberId: LINH,
  forgiven: true,
  role: 'host',
  by: HOST_ID,
  at: AT,
  version: 4,
  ...over,
});
const side = (over: Partial<NoShowSide> = {}): NoShowSide => ({
  since: BEFORE,
  decisions: [],
  forgiveness: [],
  ...over,
});
const look = (
  answer: CheckinAnswer | null,
  meetup: 'no-show' | 'attended' | 'yes' | undefined,
  over: Partial<NoShowSide> = {},
): HostNoShow | undefined =>
  hostNoShow({
    eventId: EVENT_ID,
    memberId: LINH,
    startsAt: START,
    answer,
    meetup,
    side: side(over),
  });

describe('hostNoShow: what a no-show comes to, for the event’s hosts', () => {
  it.each([
    ['marked here only', 'no-show', 'yes', {}, 'counts'],
    ['marked in both places', 'no-show', 'no-show', {}, 'counts'],
    ['marked only on Meetup', null, 'no-show', {}, 'counts'],
    ['here on our site only', 'here', 'yes', {}, undefined],
    ['nobody marked them', null, 'yes', {}, undefined],
    ['they left the list', 'no-show', undefined, {}, 'counts'],
    ['Meetup says there', 'no-show', 'attended', {}, 'meetup-there'],
    ['Meetup says no-show', 'here', 'no-show', {}, 'meetup-no-show'],
    [
      'forgiven by a host',
      'no-show',
      'yes',
      { forgiveness: [forgiveness()] },
      'forgiven',
    ],
    [
      'taken back by a host',
      'no-show',
      'yes',
      { forgiveness: [forgiveness({ forgiven: false })] },
      'counts',
    ],
    [
      'taken back by leadership',
      'no-show',
      'yes',
      { forgiveness: [forgiveness({ forgiven: false, role: 'leadership' })] },
      'taken-back',
    ],
    [
      'counted by leadership',
      'no-show',
      'no-show',
      { decisions: [decision()] },
      'leadership-counted',
    ],
    [
      'counted, then changed to here',
      'here',
      'no-show',
      { decisions: [decision({ beforeMark: true })] },
      'counted-before',
    ],
    [
      'leadership says they were there',
      'no-show',
      'attended',
      {
        decisions: [
          decision({
            counts: false,
            meetupSaid: 'attended',
            siteSaid: 'no-show',
          }),
        ],
      },
      'were-there',
    ],
    [
      'here, Meetup no-show, taken back by leadership',
      'here',
      'no-show',
      { forgiveness: [forgiveness({ forgiven: false, role: 'leadership' })] },
      'taken-back',
    ],
    [
      'no-show, Meetup attended, taken back by leadership',
      'no-show',
      'attended',
      { forgiveness: [forgiveness({ forgiven: false, role: 'leadership' })] },
      'taken-back',
    ],
    [
      'here, Meetup no-show, taken back by a host',
      'here',
      'no-show',
      { forgiveness: [forgiveness({ forgiven: false })] },
      'meetup-no-show',
    ],
    [
      'forgiven by a host, then counted by leadership',
      'no-show',
      'no-show',
      { decisions: [decision()], forgiveness: [forgiveness()] },
      'leadership-counted',
    ],
  ] as [
    string,
    CheckinAnswer | null,
    'no-show' | 'attended' | 'yes',
    Partial<NoShowSide>,
    HostNoShow['kind'] | undefined,
  ][])('%s', (_what, answer, meetup, over, kind) => {
    expect(look(answer, meetup, over)?.kind).toBe(kind);
  });

  it('says who forgave it and why, what our side says and how many answers there were', () => {
    expect(
      look(null, 'no-show', {
        decisions: [
          decision({
            counts: false,
            meetupSaid: 'attended',
            siteSaid: 'no-show',
          }),
        ],
        forgiveness: [forgiveness({ reason: 'The car broke down.' })],
      }),
    ).toMatchObject({ siteSaid: 'unmarked', version: 7 });
    expect(
      look(null, 'no-show', {
        forgiveness: [forgiveness({ reason: 'The car broke down.' })],
      }),
    ).toEqual({
      kind: 'forgiven',
      by: 'host',
      byId: HOST_ID,
      reason: 'The car broke down.',
      meetupOnly: true,
      siteSaid: 'unmarked',
      version: 4,
    });
  });

  it.each([
    ['here', 'no-show', true],
    ['matched', 'no-show', true],
    ['came-anyway', 'no-show', true],
    ['no-show', 'no-show', undefined],
    [null, 'no-show', undefined],
    ['no-show', 'attended', undefined],
  ] as [CheckinAnswer | null, 'no-show' | 'attended', true | undefined][])(
    'forgiven, our mark %s and Meetup %s: whether only Meetup still says so',
    (answer, meetup, still) => {
      const shown = look(answer, meetup, { forgiveness: [forgiveness()] });
      expect(shown?.kind).toBe('forgiven');
      expect(shown?.onlyMeetupSays).toBe(still);
    },
  );

  it('never names the leader, whose answer has no reason either', () => {
    const shown = look('no-show', 'yes', {
      forgiveness: [
        forgiveness({ role: 'leadership', by: '223456789012345678' }),
      ],
    });
    expect(shown).toMatchObject({ kind: 'forgiven', by: 'leadership' });
    expect(JSON.stringify(shown)).not.toContain('223456789012345678');
  });

  it('an event from before our marks counted: only what Meetup says can be forgiven', () => {
    const early = { since: new Date(START.getTime() + DAY) };
    expect(look('no-show', 'yes', early)).toBeUndefined();
    expect(look('here', 'no-show', early)).toBeUndefined();
    expect(look(null, 'no-show', early)?.kind).toBe('counts');
  });
});

describe('on the check-in list', () => {
  const event = (meetup: [string, 'no-show' | 'attended'][]) => ({
    ...sampleEvent({ going: ['Bao', 'Linh', 'Theo'] }),
    meetupSays: new Map(meetup),
  });
  const now = new Date(END.getTime() + DAY);
  const marks = [markOf('Bao', 'here'), markOf('Linh', 'no-show')];
  const theo = idOf('Theo');

  it('someone marked only on Meetup counts as marked, once both places count', () => {
    const on = sampleView({
      event: event([[theo, 'no-show']]),
      marks,
      now,
      noShows: side(),
    });
    expect(leftToMark(on, HOST_ID)).toEqual([]);
    expect([on.marked, on.here, on.noShows, on.forgiven]).toEqual([3, 1, 2, 0]);
    for (const noShows of [undefined, 'down' as const]) {
      const off = sampleView({
        event: event([[theo, 'no-show']]),
        marks,
        now,
        noShows,
      });
      expect(leftToMark(off, HOST_ID).map((p) => p.memberId)).toEqual([theo]);
      expect(off.others.every((p) => p.noShow === undefined)).toBe(true);
    }
  });

  it('a forgiven one leaves the no-shows, and one that was there after all is here', () => {
    const view = sampleView({
      event: event([[theo, 'attended']]),
      marks: [...marks, markOf('Theo', 'no-show')],
      now,
      noShows: side({
        forgiveness: [forgiveness()],
        decisions: [
          decision({
            memberId: theo,
            counts: false,
            meetupSaid: 'attended',
            siteSaid: 'no-show',
          }),
        ],
      }),
    });
    expect([view.here, view.noShows, view.forgiven]).toEqual([2, 0, 1]);
  });

  it('who may press what: a host of the event, not their own, for seven days', () => {
    const choice = (
      at: Date,
      viewer: string,
      over: Partial<NoShowSide> = {},
    ) => {
      const view = sampleView({
        event: event([]),
        marks,
        now: at,
        noShows: side(over),
      });
      return forgiveChoice(
        view,
        [...view.photoCheck, ...view.others].find((p) => p.memberId === LINH),
        viewer,
      );
    };
    expect(choice(START, HOST_ID)).toBe('forgive');
    expect(choice(now, COHOST_ID)).toBe('forgive');
    expect(choice(now, LINH)).toBeUndefined();
    expect(choice(new Date(END.getTime() + 7 * DAY), HOST_ID)).toBeUndefined();
    const forgiven = { forgiveness: [forgiveness()] };
    for (const [answer, says] of [
      ['here', 'no-show'],
      ['matched', 'no-show'],
      ['no-show', 'attended'],
    ] as const) {
      const differs = (viewer: string, over: Partial<NoShowSide> = {}) => {
        const view = sampleView({
          event: event([[LINH, says]]),
          marks: [markOf('Linh', answer)],
          now,
          noShows: side(over),
        });
        return forgiveChoice(
          view,
          [...view.photoCheck, ...view.others].find((p) => p.memberId === LINH),
          viewer,
        );
      };
      expect(differs(HOST_ID)).toBe('forgive');
      expect(differs(COHOST_ID)).toBe('forgive');
      expect(differs(LINH)).toBeUndefined();
      expect(differs(COHOST_ID, { forgiveness: [forgiveness()] })).toBe(
        'take-back',
      );
      // The store would refuse it: leadership has the last word.
      expect(
        differs(HOST_ID, {
          forgiveness: [forgiveness({ role: 'leadership', forgiven: false })],
        }),
      ).toBeUndefined();
    }
    expect(choice(now, HOST_ID, forgiven)).toBe('take-back');
    expect(choice(now, COHOST_ID, forgiven)).toBe('take-back');
    expect(choice(now, LINH, forgiven)).toBeUndefined();
    expect(
      choice(now, HOST_ID, {
        forgiveness: [forgiveness({ role: 'leadership' })],
      }),
    ).toBeUndefined();
  });
});

describe('a host’s forgiveness, while Meetup is read again', () => {
  const READ = new Date(AT.getTime() + DAY);
  const read = (
    says?: 'no-show' | 'attended',
    over: { readAt?: Date | undefined; meetupSays?: undefined } = {},
  ) => ({
    ...sampleEvent({ going: ['Bao', 'Linh'] }),
    meetupSays: new Map(says ? [[LINH, says]] : []),
    readAt: READ,
    ...over,
  });
  const ends = (
    event: ReturnType<typeof read>,
    answer: CheckinAnswer | null,
    over: Partial<Forgiveness> = {},
  ) =>
    outlivedForgiveness(event, answer ? [markOf('Linh', answer)] : [], [
      forgiveness(over),
    ]).length === 1;

  it.each(['here', 'matched', 'not-sure', 'came-anyway', null] as const)(
    'our mark %s: it ends once a whole read has no no-show there',
    (answer) => {
      expect(ends(read(), answer)).toBe(true);
      expect(ends(read('attended'), answer)).toBe(true);
      expect(ends(read('no-show'), answer)).toBe(false);
      expect(ends(read(undefined, { readAt: undefined }), answer)).toBe(false);
      expect(ends(read(undefined, { meetupSays: undefined }), answer)).toBe(
        false,
      );
      expect(ends(read(), answer, { role: 'leadership' })).toBe(false);
      expect(ends(read(), answer, { at: READ })).toBe(false);
    },
  );

  it.each(['no-show', 'forgiven'] as const)(
    'our mark %s: it is about that one too, and stays',
    (answer) => {
      expect(ends(read(), answer)).toBe(false);
    },
  );

  it('a changed mark ends it only when a whole read has no no-show there', () => {
    expect(meetupMayStillSayNoShow(read('no-show'), LINH)).toBe(true);
    expect(meetupMayStillSayNoShow(read('attended'), LINH)).toBe(false);
    expect(meetupMayStillSayNoShow(read(), LINH)).toBe(false);
    expect(
      meetupMayStillSayNoShow(read(undefined, { readAt: undefined }), LINH),
    ).toBe(true);
    expect(
      meetupMayStillSayNoShow(read(undefined, { meetupSays: undefined }), LINH),
    ).toBe(true);
  });
});
