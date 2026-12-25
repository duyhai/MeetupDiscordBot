import { describe, expect, it } from 'vitest';

import {
  BUILD_UTC_HOUR,
  canStartMonthBuild,
  DueItem,
  dueTimeToday,
  isQuietHour,
  planDueWork,
  PREVIOUS_MONTH_LAST_DAILY_DAY,
  snapshotKey,
} from '../../../src/lib/reports/buildSchedule.js';
import { Period } from '../../../src/lib/reports/period.js';
import { ReportType } from '../../../src/lib/reports/types.js';

const SEPT: Period = { year: 2026, month: 9 };
const OCT: Period = { year: 2026, month: 10 };

function built(entries: [ReportType, Period, string][]): Map<string, Date> {
  return new Map(
    entries.map(([type, period, iso]) => [
      snapshotKey(type, period),
      new Date(iso),
    ]),
  );
}

function both(period: Period, iso: string): [ReportType, Period, string][] {
  return [
    ['hall_of_fame', period, iso],
    ['no_show', period, iso],
  ];
}

function plan(
  now: string,
  entries: [ReportType, Period, string][] = [],
): DueItem[] {
  return planDueWork({ now: new Date(now), builtAt: built(entries) });
}

const previousItems = (items: DueItem[]) =>
  items.filter(
    (item) =>
      item.kind === 'month' &&
      item.period.year === SEPT.year &&
      item.period.month === SEPT.month,
  );

describe('buildSchedule', () => {
  it('exposes the fixed constants and snapshot keys', () => {
    expect(BUILD_UTC_HOUR).toBe(16);
    expect(PREVIOUS_MONTH_LAST_DAILY_DAY).toBe(7);
    expect(snapshotKey('no_show', SEPT)).toBe('no_show:2026-09');
    expect(
      dueTimeToday(new Date('2026-10-05T23:59:59.999Z')).toISOString(),
    ).toBe('2026-10-05T16:00:00.000Z');
    expect(
      dueTimeToday(new Date('2026-10-05T00:00:00.000Z')).toISOString(),
    ).toBe('2026-10-05T16:00:00.000Z');
  });

  it('never starts 18:00–19:00 UTC', () => {
    // Everything due (nothing built) -- still nothing.
    expect(plan('2026-10-05T18:00:00.000Z', [])).toEqual([]);
    expect(plan('2026-10-05T18:59:59.999Z', [])).toEqual([]);
    expect(isQuietHour(new Date('2026-10-05T18:00:00.000Z'))).toBe(true);
    expect(isQuietHour(new Date('2026-10-05T18:59:59.999Z'))).toBe(true);
    expect(isQuietHour(new Date('2026-10-05T17:59:59.999Z'))).toBe(false);
    expect(isQuietHour(new Date('2026-10-05T19:00:00.000Z'))).toBe(false);
    // 19:00 plans normally again; the hour before is covered by the
    // sweep-lead rules tested below.
    expect(plan('2026-10-05T19:00:00.000Z', [])).not.toEqual([]);
  });

  it('a month may start in hour 17, before the sweep lead', () => {
    // Hour 17 is open now that the unlinked digest is gone; 17:45 is the
    // identity sweep's lead (tested below).
    expect(plan('2026-10-05T17:00:00.000Z', [])).toEqual([
      { kind: 'month', period: SEPT, reason: 'previous-daily' },
      { kind: 'month', period: OCT, reason: 'current' },
    ]);
    expect(canStartMonthBuild(new Date('2026-10-05T17:30:00.000Z'))).toBe(true);
  });

  it('17:44 can start a month and 17:45 cannot', () => {
    expect(canStartMonthBuild(new Date('2026-10-05T17:44:59.999Z'))).toBe(true);
    expect(canStartMonthBuild(new Date('2026-10-05T17:45:00.000Z'))).toBe(
      false,
    );
    expect(canStartMonthBuild(new Date('2026-10-05T18:30:00.000Z'))).toBe(
      false,
    );
    expect(canStartMonthBuild(new Date('2026-10-05T18:59:59.999Z'))).toBe(
      false,
    );
    expect(plan('2026-10-05T17:44:59.999Z', [])).toEqual([
      { kind: 'month', period: SEPT, reason: 'previous-daily' },
      { kind: 'month', period: OCT, reason: 'current' },
    ]);
    expect(plan('2026-10-05T17:45:00.000Z', [])).toEqual([]);
  });

  it('19:00 can start a month again', () => {
    expect(canStartMonthBuild(new Date('2026-10-05T19:00:00.000Z'))).toBe(true);
    expect(canStartMonthBuild(new Date('2026-10-05T23:59:59.999Z'))).toBe(true);
    expect(plan('2026-10-05T19:00:00.000Z', [])).toEqual([
      { kind: 'month', period: SEPT, reason: 'previous-daily' },
      { kind: 'month', period: OCT, reason: 'current' },
    ]);
  });

  it('nothing is due before 16:00 UTC', () => {
    expect(plan('2026-10-05T15:59:59.999Z', [])).toEqual([]);
    expect(plan('2026-10-05T00:00:00.000Z', [])).toEqual([]);
    expect(plan('2026-10-05T16:00:00.000Z', [])).not.toEqual([]);
  });

  it('previous month rebuilt daily from the 2nd to the 7th after 16:00 UTC', () => {
    expect(
      previousItems(
        plan(
          '2026-10-02T16:00:00.000Z',
          both(SEPT, '2026-10-01T17:00:00.000Z'),
        ),
      ),
    ).toEqual([{ kind: 'month', period: SEPT, reason: 'previous-daily' }]);
    expect(
      previousItems(
        plan(
          '2026-10-02T16:30:00.000Z',
          both(SEPT, '2026-10-02T16:05:00.000Z'),
        ),
      ),
    ).toEqual([]);
    expect(
      previousItems(
        plan(
          '2026-10-07T16:00:00.000Z',
          both(SEPT, '2026-10-06T16:10:00.000Z'),
        ),
      ),
    ).toEqual([{ kind: 'month', period: SEPT, reason: 'previous-daily' }]);
    expect(
      previousItems(
        plan(
          '2026-10-08T16:00:00.000Z',
          both(SEPT, '2026-10-07T16:10:00.000Z'),
        ),
      ),
    ).toEqual([]);
    // The 1st is the day of grace for late attendance: no rebuild at all,
    // not even a catch-up for a month with only an open build.
    expect(
      previousItems(
        plan(
          '2026-10-01T16:00:00.000Z',
          both(SEPT, '2026-09-30T16:10:00.000Z'),
        ),
      ),
    ).toEqual([]);
    expect(previousItems(plan('2026-10-01T23:59:59.999Z', []))).toEqual([]);
    // Either type stale is enough.
    expect(
      previousItems(
        plan('2026-10-03T16:30:00.000Z', [
          ['hall_of_fame', SEPT, '2026-10-03T16:05:00.000Z'],
          ['no_show', SEPT, '2026-10-02T16:05:00.000Z'],
        ]),
      ),
    ).toEqual([{ kind: 'month', period: SEPT, reason: 'previous-daily' }]);
    expect(
      previousItems(
        plan('2026-10-03T16:30:00.000Z', [
          ['hall_of_fame', SEPT, '2026-10-03T16:05:00.000Z'],
        ]),
      ),
    ).toEqual([{ kind: 'month', period: SEPT, reason: 'previous-daily' }]);
    expect(
      previousItems(
        plan('2026-10-03T16:30:00.000Z', [
          ['no_show', SEPT, '2026-10-03T16:05:00.000Z'],
        ]),
      ),
    ).toEqual([{ kind: 'month', period: SEPT, reason: 'previous-daily' }]);
  });

  it('the previous month catches up once when it has no finished build', () => {
    // Open build only (made before September ended in Pacific time).
    expect(
      previousItems(
        plan(
          '2026-10-16T16:00:00.000Z',
          both(SEPT, '2026-09-30T16:10:00.000Z'),
        ),
      ),
    ).toEqual([{ kind: 'month', period: SEPT, reason: 'previous-catch-up' }]);
    // Missing entirely.
    expect(previousItems(plan('2026-10-16T16:00:00.000Z', []))).toEqual([
      { kind: 'month', period: SEPT, reason: 'previous-catch-up' },
    ]);
    // Only one type finished.
    expect(
      previousItems(
        plan('2026-10-16T16:00:00.000Z', [
          ['hall_of_fame', SEPT, '2026-10-16T16:01:00.000Z'],
          ['no_show', SEPT, '2026-09-30T16:10:00.000Z'],
        ]),
      ),
    ).toEqual([{ kind: 'month', period: SEPT, reason: 'previous-catch-up' }]);
    // Finished build exists.
    expect(
      previousItems(
        plan(
          '2026-10-16T16:00:00.000Z',
          both(SEPT, '2026-10-16T16:01:00.000Z'),
        ),
      ),
    ).toEqual([]);
    // A build after the 7th that is still after the month ended is enough.
    expect(
      previousItems(
        plan(
          '2026-10-16T16:00:00.000Z',
          both(SEPT, '2026-10-07T16:10:00.000Z'),
        ),
      ),
    ).toEqual([]);
  });

  it('the catch-up boundary is the Pacific end of the month, not UTC', () => {
    // September ends at 2026-10-01T07:00Z (PDT, UTC-7).
    expect(
      previousItems(
        plan(
          '2026-10-16T16:00:00.000Z',
          both(SEPT, '2026-10-01T06:59:59.999Z'),
        ),
      ),
    ).toEqual([{ kind: 'month', period: SEPT, reason: 'previous-catch-up' }]);
    expect(
      previousItems(
        plan(
          '2026-10-16T16:00:00.000Z',
          both(SEPT, '2026-10-01T07:00:00.000Z'),
        ),
      ),
    ).toEqual([]);
    // October ends at 2026-11-01T07:00Z: still PDT; the DST change is on Nov 1.
    const nov = '2026-11-16T16:00:00.000Z';
    expect(plan(nov, both(OCT, '2026-11-01T06:59:59.999Z'))).toContainEqual({
      kind: 'month',
      period: OCT,
      reason: 'previous-catch-up',
    });
    expect(plan(nov, both(OCT, '2026-11-01T07:00:00.000Z'))).not.toContainEqual(
      expect.objectContaining({ period: OCT }),
    );
    // November ends at 2026-12-01T08:00Z (PST, UTC-8): after the DST change.
    const nov2025 = { year: 2025, month: 11 };
    expect(
      plan(
        '2025-12-16T16:00:00.000Z',
        both(nov2025, '2025-12-01T07:59:59.999Z'),
      ),
    ).toContainEqual({
      kind: 'month',
      period: nov2025,
      reason: 'previous-catch-up',
    });
    expect(
      plan(
        '2025-12-16T16:00:00.000Z',
        both(nov2025, '2025-12-01T08:00:00.000Z'),
      ),
    ).not.toContainEqual(expect.objectContaining({ period: nov2025 }));
  });

  it('current month due once per UTC day after 16:00', () => {
    const current = { kind: 'month', period: OCT, reason: 'current' };
    expect(
      plan('2026-10-05T16:00:00.000Z', both(OCT, '2026-10-04T16:10:00.000Z')),
    ).toContainEqual(current);
    expect(
      plan('2026-10-05T23:59:59.999Z', both(OCT, '2026-10-05T16:01:00.000Z')),
    ).not.toContainEqual(current);
    expect(
      plan('2026-10-06T16:00:00.000Z', both(OCT, '2026-10-05T16:01:00.000Z')),
    ).toContainEqual(current);
    // Missing either type is due.
    expect(
      plan('2026-10-05T16:30:00.000Z', [
        ['no_show', OCT, '2026-10-05T16:01:00.000Z'],
      ]),
    ).toContainEqual(current);
    expect(plan('2026-10-05T16:30:00.000Z', [])).toContainEqual(current);
  });

  it('pins periodOf (the Pacific month) as the current month, not the UTC month', () => {
    // 2026-10-01T16:00Z is 09:00 PDT on October 1st.
    const items = plan('2026-10-01T16:00:00.000Z', []);
    expect(items).toEqual([{ kind: 'month', period: OCT, reason: 'current' }]);
    // Late on the UTC 1st, Pacific is still the 1st: same plan.
    expect(plan('2026-10-01T23:59:59.999Z', [])).toEqual([
      { kind: 'month', period: OCT, reason: 'current' },
    ]);
    // 03:00Z on the UTC 1st is still September 30th in Pacific, and before
    // 16:00 UTC: nothing is planned.
    expect(plan('2026-10-01T03:00:00.000Z', [])).toEqual([]);
    // Early UTC 2nd is 17:00 PDT on the 1st (before 16:00 UTC: nothing).
    expect(plan('2026-10-02T00:00:00.000Z', [])).toEqual([]);
    // December 1st across the PST offset: still December in Pacific.
    expect(plan('2026-12-01T16:00:00.000Z', [])).toEqual([
      { kind: 'month', period: { year: 2026, month: 12 }, reason: 'current' },
    ]);
    // January's previous month is December of the prior year.
    expect(plan('2027-01-05T16:00:00.000Z', [])[0]).toEqual({
      kind: 'month',
      period: { year: 2026, month: 12 },
      reason: 'previous-daily',
    });
  });

  it('plans across the DST transitions without shifting the due time', () => {
    // US spring-forward (2026-03-08) and fall-back (2026-11-01): the due time
    // stays 16:00 UTC; only the Pacific wall clock moves.
    for (const day of [
      '2026-03-08',
      '2026-03-09',
      '2026-11-01',
      '2026-11-02',
    ]) {
      expect(plan(`${day}T15:59:59.999Z`, [])).toEqual([]);
      expect(plan(`${day}T16:00:00.000Z`, [])).toContainEqual({
        kind: 'month',
        period: { year: 2026, month: Number(day.slice(5, 7)) },
        reason: 'current',
      });
    }
  });

  it('items come in order: previous, current', () => {
    expect(plan('2026-10-03T16:00:00.000Z', [])).toEqual([
      { kind: 'month', period: SEPT, reason: 'previous-daily' },
      { kind: 'month', period: OCT, reason: 'current' },
    ]);
    expect(plan('2026-10-20T16:00:00.000Z', [])).toEqual([
      { kind: 'month', period: SEPT, reason: 'previous-catch-up' },
      { kind: 'month', period: OCT, reason: 'current' },
    ]);
  });
});

describe('what our own side changed', () => {
  const AUG: Period = { year: 2026, month: 8 };
  const planned = (
    now: string,
    builtAt: string,
    changed?: {
      decided?: Period[];
      previousMarks?: boolean;
      previousSources?: boolean;
    },
  ) =>
    planDueWork({
      now: new Date(now),
      builtAt: built([...both(SEPT, builtAt), ...both(OCT, builtAt)]),
      changed: changed && {
        decided: [],
        previousMarks: false,
        previousSources: false,
        ...changed,
      },
    }).map((item) => `${item.period.month} ${item.reason}`);

  it('last month is rebuilt once a day, from 16:00, when its marks changed', () => {
    const marks = { previousMarks: true };
    const yesterday = '2026-10-11T16:10:00Z';
    expect(planned('2026-10-12T16:00:00Z', yesterday)).toEqual(['10 current']);
    expect(planned('2026-10-12T15:59:00Z', yesterday, marks)).toEqual([]);
    expect(planned('2026-10-12T16:00:00Z', yesterday, marks)).toEqual([
      '9 previous-marks',
      '10 current',
    ]);
    // Built today already: tomorrow again.
    expect(
      planned('2026-10-12T20:00:00Z', '2026-10-12T16:05:00Z', marks),
    ).toEqual([]);
    // Days 2 to 7 build it anyway, once.
    expect(
      planned('2026-10-05T16:00:00Z', '2026-10-04T16:05:00Z', marks),
    ).toEqual(['9 previous-daily', '10 current']);
  });

  it('last month built the other way is due from 16:00, like changed marks', () => {
    const sources = { previousSources: true };
    const yesterday = '2026-10-11T16:10:00Z';
    expect(planned('2026-10-12T15:59:00Z', yesterday, sources)).toEqual([]);
    expect(
      planned('2026-10-12T16:00:00Z', yesterday, {
        ...sources,
        previousMarks: true,
      }),
    ).toEqual(['9 previous-sources', '10 current']);
    // Once a day at most, whatever the report then says.
    expect(
      planned('2026-10-12T16:30:00Z', '2026-10-12T16:05:00Z', sources),
    ).toEqual([]);
    expect(
      planned('2026-10-05T16:00:00Z', '2026-10-04T16:05:00Z', sources),
    ).toEqual(['9 previous-daily', '10 current']);
  });

  it('a decided month is due at any hour but the quiet one, and once', () => {
    const decided = { decided: [OCT, SEPT, AUG] };
    const builtToday = '2026-10-12T16:05:00Z';
    expect(planned('2026-10-13T03:00:00Z', builtToday, decided)).toEqual([
      '10 decision',
      '9 decision',
      '8 decision',
    ]);
    expect(planned('2026-10-13T16:00:00Z', builtToday, decided)).toEqual([
      '10 current',
      '9 decision',
      '8 decision',
    ]);
    for (const quiet of ['17:45', '18:00', '18:59']) {
      expect(planned(`2026-10-13T${quiet}:00Z`, builtToday, decided)).toEqual(
        [],
      );
    }
    expect(planned('2026-10-13T19:00:00Z', builtToday, decided)).toContain(
      '8 decision',
    );
  });
});
