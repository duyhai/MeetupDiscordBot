import { describe, expect, it, vi } from 'vitest';

import type { LiveSide } from '../../../src/lib/noShows/marks.js';
import { rowsNeedingAnswer } from '../../../src/lib/noShows/suspension.js';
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
  return { now: NOW, on: async () => Promise.resolve(on), report, live };
}

describe('rows of a suspension file that wait for an answer', () => {
  const SEPT = { '2026-09': month({ 1001: ['1', '2'], 1002: ['1', '2'] }) };

  it('only the person whose suspension depends on one, dated that month or the next', async () => {
    const deps = setup(SEPT, here(['1', '1001']));
    const rows = [
      row(2, '1001', '2026-09-20'),
      row(3, '1001', '2026-10-31'),
      row(4, '1001', '2026-11-01'),
      row(5, '1002', '2026-10-03'),
      row(6, '1003', '2026-10-03'),
    ];
    expect(await rowsNeedingAnswer(rows, deps)).toEqual(new Set([2, 3]));
    // Each month is read once, however many rows it has.
    expect(deps.report).toHaveBeenCalledTimes(3);
  });

  it('two others count, or another month has a case without it: recorded', async () => {
    const rows = [row(2, '1001', '2026-10-03')];
    const three = { '2026-09': month({ 1001: ['1', '2', '3'] }) };
    expect(
      await rowsNeedingAnswer(rows, setup(three, here(['1', '1001']))),
    ).toEqual(new Set());
    const both = {
      ...SEPT,
      '2026-10': month({ 1001: ['4', '5'] }),
    };
    expect(
      await rowsNeedingAnswer(rows, setup(both, here(['1', '1001']))),
    ).toEqual(new Set());
  });

  it('older than the first workspace month, or no report: nothing to ask', async () => {
    const deps = setup({}, here(['1', '1001']));
    const rows = [row(2, '1001', '2024-05-01'), row(3, '1001', '2026-10-01')];
    expect(await rowsNeedingAnswer(rows, deps)).toEqual(new Set());
    expect(deps.live).not.toHaveBeenCalled();
  });

  it('off: nothing is read', async () => {
    const deps = setup(SEPT, here(['1', '1001']), false);
    const rows = [row(2, '1001', '2026-10-03')];
    expect(await rowsNeedingAnswer(rows, deps)).toEqual(new Set());
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('marks that cannot be read: rejects, so nothing is recorded', async () => {
    await expect(
      rowsNeedingAnswer(
        [row(2, '1001', '2026-10-03')],
        setup(SEPT, new Error('down')),
      ),
    ).rejects.toThrow('down');
  });
});
