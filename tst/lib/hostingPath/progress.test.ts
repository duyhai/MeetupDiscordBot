import { describe, expect, it, vi } from 'vitest';

import {
  AttendanceStore,
  EVENTS_NEEDED,
  attendedCount,
  canRequestOwnEvent,
  feedbackOf,
  feedbackStep,
  pathProgress,
  stepToDo,
} from '../../../src/lib/hostingPath/progress.js';
import { memoryFeedbackStore } from './feedbackFakes.js';

const event = (id: string, title = 'Board games') => ({
  id,
  title,
  dateTime: '2026-08-01T19:00:00-07:00',
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
});

describe('stepToDo', () => {
  it.each([
    // A host asked about someone who still owes step 1 or 2 does not skip it.
    ['asked about, but too few events', 1, true, false, 'passed', 'attend'],
    ['asked about, but no quiz', 3, false, false, 'waiting', 'quiz'],
    [
      'steps 1 to 3 done, a host is asked',
      3,
      true,
      false,
      'waiting',
      'feedback',
    ],
    ['steps 1 to 3 done, the host answered', 3, true, false, 'done', 'request'],
    ['a host, whatever else is missing', 0, false, true, 'none', 'request'],
    ['a host who is asked about', 0, false, true, 'waiting', 'feedback'],
    ['ready to co-host', 3, true, false, 'none', 'cohost'],
  ] as const)(
    '%s',
    (_name, attended, quizPassed, isHost, feedback, expected) => {
      expect(stepToDo({ attended, quizPassed, isHost, feedback })).toBe(
        expected,
      );
    },
  );
});

describe('pathProgress', () => {
  it.each([
    ['0 events', 0, false, false, 'attend'],
    ['2 events', 2, false, false, 'attend'],
    ['3 events', 3, false, false, 'quiz'],
    ['3 events and the quiz', 3, true, false, 'cohost'],
    ['the quiz but fewer events', 2, true, false, 'attend'],
    ['a host', 1, false, true, 'request'],
  ] as const)('%s', (_name, attended, quizPassed, isHost, current) => {
    expect(pathProgress({ attended, quizPassed, isHost })).toEqual({
      attended,
      needed: 3,
      quizPassed,
      current,
    });
  });

  it.each([
    [
      'waiting for the host, a member with the quiz',
      3,
      true,
      false,
      'waiting',
      'feedback',
    ],
    [
      'waiting for the host, a member session with nothing else done',
      0,
      false,
      false,
      'waiting',
      'feedback',
    ],
    ['waiting for the host, a host', 1, false, true, 'waiting', 'feedback'],
    ['the host answered', 3, true, false, 'done', 'request'],
    ['the ask closed with no answer', 3, true, false, 'passed', 'request'],
    ['the ask closed, with fewer events', 1, false, false, 'passed', 'request'],
    ['nobody was asked, a member', 3, true, false, 'none', 'cohost'],
    ['nobody was asked, a host', 1, false, true, 'none', 'request'],
  ] as const)(
    '%s',
    (_name, attended, quizPassed, isHost, feedback, current) => {
      expect(
        pathProgress({ attended, quizPassed, isHost, feedback }).current,
      ).toBe(current);
    },
  );

  it('the bar is 3 events', () => {
    expect(EVENTS_NEEDED).toBe(3);
  });
});

describe('feedbackStep', () => {
  const NOW = new Date('2026-12-23T20:00:00Z');
  const at = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
  const open = { answered: false, closesAt: at(5) };
  const closed = { answered: false, closesAt: at(-1) };
  const answered = { answered: true, closesAt: at(5) };
  const answeredLongAgo = { answered: true, closesAt: at(-90) };

  it('is none when nobody was asked', () => {
    expect(feedbackStep([], NOW)).toBe('none');
  });

  it('waits while an ask is open', () => {
    expect(feedbackStep([open], NOW)).toBe('waiting');
    expect(feedbackStep([closed, open], NOW)).toBe('waiting');
  });

  it('is done with any answer, for good', () => {
    expect(feedbackStep([answered], NOW)).toBe('done');
    expect(feedbackStep([answeredLongAgo], NOW)).toBe('done');
  });

  it('stays done when a later ask is open', () => {
    expect(feedbackStep([answered, open], NOW)).toBe('done');
    expect(feedbackStep([open, answeredLongAgo, closed], NOW)).toBe('done');
  });

  it('moves on after 14 days without an answer', () => {
    expect(feedbackStep([closed], NOW)).toBe('passed');
    // Closing exactly now is closed.
    expect(feedbackStep([{ answered: false, closesAt: NOW }], NOW)).toBe(
      'passed',
    );
  });
});

describe('feedbackOf, after feedback was deleted', () => {
  const STARTED = new Date('2026-12-20T00:00:00Z');
  const EVENT_AT = new Date('2026-12-23T03:00:00Z');
  const BEFORE = new Date('2027-12-23T02:00:00Z');
  const AFTER = new Date('2027-12-23T04:00:00Z');
  const cohosted = (dateTime = EVENT_AT.toISOString(), over = {}) => ({
    eventId: '900',
    title: 'Sample noodle night',
    dateTime,
    hostIds: ['111', '4242'],
    ...over,
  });
  const setup = (
    answer: 'yes' | 'absent' | null,
    hosted = [cohosted()],
    rows = 1,
  ) => {
    const { store } = memoryFeedbackStore(
      STARTED,
      rows === 0
        ? []
        : [
            {
              eventAt: EVENT_AT,
              answer,
              closesAt: new Date('2027-01-06T03:00:00Z'),
            },
          ],
    );
    const read = vi.fn(async (_id: string) => hosted);
    return {
      store,
      read,
      of: (now: Date) => feedbackOf(store, read, '111', now),
    };
  };

  it.each<[string, 'yes' | 'absent' | null, 'done' | 'passed']>([
    ['answered', 'yes', 'done'],
    ['answered "They didn\'t come"', 'absent', 'done'],
    ['never answered', null, 'passed'],
  ])(
    '%s: the step is the same before and after',
    async (_what, answer, step) => {
      const t = setup(answer);
      expect(await t.of(BEFORE)).toEqual({ step });
      expect(await t.store.purge(AFTER)).toBe(1);
      expect(await t.of(AFTER)).toEqual({ step });
      expect(
        canRequestOwnEvent({ attended: 3, quizPassed: true, feedback: step }),
      ).toBe(true);
    },
  );

  it('stays done with a new question open, and without the hosting record', async () => {
    const t = setup('yes', []);
    await t.store.purge(AFTER);
    expect(await t.of(AFTER)).toEqual({ step: 'done' });
    await t.store.add([
      {
        eventId: '901',
        eventTitle: 'Sample hike',
        eventAt: AFTER,
        aboutId: '111',
        askedId: '5151',
        closesAt: new Date(AFTER.getTime() + 86_400_000),
      },
    ]);
    expect(await t.of(AFTER)).toEqual({ step: 'done' });
    expect(t.read).not.toHaveBeenCalled();
  });

  it.each([
    ['hosted alone', cohosted(undefined, { hostIds: ['111'] })],
    ['a cancelled event', cohosted(undefined, { title: 'CANCELLED: Dinner' })],
    [
      'an event whose feedback would still be here',
      cohosted('2027-06-01T03:00:00.000Z'),
    ],
    [
      'an event from before anyone was asked',
      cohosted('2026-12-12T03:00:00.000Z'),
    ],
  ])('nobody was asked about %s', async (_what, hosted) => {
    const t = setup(null, [hosted], 0);
    expect(await t.of(AFTER)).toEqual({ step: 'none' });
  });

  it('counts an event up to 7 days before the start: leadership could ask about it', async () => {
    const t = setup(null, [cohosted('2026-12-13T00:00:00.000Z')], 0);
    expect(await t.of(AFTER)).toEqual({ step: 'passed' });
  });

  it('does not read the hosting record while nothing can have been deleted', async () => {
    const t = setup(null, [cohosted()], 0);
    expect(await t.of(new Date('2027-12-12T00:00:00Z'))).toEqual({
      step: 'none',
    });
    expect(t.read).not.toHaveBeenCalled();
  });

  it('rejects when the hosting record cannot be read: never "nobody was asked"', async () => {
    const t = setup(null, [], 0);
    t.read.mockRejectedValue(new Error('the event snapshot is not ready'));
    await expect(t.of(AFTER)).rejects.toThrow('not ready');
  });
});

describe('attendedCount', () => {
  const store = (
    overrides: Partial<AttendanceStore> = {},
  ): AttendanceStore => ({
    isReady: async () => true,
    memberEvents: async () => [event('1'), event('2')],
    ...overrides,
  });

  it('leaves out a cancelled event and counts an Open House', async () => {
    const memberEvents = vi.fn(async () => [
      event('1'),
      event('2', 'CANCELED: Hike'),
      event('3', '[Open House] Pickleball'),
    ]);
    await expect(attendedCount(store({ memberEvents }), '4242')).resolves.toBe(
      2,
    );
    expect(memberEvents).toHaveBeenCalledWith('4242');
  });

  it('rejects when the store rejects', async () => {
    const memberEvents = vi.fn().mockRejectedValue(new Error('db down'));
    await expect(
      attendedCount(store({ memberEvents }), '4242'),
    ).rejects.toThrow('db down');
  });

  it('rejects before the first full pull, when an empty list means nothing', async () => {
    await expect(
      attendedCount(
        store({ isReady: async () => false, memberEvents: async () => [] }),
        '4242',
      ),
    ).rejects.toThrow('not ready');
  });
});
