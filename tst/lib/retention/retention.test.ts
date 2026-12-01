import { describe, expect, it, vi } from 'vitest';

import type { SnapshotRun } from '../../../src/lib/repositories/postgresSnapshotRepository.js';
import {
  CohortMonth,
  RetentionAggregates,
  addMonths,
  createRetentionLoader,
  dormancyMonths,
  headlines,
  hostRows,
  isMatured,
  ladder,
  lastMatured,
  monthsBetween,
  percent,
  sumCohorts,
  thirdEventFollowUp,
  yearRows,
} from '../../../src/lib/retention/retention.js';

const cohort = (
  month: string,
  over: Partial<CohortMonth> = {},
): CohortMonth => ({
  month,
  members: 10,
  second90: 6,
  third90: 4,
  yearOn: 3,
  reached2: 7,
  reached3: 5,
  reached4: 4,
  reached5: 3,
  reached6: 2,
  reached7: 1,
  reached20: 1,
  laterThird90: 3,
  laterTwo90: 1,
  ...over,
});

const view = (
  asOf: string,
  cohorts: CohortMonth[],
  years: RetentionAggregates['years'] = [],
  over: Partial<RetentionAggregates> = {},
) => ({
  asOf,
  cohorts,
  months: [],
  years,
  dormancy: [],
  hosts: [],
  hostsOutside: 0,
  ...over,
});

describe('months', () => {
  it('addMonths crosses years both ways', () => {
    expect(addMonths('2025-11', 3)).toBe('2026-02');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
    expect(addMonths('2026-03', -24)).toBe('2024-03');
    expect(addMonths('2026-12', 0)).toBe('2026-12');
  });

  it('monthsBetween is inclusive, and empty when the end is first', () => {
    expect(monthsBetween('2025-11', '2026-02')).toEqual([
      '2025-11',
      '2025-12',
      '2026-01',
      '2026-02',
    ]);
    expect(monthsBetween('2026-02', '2026-01')).toEqual([]);
  });
});

describe('matured months', () => {
  it('a month is matured only once its last day plus the window is before the as-of day', () => {
    // July's last day is the 31st; day 90 after it is October 29.
    expect(isMatured('2026-07', '2026-10-29', 90)).toBe(false);
    expect(isMatured('2026-07', '2026-10-30', 90)).toBe(true);
    // February in a leap year: Feb 29 + 90 is May 29.
    expect(isMatured('2024-02', '2024-05-29', 90)).toBe(false);
    expect(isMatured('2024-02', '2024-05-30', 90)).toBe(true);
    // A year: September 30, 2025 + 365 is September 30, 2026.
    expect(isMatured('2025-09', '2026-09-30', 365)).toBe(false);
    expect(isMatured('2025-09', '2026-10-01', 365)).toBe(true);
  });

  it('junk is never matured', () => {
    expect(isMatured('2026', '2026-10-30', 90)).toBe(false);
    expect(isMatured('2026-07', 'soon', 90)).toBe(false);
  });

  it('lastMatured walks back from the as-of month', () => {
    expect(lastMatured('2026-10-05', 90)).toBe('2026-06');
    expect(lastMatured('2026-10-30', 90)).toBe('2026-07');
    expect(lastMatured('2026-10-05', 365)).toBe('2025-09');
  });
});

describe('percent', () => {
  it('rounds to a whole number, and is undefined with nobody to count', () => {
    expect(percent({ count: 1, of: 3 })).toBe(33);
    expect(percent({ count: 7, of: 8 })).toBe(88);
    expect(percent({ count: 0, of: 5 })).toBe(0);
    expect(percent({ count: 0, of: 0 })).toBeUndefined();
  });
});

describe('sumCohorts', () => {
  it('adds the months in the range, ends included, and reads junk as zero', () => {
    const sums = sumCohorts(
      [
        cohort('2025-01'),
        cohort('2025-02', { members: 5 }),
        cohort('2025-03', { members: Number.NaN, second90: -4 }),
        cohort('2025-04'),
      ],
      '2025-02',
      '2025-03',
    );
    expect(sums.members).toBe(5);
    expect(sums.second90).toBe(6);
    expect(sums.third90).toBe(8);
  });
});

describe('headlines', () => {
  const months = monthsBetween('2023-01', '2026-10');

  it('each uses the latest 12 matured months and the 12 before', () => {
    const { third90, second90, yearOn } = headlines(
      view(
        '2026-10-05',
        months.map((m) =>
          // The months that have not matured would double the rate if counted.
          cohort(m, m > '2026-06' ? { third90: 10, second90: 10 } : {}),
        ),
      ),
    );
    expect(third90).toEqual({
      first: '2025-07',
      last: '2026-06',
      months: 12,
      rate: { count: 48, of: 120 },
      previousFirst: '2024-07',
      previousLast: '2025-06',
      previousMonths: 12,
      previous: { count: 48, of: 120 },
    });
    expect(second90.rate).toEqual({ count: 72, of: 120 });
    expect([yearOn.first, yearOn.last]).toEqual(['2024-10', '2025-09']);
    expect(yearOn.rate).toEqual({ count: 36, of: 120 });
    expect([yearOn.previousFirst, yearOn.previousLast]).toEqual([
      '2023-10',
      '2024-09',
    ]);
  });

  it('with nothing stored the rates count nobody, over no months', () => {
    const { third90 } = headlines(view('2026-10-05', []));
    expect(third90.rate).toEqual({ count: 0, of: 0 });
    expect(third90.previous).toEqual({ count: 0, of: 0 });
    expect([third90.months, third90.previousMonths]).toEqual([0, 0]);
  });

  it('a window the data only partly fills names the months it really covers', () => {
    // Data from March 2026; the 90-day window would be July 2025 to June 2026.
    const young = headlines(
      view(
        '2026-10-05',
        monthsBetween('2026-03', '2026-10').map((m) => cohort(m)),
      ),
    );
    expect(young.third90).toMatchObject({
      first: '2026-03',
      last: '2026-06',
      months: 4,
      rate: { count: 16, of: 40 },
      previousMonths: 0,
      previous: { count: 0, of: 0 },
    });
    // Nothing has had a year yet.
    expect(young.yearOn).toMatchObject({ months: 0, rate: { of: 0 } });
    // Data from January 2025: the earlier window is partly filled.
    const older = headlines(
      view(
        '2026-10-05',
        monthsBetween('2025-01', '2026-10').map((m) => cohort(m)),
      ),
    );
    expect(older.third90).toMatchObject({
      first: '2025-07',
      months: 12,
      previousFirst: '2025-01',
      previousLast: '2025-06',
      previousMonths: 6,
      previous: { count: 24, of: 60 },
    });
  });
});

describe('ladder', () => {
  it('each step is those who reached the next event, of those who reached this one', () => {
    const steps = ladder(sumCohorts([cohort('2025-01')], '2025-01', '2025-01'));
    expect(steps.map((s) => [s.events, s.rate.count, s.rate.of])).toEqual([
      ['1', 7, 10],
      ['2', 5, 7],
      ['3', 4, 5],
      ['4', 3, 4],
      ['5', 2, 3],
      // Members, like every other step: 2 reached a sixth, 1 a seventh.
      ['6', 1, 2],
    ]);
  });
});

describe('yearRows', () => {
  const rows = yearRows(
    view(
      '2026-10-05',
      [
        ...monthsBetween('2023-01', '2023-12').map((m) => cohort(m)),
        cohort('2025-05'),
        cohort('2026-08'),
      ],
      [
        { cohort: 2023, year: 2023, members: 120, five: 40, twenty: 6 },
        { cohort: 2023, year: 2024, members: 60, five: 30, twenty: 5 },
        { cohort: 2023, year: 2026, members: 30, five: 9, twenty: 0 },
        { cohort: 2025, year: 2025, members: 10, five: 2, twenty: 0 },
        // Junk: more members than the cohort, bands larger than the one
        // before. Each is cut to fit.
        { cohort: 2025, year: 2026, members: 14, five: 12, twenty: 13 },
      ],
    ),
  );

  it('one row per first-event year, oldest first, with the lifetime bands', () => {
    expect(rows.map((r) => [r.year, r.members])).toEqual([
      [2023, 120],
      [2025, 10],
      [2026, 10],
    ]);
    // Per month of 10: 7 reached a second event, 3 a fifth, 1 a twentieth.
    expect(rows[0].lifetime).toEqual({
      one: 36,
      twoToFour: 48,
      fiveToNineteen: 24,
      twentyPlus: 12,
    });
    rows.forEach((r) => {
      const { one, twoToFour, fiveToNineteen, twentyPlus } = r.lifetime;
      expect(one + twoToFour + fiveToNineteen + twentyPlus).toBe(r.members);
    });
    expect(rows[0].steps).toEqual([
      { count: 84, of: 120 },
      { count: 60, of: 84 },
      { count: 48, of: 60 },
    ]);
  });

  it('each calendar year from the first-event year to the as-of year, which is so far', () => {
    expect(rows[0].calendar).toEqual([
      { year: 2023, state: 'final', none: 0, active: 120, five: 40, twenty: 6 },
      { year: 2024, state: 'final', none: 60, active: 60, five: 30, twenty: 5 },
      // Nobody from 2023 attended in 2025: a real zero, not a gap.
      { year: 2025, state: 'final', none: 120, active: 0, five: 0, twenty: 0 },
      { year: 2026, state: 'so-far', none: 90, active: 30, five: 9, twenty: 0 },
    ]);
    expect(rows[2].calendar.map((c) => [c.year, c.state])).toEqual([
      [2026, 'so-far'],
    ]);
  });

  it('none and active add up to the cohort, and each band is inside the one before', () => {
    rows.forEach((r) =>
      r.calendar.forEach((c) => {
        expect(c.none + c.active).toBe(r.members);
        expect(c.five).toBeLessThanOrEqual(c.active);
        expect(c.twenty).toBeLessThanOrEqual(c.five);
      }),
    );
    // The junk row: 14 of 10 members, 12 with five, 13 with twenty.
    expect(rows[1].calendar[1]).toEqual({
      year: 2026,
      state: 'so-far',
      none: 0,
      active: 10,
      five: 10,
      twenty: 10,
    });
  });

  it('a year is still filling until its December has had 90 days', () => {
    expect(rows.map((r) => r.filling)).toEqual([false, false, true]);
    const early = yearRows(view('2026-03-31', [cohort('2025-05')]));
    expect(early[0].filling).toBe(true);
    const later = yearRows(view('2026-04-01', [cohort('2025-05')]));
    expect(later[0].filling).toBe(false);
  });
});

describe('dormancyMonths', () => {
  const dormancy = [
    { month: '2026-06', dormant: 5, returned: 1 },
    { month: '2026-08', dormant: 7, returned: 2 },
    { month: '2026-09', dormant: 9, returned: 3 },
    // The as-of month, and months not begun: last events whose 90th day is
    // still ahead.
    { month: '2026-10', dormant: 40, returned: 4 },
    { month: '2026-12', dormant: 60, returned: 0 },
  ];

  it('every month from the first to the last finished one, zero where there was none', () => {
    expect(
      dormancyMonths(view('2026-10-05', [], [], { dormancy }), '2026-05'),
    ).toEqual({
      months: ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09'],
      dormant: [0, 5, 0, 7, 9],
      returned: [0, 1, 0, 2, 3],
    });
  });

  it('the as-of month is left out even on its last day, and is in from the first of the next', () => {
    const on = (asOf: string) =>
      dormancyMonths(view(asOf, [], [], { dormancy }), '2026-09').months;
    expect(on('2026-10-31')).toEqual(['2026-09']);
    expect(on('2026-11-01')).toEqual(['2026-09', '2026-10']);
    // Nothing is finished yet.
    expect(on('2026-09-30')).toEqual([]);
  });
});

describe('hostRows', () => {
  const host = (cohort: number, hosts: number, medianDays: number | null) => ({
    cohort,
    hosts,
    hosted1: hosts - 3,
    hosted2to4: 2,
    hosted5to19: 1,
    hosted20: 0,
    medianDays,
  });
  const rows = hostRows(
    view(
      '2026-10-05',
      [
        cohort('2023-03'),
        cohort('2024-03'),
        cohort('2025-03'),
        cohort('2026-08'),
      ],
      [],
      { hosts: [host(2023, 5, 213.0625), host(2024, 4, 30), host(2026, 6, 0)] },
    ),
  );

  it('one row per first-event year, with the hosts as a share of the cohort', () => {
    expect(rows.map((r) => [r.year, r.hosts, r.filling])).toEqual([
      [2023, { count: 5, of: 10 }, false],
      [2024, { count: 4, of: 10 }, false],
      // A year with members and no host is a row of zeros.
      [2025, { count: 0, of: 10 }, false],
      [2026, { count: 6, of: 10 }, true],
    ]);
    expect(rows[0].hosted).toEqual({
      one: 2,
      twoToFour: 2,
      fiveToNineteen: 1,
      twentyPlus: 0,
    });
    expect(rows[2].hosted).toEqual({
      one: 0,
      twoToFour: 0,
      fiveToNineteen: 0,
      twentyPlus: 0,
    });
  });

  it('the median is in months to one decimal, and only with five hosts or more', () => {
    expect(rows.map((r) => r.medianMonths)).toEqual([
      7,
      undefined,
      undefined,
      0,
    ]);
    const one = (medianDays: number | null) =>
      hostRows(
        view('2026-10-05', [cohort('2023-03')], [], {
          hosts: [host(2023, 5, medianDays)],
        }),
      )[0].medianMonths;
    expect(one(100)).toBe(3.3);
    expect(one(null)).toBeUndefined();
    expect(one(Number.NaN)).toBeUndefined();
  });
});

describe('thirdEventFollowUp', () => {
  it('counts months from the given one whose members have all had 270 days', () => {
    // As of October 5, 2026: December 2025 is the last month with 270 days
    // behind it (December 31 + 270 is September 27).
    const followUp = thirdEventFollowUp(
      view('2026-10-05', [
        cohort('2025-09'),
        cohort('2025-10'),
        cohort('2025-12'),
        cohort('2026-01', { laterThird90: 99, laterTwo90: 99 }),
      ]),
      '2025-10',
    );
    expect([followUp.first, followUp.last]).toEqual(['2025-10', '2025-12']);
    // Each month: 6 came back within 90 days, 4 of them reached a third in
    // that time (3 back later) and 2 stopped at two (1 back later). The 4
    // who did not come back within 90 days are in neither group.
    expect(followUp.early).toEqual({ count: 6, of: 8 });
    expect(followUp.stopped).toEqual({ count: 2, of: 4 });
  });

  it('names the earliest month present when the range starts before the data', () => {
    const followUp = thirdEventFollowUp(
      view('2026-10-05', [cohort('2025-08'), cohort('2025-11')]),
      '2021-11',
    );
    expect([followUp.first, followUp.last]).toEqual(['2025-08', '2025-12']);
  });

  it('has no last month when nothing in the range has matured', () => {
    const late = thirdEventFollowUp(
      view('2026-10-05', [cohort('2026-03')]),
      '2026-02',
    );
    expect(late.last).toBeUndefined();
    expect(late.early).toEqual({ count: 0, of: 0 });
    // The data itself starts after the last matured month.
    const young = thirdEventFollowUp(
      view('2026-10-05', [cohort('2026-03')]),
      '2024-11',
    );
    expect(young.last).toBeUndefined();
  });
});

describe('createRetentionLoader', () => {
  const run = (id: number, finishedAt: string): SnapshotRun => ({
    id,
    trigger: 'job',
    kind: 'incremental',
    startedAt: new Date(finishedAt),
    finishedAt: new Date(finishedAt),
    listedAt: new Date(finishedAt),
    eventsListed: 0,
    eventsFetched: 0,
    rsvpsStored: 0,
    failed: 0,
    requests: 0,
    lastError: undefined,
  });

  function setup(ready = true) {
    const state = { run: run(1, '2026-10-05T16:00:00Z') };
    const aggregates = vi.fn(async (): Promise<RetentionAggregates> => ({
      cohorts: [cohort('2026-01')],
      months: [],
      years: [],
      dormancy: [],
      hosts: [],
      hostsOutside: 0,
    }));
    const loader = createRetentionLoader({
      store: async () => ({ aggregates }),
      snapshot: async () => ({
        hasFinishedFull: async () => ready,
        lastFinishedRun: async () => state.run,
      }),
      now: () => new Date('2027-01-01T00:00:00Z'),
    });
    return { state, aggregates, loader };
  }

  it('is not ready, and reads nothing, before the first full snapshot', async () => {
    const { aggregates, loader } = setup(false);
    expect(await loader.load()).toEqual({ ready: false });
    expect(aggregates).not.toHaveBeenCalled();
  });

  it("the as-of day is the run's Pacific day, not the clock's", async () => {
    const { state, loader } = setup();
    // 05:00 UTC on Oct 6 is still Oct 5 in Seattle.
    state.run = run(1, '2026-10-06T05:00:00Z');
    const data = await loader.load();
    expect(data).toMatchObject({
      ready: true,
      asOf: '2026-10-05',
      updatedAt: new Date('2026-10-06T05:00:00Z'),
    });
  });

  it('computes once per snapshot run, and again for the next run', async () => {
    const { state, aggregates, loader } = setup();
    await loader.load();
    await loader.load();
    expect(aggregates).toHaveBeenCalledTimes(1);
    state.run = run(2, '2026-10-06T16:00:00Z');
    await loader.load();
    expect(aggregates).toHaveBeenCalledTimes(2);
    // The same run id finishing again (a resumed run) is a new key too.
    state.run = run(2, '2026-10-06T18:00:00Z');
    await loader.load();
    expect(aggregates).toHaveBeenCalledTimes(3);
  });

  it('concurrent first reads share one query', async () => {
    const { aggregates, loader } = setup();
    const [a, b, c] = await Promise.all([
      loader.load(),
      loader.load(),
      loader.load(),
    ]);
    expect(aggregates).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('a read that saw an older run never replaces or rebuilds a newer one', async () => {
    const { state, aggregates, loader } = setup();
    const newer = run(2, '2026-10-06T16:00:00Z');
    const older = run(1, '2026-10-05T16:00:00Z');
    // Cached: the newer run. A late read still sees the older run.
    state.run = newer;
    const fresh = await loader.load();
    state.run = older;
    expect(await loader.load()).toBe(fresh);
    expect(aggregates).toHaveBeenCalledTimes(1);
    // The same finish time with a lower id is older too.
    state.run = run(1, '2026-10-06T16:00:00Z');
    expect(await loader.load()).toBe(fresh);
    expect(aggregates).toHaveBeenCalledTimes(1);
  });

  it('a read that saw an older run while a newer one is building waits for the newer', async () => {
    const { state, aggregates, loader } = setup();
    let release: (value: RetentionAggregates) => void = () => undefined;
    aggregates.mockImplementationOnce(
      () =>
        new Promise<RetentionAggregates>((resolve) => {
          release = resolve;
        }),
    );
    state.run = run(2, '2026-10-06T16:00:00Z');
    const building = loader.load();
    // Let the first load reach its query before the second starts.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    state.run = run(1, '2026-10-05T16:00:00Z');
    const late = loader.load();
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    release({
      cohorts: [cohort('2026-02')],
      months: [],
      years: [],
      dormancy: [],
      hosts: [],
      hostsOutside: 0,
    });
    const [a, b] = await Promise.all([building, late]);
    expect(aggregates).toHaveBeenCalledTimes(1);
    expect(b).toBe(a);
    expect(a).toMatchObject({ asOf: '2026-10-06' });
    // And the newer run is what stays cached.
    state.run = run(2, '2026-10-06T16:00:00Z');
    expect(await loader.load()).toBe(a);
    expect(aggregates).toHaveBeenCalledTimes(1);
  });

  it('a failed read is thrown and not kept: the next read tries again', async () => {
    const { aggregates, loader } = setup();
    aggregates.mockRejectedValueOnce(new Error('pool down'));
    await expect(loader.load()).rejects.toThrow('pool down');
    expect(await loader.load()).toMatchObject({ ready: true });
    expect(aggregates).toHaveBeenCalledTimes(2);
  });
});
