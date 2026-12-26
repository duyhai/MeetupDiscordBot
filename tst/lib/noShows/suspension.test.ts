import { describe, expect, it, vi } from 'vitest';

import type { LiveSide } from '../../../src/lib/noShows/marks.js';
import { checkRows } from '../../../src/lib/noShows/suspension.js';
import { periodKey } from '../../../src/lib/reports/period.js';
import type { NoShowPayload } from '../../../src/lib/reports/types.js';
import { noShowCase, noShowPayload } from '../../web/routes/pageFakes.js';

const NOW = new Date('2026-11-20T20:00:00Z');
const member = (id: string) => ({
  id,
  name: `Sample ${id}`,
  memberUrl: `https://www.meetup.com/members/${id}/`,
});
const event = (id: string) => ({
  id,
  title: `Sample ${id}`,
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
  dateTime: '2026-09-13T19:00:00-07:00',
});
/** A month in which each person has no-shows at these events, by Meetup. */
const month = (cases: Record<string, string[]>): NoShowPayload =>
  noShowPayload({
    cases: Object.entries(cases).map(([id, events], i) =>
      noShowCase(i + 1, {
        member: member(id),
        classification: events.length > 1 ? 'suspension' : 'warning',
        counted: events.map((e) => ({ ...event(e), source: 'meetup' })),
      }),
    ),
    cleared: [],
    departed: [],
    differences: [],
    forgiven: [],
    siteRead: {
      eventIds: [...new Set(Object.values(cases).flat())],
      marks: 'x',
      allDecisions: 0,
      allForgiveness: 0,
    },
  });
/** On our site these people came to these events. */
const here = (...at: [string, string][]): LiveSide => ({
  since: new Date('2026-01-01T00:00:00Z'),
  marks: at.map(([eventId, memberId]) => ({
    eventId,
    memberId,
    answer: 'here',
  })),
  decisions: [],
  forgiveness: [],
});
const row = (rowNumber: number, memberId: string, day: string) => ({
  rowNumber,
  memberId,
  suspendedAt: new Date(`${day}T00:00:00Z`),
});
function setup(
  months: Record<string, NoShowPayload>,
  side: LiveSide | Error = here(),
  on = true,
  records: { memberId: string; suspendedAt: Date }[] = [],
) {
  const report = vi.fn(async (p: Parameters<typeof periodKey>[0]) =>
    Promise.resolve(months[periodKey(p)] as unknown),
  );
  const live = vi.fn(async (_ids: string[]) => {
    if (side instanceof Error) {
      throw side;
    }
    return Promise.resolve(side);
  });
  const onFile = vi.fn(async (_ids: string[]) => Promise.resolve(records));
  return {
    now: NOW,
    on: async () => Promise.resolve(on),
    report,
    live,
    onFile,
  };
}

const decided = (
  side: LiveSide,
  ...at: [string, string, boolean][]
): LiveSide => ({
  ...side,
  decisions: at.map(([eventId, memberId, counts], i) => ({
    eventId,
    memberId,
    counts,
    meetupSaid: 'no-show',
    siteSaid: 'here',
    by: '223456789012345678',
    at: NOW,
    version: i + 1,
  })),
});
const WAITS = { why: 'needs-answer' };
const FEW = { why: 'too-few', open: false };

const refusedRows = async (...args: Parameters<typeof checkRows>) =>
  (await checkRows(...args)).refused;

describe('rows of a suspension file that are refused', () => {
  const SEPT = { '2026-09': month({ 1001: ['1', '2'], 1002: ['1', '2'] }) };
  const oct3 = [row(2, '1001', '2026-10-03')];
  const refused = async (...args: Parameters<typeof setup>) =>
    Object.fromEntries(await refusedRows(oct3, setup(...args)));

  it('one waits for an answer: only that person, whatever later day is typed', async () => {
    const deps = setup(SEPT, here(['1', '1001']));
    const rows = [
      row(2, '1001', '2026-09-01'),
      row(3, '1001', '2026-10-31'),
      row(4, '1001', '2026-11-01'),
      row(5, '1001', '2026-12-01'),
      row(6, '1002', '2026-10-03'),
      row(7, '1003', '2026-10-03'),
    ];
    expect(await refusedRows(rows, deps)).toEqual(
      new Map([2, 3, 4, 5].map((n) => [n, WAITS])),
    );
    // Each month is read once, however many rows it has.
    expect(deps.report).toHaveBeenCalledTimes(3);
  });

  it('dated before the month of the case: from before it, so recorded', async () => {
    const deps = setup(SEPT, here(['1', '1001']));
    const rows = [row(2, '1001', '2026-08-31'), row(3, '1001', '2020-01-01')];
    expect(await refusedRows(rows, deps)).toEqual(new Map());
    const later = setup({ '2026-11': SEPT['2026-09'] }, here(['1', '1001']));
    expect(await refusedRows([row(2, '1001', '2026-10-31')], later)).toEqual(
      new Map(),
    );
  });

  it('they were there: too few count now', async () => {
    const side = here(['1', '1001']);
    expect(await refused(SEPT, decided(side, ['1', '1001', false]))).toEqual({
      2: FEW,
    });
  });

  it('they were there, and the other one waits: too few, and it says one is open', async () => {
    const side = here(['1', '1001'], ['2', '1001']);
    expect(await refused(SEPT, decided(side, ['1', '1001', false]))).toEqual({
      2: { why: 'too-few', open: true },
    });
  });

  it('counted, or two others count: recorded', async () => {
    const side = here(['1', '1001']);
    expect(await refused(SEPT, decided(side, ['1', '1001', true]))).toEqual({});
    const three = { '2026-09': month({ 1001: ['1', '2', '3'] }) };
    expect(await refused(three, side)).toEqual({});
    expect(await refused(three, decided(side, ['1', '1001', false]))).toEqual(
      {},
    );
  });

  it.each([
    ['waits', here(['1', '1001'])],
    ['too few', decided(here(['1', '1001']), ['1', '1001', false])],
  ])(
    '%s in one month, and another month stands: recorded, unless that one was used already',
    async (_what, side) => {
      const both = { ...SEPT, '2026-10': month({ 1001: ['4', '5'] }) };
      expect(await refused(both, side)).toEqual({});
      const usedAlready = [
        { memberId: '1001', suspendedAt: new Date('2026-10-01T00:00:00Z') },
      ];
      expect(await refused(both, side, true, usedAlready)).not.toEqual({});
    },
  );

  it('the newest case decides, not a later month that only warns', async () => {
    const months = { ...SEPT, '2026-11': month({ 1001: ['9'] }) };
    const rows = [row(2, '1001', '2026-12-01')];
    expect(await refusedRows(rows, setup(months, here(['1', '1001'])))).toEqual(
      new Map([[2, WAITS]]),
    );
    const newer = { ...SEPT, '2026-10': month({ 1001: ['4', '5'] }) };
    expect(await refusedRows(rows, setup(newer, here(['1', '1001'])))).toEqual(
      new Map(),
    );
  });

  it('on file already: left to the import, which says so', async () => {
    const [{ memberId, suspendedAt }] = oct3;
    const deps = setup(SEPT, here(['1', '1001']), true, [
      { memberId, suspendedAt },
    ]);
    const rows = [...oct3, row(3, '1001', '2026-10-04')];
    expect(await refusedRows(rows, deps)).toEqual(new Map([[3, WAITS]]));
    expect(deps.onFile).toHaveBeenCalledExactlyOnceWith(['1001']);
  });

  it('no report, or no case in one: nothing to ask', async () => {
    const deps = setup({}, here(['1', '1001']));
    const rows = [row(3, '1001', '2024-05-01'), ...oct3];
    expect(await refusedRows(rows, deps)).toEqual(new Map());
    expect(deps.live).not.toHaveBeenCalled();
  });

  it('off: nothing is read', async () => {
    const deps = setup(SEPT, here(['1', '1001']), false);
    expect(await refusedRows(oct3, deps)).toEqual(new Map());
    expect(deps.report).not.toHaveBeenCalled();
    expect(deps.onFile).not.toHaveBeenCalled();
  });

  it('marks that cannot be read: rejects, so nothing is recorded', async () => {
    await expect(
      refusedRows(oct3, setup(SEPT, new Error('down'))),
    ).rejects.toThrow('down');
  });
});

describe('two rows for one person in one file', () => {
  // September's case stands, October's waits for an answer.
  const months = {
    '2026-09': month({ 1001: ['1', '2'] }),
    '2026-10': month({ 1001: ['4', '5'] }),
  };
  const side = here(['4', '1001']);

  it.each([
    ['in order', ['2026-10-01', '2026-10-31']],
    ['the later one first', ['2026-10-31', '2026-10-01']],
  ])('the earlier one uses up the case that stands: %s', async (_o, days) => {
    const rows = days.map((day, i) => row(i + 2, '1001', day));
    const late = 2 + days.indexOf('2026-10-31');
    expect(await refusedRows(rows, setup(months, side))).toEqual(
      new Map([[late, WAITS]]),
    );
  });

  it('a refused one uses up nothing, and neither does another person', async () => {
    const waits = {
      '2026-09': month({ 1001: ['1', '2'], 1002: ['1', '2'] }),
      '2026-10': month({ 1001: ['4', '5'] }),
    };
    const rows = [
      row(2, '1002', '2026-09-30'),
      row(3, '1001', '2026-09-30'),
      row(4, '1001', '2026-10-31'),
    ];
    // Now September's waits, and October's stands.
    expect(await refusedRows(rows, setup(waits, here(['1', '1001'])))).toEqual(
      new Map([[3, WAITS]]),
    );
  });

  it('the same day twice: the second is left to the import', async () => {
    const rows = [row(2, '1001', '2026-10-01'), row(3, '1001', '2026-10-01')];
    expect(await refusedRows(rows, setup(months, side))).toEqual(new Map());
  });
});

describe('rows dated before the open case of their person', () => {
  const SEPT = { '2026-09': month({ 1001: ['1', '2'], 1002: ['9'] }) };
  const old = [row(2, '1001', '2026-08-31')];
  const before = async (
    rows: Parameters<typeof checkRows>[0],
    ...args: Parameters<typeof setup>
  ) => [...(await checkRows(rows, setup(...args))).beforeCase];

  it.each([
    ['waits', here(['1', '1001'])],
    ['stands', here()],
    ['has too few', decided(here(['1', '1001']), ['1', '1001', false])],
  ])('let through, and named: the case %s', async (_what, side) => {
    expect(await before(old, SEPT, side)).toEqual([2]);
  });

  it('only then: not with a warning, without a case, or dated in or after its month', async () => {
    const rows = [
      row(2, '1002', '2026-08-31'),
      row(3, '1003', '2026-08-31'),
      row(4, '1001', '2026-09-01'),
    ];
    expect(await before(rows, SEPT)).toEqual([]);
  });

  it('not when that case has its suspension, on file or in this file', async () => {
    const at = (day: string) => [
      { memberId: '1001', suspendedAt: new Date(`${day}T00:00:00Z`) },
    ];
    expect(await before(old, SEPT, here(), true, at('2026-10-01'))).toEqual([]);
    expect(await before(old, SEPT, here(), true, at('2026-08-01'))).toEqual([
      2,
    ]);
    // On file itself: nothing is recorded.
    expect(await before(old, SEPT, here(), true, at('2026-08-31'))).toEqual([]);
    const both = [...old, row(3, '1001', '2026-10-01')];
    expect(await before(both, SEPT)).toEqual([]);
    // Left out until the answer, so the case is still open.
    expect(await before(both, SEPT, here(['1', '1001']))).toEqual([2]);
  });

  it('off: none', async () => {
    expect(await before(old, SEPT, here(), false)).toEqual([]);
  });
});
