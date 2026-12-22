import { describe, expect, it } from 'vitest';

import {
  LeaderboardEvent,
  countsByMonth,
  eventsByHost,
  firstHostedDays,
} from '../../../src/lib/leaderboard/standings.js';
import {
  ALL_TIME,
  TopHostsFilter,
  topHosts,
} from '../../../src/lib/leaderboard/topHosts.js';

let seq = 0;
/** An event on a Pacific day (the store computes the day in SQL). */
const ev = (
  day: string,
  hostIds: string[],
  title = 'Board games',
): LeaderboardEvent => {
  seq += 1;
  return { id: String(seq), title, status: 'PAST', hostIds, day };
};

const rowsFor = (
  events: LeaderboardEvent[],
  filter: Partial<TopHostsFilter> = {},
  names: Record<string, string> = {},
) =>
  topHosts(
    {
      names: new Map(Object.entries(names)),
      byHost: eventsByHost(events),
      byMonth: countsByMonth(events),
      firstHosted: firstHostedDays(eventsByHost(events)),
    },
    { year: '2025', min: 1, newOnly: false, ...filter },
  );

describe('firstHostedDays', () => {
  it('is the earliest counted day of each host, whatever the order, skipping cancelled and Open House events', () => {
    const days = firstHostedDays(
      eventsByHost([
        ev('2024-03-01', ['1'], 'Hike (cancelled)'),
        ev('2024-04-01', ['1'], '[Open House] Drop in'),
        ev('2025-02-02', ['1', '2']),
        ev('2024-12-31', ['2']),
        ev('2025-05-05', ['3'], 'Picnic (canceled)'),
      ]),
    );
    expect(days).toEqual(
      new Map([
        ['1', '2025-02-02'],
        ['2', '2024-12-31'],
      ]),
    );
  });
});

describe('topHosts', () => {
  it('counts January 1 to December 31 only', () => {
    const events = [
      ev('2024-12-31', ['1']),
      ev('2025-01-01', ['1']),
      ev('2025-12-31', ['1']),
      ev('2026-01-01', ['1']),
    ];
    expect(rowsFor(events)).toEqual([
      {
        memberId: '1',
        events: 2,
        place: 1,
        firstHosted: '2024-12-31',
        isNew: false,
      },
    ]);
    expect(rowsFor(events, { year: '2024' })[0].events).toBe(1);
  });

  it('gives every co-host the event once, and leaves out cancelled and Open House events', () => {
    const rows = rowsFor([
      ev('2025-03-01', ['1', '2', '1']),
      ev('2025-04-01', ['1']),
      ev('2025-05-01', ['2'], 'Hike (cancelled)'),
      ev('2025-06-01', ['3'], '[Open House] Drop in'),
    ]);
    expect(rows.map((r) => [r.memberId, r.events])).toEqual([
      ['1', 2],
      ['2', 1],
    ]);
  });

  it('ties share a place, the next place is skipped, and ties go by name', () => {
    const rows = rowsFor(
      [
        ev('2025-03-01', ['1', '2']),
        ev('2025-03-02', ['1', '2']),
        ev('2025-03-03', ['3']),
      ],
      {},
      { '1': 'Zed', '2': 'Ada', '3': 'Bo' },
    );
    expect(rows.map((r) => [r.place, r.memberId])).toEqual([
      [1, '2'],
      [1, '1'],
      [3, '3'],
    ]);
  });

  it('the minimum is inclusive', () => {
    const events = [
      ev('2025-03-01', ['1', '2']),
      ev('2025-03-02', ['1', '2']),
      ev('2025-03-03', ['1']),
    ];
    const ids = (min: number) =>
      rowsFor(events, { min }).map((r) => r.memberId);
    expect(ids(2)).toEqual(['1', '2']);
    expect(ids(3)).toEqual(['1']);
    expect(ids(4)).toEqual([]);
  });

  it('a host is new in the year of their first counted event, not in later years', () => {
    const events = [
      ev('2024-06-01', ['1'], 'Hike (cancelled)'),
      ev('2025-06-01', ['1']),
      ev('2026-06-01', ['1']),
    ];
    expect(rowsFor(events, { year: '2025' })[0].isNew).toBe(true);
    expect(rowsFor(events, { year: '2026' })[0].isNew).toBe(false);
    expect(rowsFor(events, { year: '2026', newOnly: true })).toEqual([]);
  });

  it('newOnly lists first-time hosts by first event, newest first, then by name, with the minimum applied', () => {
    const events = [
      ev('2024-06-01', ['old']),
      ev('2025-01-05', ['a', 'old']),
      ev('2025-02-05', ['a']),
      ev('2025-03-05', ['c', 'b']),
      ev('2025-04-05', ['c', 'd']),
    ];
    const names = { a: 'Ann', b: 'Bea', c: 'Cy', d: 'Di', old: 'Olly' };
    const ids = (min: number) =>
      rowsFor(events, { min, newOnly: true }, names).map((r) => r.memberId);
    expect(ids(1)).toEqual(['d', 'b', 'c', 'a']);
    expect(ids(2)).toEqual(['c', 'a']);
  });

  it('all time counts every counted event, with nobody new and first-time hosts ignored', () => {
    const events = [
      ev('2024-06-01', ['1']),
      ev('2025-06-01', ['1', '2']),
      ev('2025-06-02', ['2'], 'Hike (cancelled)'),
      ev('2026-06-01', ['2', '3']),
    ];
    const rows = rowsFor(events, { year: ALL_TIME, newOnly: true });
    expect(
      rows.map((r) => [r.place, r.memberId, r.events, r.firstHosted, r.isNew]),
    ).toEqual([
      [1, '1', 2, '2024-06-01', false],
      [1, '2', 2, '2025-06-01', false],
      [3, '3', 1, '2026-06-01', false],
    ]);
    expect(rowsFor(events, { year: ALL_TIME, min: 2 })).toHaveLength(2);
  });
});
