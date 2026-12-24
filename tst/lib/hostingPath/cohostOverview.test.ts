import { describe, expect, it } from 'vitest';

import {
  OverviewEvent,
  OverviewRow,
  StepGroup,
  listOf,
  listsOf,
  peopleAtSteps,
} from '../../../src/lib/hostingPath/cohostOverview.js';

const NOW = new Date('2026-10-05T16:15:00Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(NOW.getTime() + ms);

let nextId = 0;
const event = (
  startsIn: number,
  over: Partial<OverviewEvent> = {},
): OverviewEvent => ({
  id: '1',
  title: 'Sample hike',
  dateTime: at(startsIn).toISOString(),
  eventUrl: '',
  type: 'other' as OverviewEvent['type'],
  hosts: [],
  counted: true,
  gone: false,
  ...over,
});
const row = (over: Partial<OverviewRow> = {}): OverviewRow => {
  nextId += 1;
  return {
    id: String(nextId),
    status: 'pending',
    leaving: null,
    createdAt: at(-2 * DAY),
    updatedAt: at(-2 * DAY),
    event: event(10 * DAY),
    ...over,
  };
};
const idsOf = (rows: OverviewRow[]) => rows.map((r) => r.id);

describe('listOf', () => {
  it('a waiting request is open until a day before its event, as on its own page', () => {
    expect(listOf(row({ event: event(DAY) }), NOW)).toBe('open');
    expect(listOf(row({ event: event(DAY - 1) }), NOW)).toBe('closed');
    expect(listOf(row({ event: event(-DAY) }), NOW)).toBe('closed');
  });

  it('a waiting request for a cancelled, deleted or uncounted event is closed', () => {
    expect(listOf(row({ event: event(9 * DAY, { gone: true }) }), NOW)).toBe(
      'closed',
    );
    expect(
      listOf(row({ event: event(9 * DAY, { counted: false }) }), NOW),
    ).toBe('closed');
  });

  it('an event the bot has not read is never taken for a closed one', () => {
    expect(listOf(row({ event: undefined }), NOW)).toBe('open');
    expect(listOf(row({ event: undefined, status: 'needs_hand' }), NOW)).toBe(
      'open',
    );
  });

  it('an unfinished change is open until the event starts or is cancelled', () => {
    for (const status of ['needs_hand', 'accepting', 'removing'] as const) {
      expect(listOf(row({ status, event: event(HOUR) }), NOW)).toBe('open');
      expect(listOf(row({ status, event: event(0) }), NOW)).toBe('closed');
      expect(
        listOf(row({ status, event: event(DAY, { gone: true }) }), NOW),
      ).toBe('closed');
    }
  });

  it('accepted stays accepted; every ended status is closed', () => {
    expect(listOf(row({ status: 'accepted', event: event(-DAY) }), NOW)).toBe(
      'accepted',
    );
    for (const status of [
      'declined',
      'withdrawn',
      'lapsed',
      'stepped_down',
      'removed',
    ] as const) {
      expect(listOf(row({ status }), NOW)).toBe('closed');
    }
  });
});

describe('listsOf: the open list, most urgent first', () => {
  it('unfinished changes, then waiting, then ones being changed right now', () => {
    const waiting = row({ createdAt: at(-30 * DAY) });
    const changing = row({
      status: 'accepting',
      createdAt: at(-40 * DAY),
      updatedAt: at(-1000),
    });
    const hand = row({ status: 'needs_hand', createdAt: at(-HOUR) });
    const stuck = row({
      status: 'removing',
      createdAt: at(-2 * HOUR),
      updatedAt: at(-2 * HOUR),
    });
    expect(idsOf(listsOf([waiting, changing, hand, stuck], NOW).open)).toEqual(
      idsOf([stuck, hand, waiting, changing]),
    );
  });

  it('the longest waiting first', () => {
    const young = row({ createdAt: at(-DAY) });
    const old = row({ createdAt: at(-3 * DAY) });
    expect(idsOf(listsOf([young, old], NOW).open)).toEqual(idsOf([old, young]));
  });

  it('a tie: the sooner event, an unread event last, then the older request', () => {
    const createdAt = at(-DAY);
    const unknown = row({ createdAt, event: undefined });
    const late = row({ createdAt, event: event(9 * DAY) });
    const first = row({ id: '9', createdAt, event: event(5 * DAY) });
    const second = row({ id: '10', createdAt, event: event(5 * DAY) });
    expect(idsOf(listsOf([unknown, late, second, first], NOW).open)).toEqual(
      idsOf([first, second, late, unknown]),
    );
  });
});

describe('listsOf: accepted and closed', () => {
  it('accepted: coming events soonest first, then past and cancelled ones, latest first', () => {
    const status = 'accepted' as const;
    const soon = row({ status, event: event(DAY) });
    const later = row({ status, event: event(5 * DAY) });
    const past = row({ status, event: event(-DAY) });
    const longPast = row({ status, event: event(-9 * DAY) });
    const cancelled = row({ status, event: event(2 * DAY, { gone: true }) });
    expect(
      idsOf(listsOf([longPast, cancelled, later, past, soon], NOW).accepted),
    ).toEqual(idsOf([soon, later, cancelled, past, longPast]));
  });

  it('closed: the last changed first', () => {
    const a = row({ status: 'withdrawn', updatedAt: at(-3 * DAY) });
    const b = row({ status: 'declined', updatedAt: at(-DAY) });
    expect(idsOf(listsOf([a, b], NOW).closed)).toEqual(idsOf([b, a]));
  });

  it('every request is in exactly one list', () => {
    const rows = [
      row(),
      row({ status: 'accepted' }),
      row({ status: 'withdrawn' }),
      row({ event: event(-DAY) }),
    ];
    const lists = listsOf(rows, NOW);
    expect(
      idsOf([...lists.open, ...lists.accepted, ...lists.closed]).sort(),
    ).toEqual(idsOf(rows).sort());
  });
});

describe('peopleAtSteps', () => {
  const group = (over: Partial<StepGroup>): StepGroup => ({
    attended: 3,
    quizPassed: true,
    isHost: false,
    feedback: 'none',
    people: 1,
    ...over,
  });

  it('puts each group where the hosting path puts one person', () => {
    expect(
      peopleAtSteps([
        group({ attended: 1, quizPassed: false, people: 5 }),
        group({ attended: 2, quizPassed: true, people: 1 }),
        group({ quizPassed: false, people: 4 }),
        group({ people: 3 }),
        group({ feedback: 'waiting', isHost: true, people: 2 }),
        group({ feedback: 'done', isHost: true, people: 7 }),
        group({ feedback: 'passed', isHost: true, people: 1 }),
      ]),
    ).toEqual({ attend: 6, quiz: 4, cohost: 3, feedback: 2, request: 8 });
  });

  it('nobody anywhere is five zeros', () => {
    expect(peopleAtSteps([])).toEqual({
      attend: 0,
      quiz: 0,
      cohost: 0,
      feedback: 0,
      request: 0,
    });
  });
});
