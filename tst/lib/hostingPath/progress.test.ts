import { describe, expect, it, vi } from 'vitest';

import {
  AttendanceStore,
  EVENTS_NEEDED,
  attendedCount,
  pathProgress,
} from '../../../src/lib/hostingPath/progress.js';

const event = (id: string, title = 'Board games') => ({
  id,
  title,
  dateTime: '2026-08-01T19:00:00-07:00',
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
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

  it('the bar is 3 events', () => {
    expect(EVENTS_NEEDED).toBe(3);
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
