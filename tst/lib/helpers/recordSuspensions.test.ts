import { beforeEach, describe, expect, it } from 'vitest';

import {
  RecorderRepository,
  formatRecordSummary,
  recordCsvRows,
} from '../../../src/lib/helpers/recordSuspensions.js';
import { ParsedSuspensionRow } from '../../../src/lib/helpers/suspensionCsv.js';
import {
  InsertManyResult,
  SuspensionInsert,
  SuspensionRecord,
} from '../../../src/lib/repositories/types.js';

/** In-memory stand-in with Postgres's (member_id, suspended_at) uniqueness. */
class FakeSuspensionRepository implements RecorderRepository {
  records: SuspensionRecord[] = [];

  /** Members with an active ban: insertMany skips and reports them. */
  banned = new Set<string>();

  private nextId = 1;

  private exists(memberId: string, suspendedAt: Date): boolean {
    return this.records.some(
      (record) =>
        record.memberId === memberId &&
        record.suspendedAt.getTime() === suspendedAt.getTime(),
    );
  }

  async insert(
    insert: SuspensionInsert,
  ): Promise<SuspensionRecord | undefined> {
    if (this.exists(insert.memberId, insert.suspendedAt)) {
      return undefined;
    }
    const record = { ...insert, id: this.nextId, createdAt: new Date() };
    this.nextId += 1;
    this.records.push(record);
    return record;
  }

  async insertMany(inserts: SuspensionInsert[]): Promise<InsertManyResult> {
    const inserted: SuspensionRecord[] = [];
    for (const insert of inserts) {
      if (this.banned.has(insert.memberId)) {
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const record = await this.insert(insert);
      if (record) {
        inserted.push(record);
      }
    }
    const banned = [
      ...new Set(
        inserts.map((i) => i.memberId).filter((id) => this.banned.has(id)),
      ),
    ];
    return { inserted, banned };
  }

  async listByMemberId(memberId: string) {
    return this.records.filter((record) => record.memberId === memberId);
  }

  async countSuspensionsBefore(memberId: string, before: Date) {
    return this.records.filter(
      (record) =>
        record.memberId === memberId &&
        record.suspendedAt.getTime() < before.getTime(),
    ).length;
  }
}

const sept1 = new Date('2026-09-01T00:00:00Z');

function row(overrides: Partial<ParsedSuspensionRow>): ParsedSuspensionRow {
  return {
    memberId: '100',
    memberName: null,
    durationDays: 30,
    suspendedAt: sept1,
    notes: null,
    rowNumber: 2,
    ...overrides,
  };
}

describe('recordCsvRows', () => {
  let repo: FakeSuspensionRepository;

  beforeEach(() => {
    repo = new FakeSuspensionRepository();
  });

  it('leaves out a row that waits for an answer, says why, and records the rest', async () => {
    const outcome = await recordCsvRows(
      repo,
      [
        row({ memberId: '100', memberName: 'Sample Ana', rowNumber: 2 }),
        row({ memberId: '200', rowNumber: 3 }),
      ],
      new Map([
        ['100', 'Sample Ana'],
        ['200', 'Sample Bo'],
      ]),
      { refused: new Map([[2, { why: 'needs-answer' as const }]]) },
    );

    expect(repo.records.map((r) => r.memberId)).toEqual(['200']);
    expect(outcome.needsAnswer).toEqual([
      { memberId: '100', memberName: 'Sample Ana', rowNumber: 2 },
    ]);
    const { result, body } = formatRecordSummary(outcome);
    expect(result).toBe(
      'Recorded 1 suspension(s) (1 refused: a no-show needs an answer first).',
    );
    expect(body).toContain(
      'Refused — our site and Meetup disagree about a no-show this suspension depends on. ' +
        'The Leadership Team needs to answer that first, under "Marks that differ" on the ' +
        "month's no-show workspace page. Then upload the row again (1):\n" +
        '- 100 (Sample Ana) [row 2]',
    );
  });

  it('leaves out a row with too few no-shows left, in its own words', async () => {
    const outcome = await recordCsvRows(
      repo,
      [
        row({ memberId: '100', memberName: 'Sample Ana', rowNumber: 2 }),
        row({ memberId: '200', memberName: 'Sample Bo', rowNumber: 3 }),
      ],
      new Map(),
      {
        refused: new Map([
          [2, { why: 'too-few' as const, open: false }],
          [3, { why: 'too-few' as const, open: true }],
        ]),
      },
    );

    expect(repo.records).toEqual([]);
    const { result, body } = formatRecordSummary(outcome);
    expect(result).toBe(
      'Recorded 0 suspension(s) (2 refused: too few no-shows count now).',
    );
    expect(body).toContain(
      'Refused — too few no-shows count now for a suspension: one was forgiven, decided or changed since the report (2):\n' +
        '- 100 (Sample Ana) [row 2]\n' +
        '- 200 (Sample Bo) [row 3] — another one still waits for an answer; even if it counts, that is too few',
    );
    expect(body).not.toContain('upload the row again');
  });

  it('names a recorded row dated before the open case, and none that was not recorded', async () => {
    repo.banned.add('300');
    const early = new Date('2025-10-02T00:00:00Z');
    const outcome = await recordCsvRows(
      repo,
      [
        row({
          memberId: '100',
          memberName: 'Sample Ana',
          rowNumber: 2,
          suspendedAt: early,
        }),
        row({ memberId: '300', rowNumber: 3, suspendedAt: early }),
      ],
      new Map([['100', 'Sample Ana']]),
      { beforeCase: new Set([2, 3]) },
    );

    expect(repo.records.map((r) => r.memberId)).toEqual(['100']);
    const { result, body } = formatRecordSummary(outcome);
    expect(result).toContain('1 dated before their open case: check the date');
    expect(body).toContain(
      'Recorded, but dated before their open case: check the date (1):\n' +
        '- 100 (Sample Ana): 2025-10-02 [row 2]',
    );
  });

  it('records rows for members no longer in the group, flagging them', async () => {
    const outcome = await recordCsvRows(
      repo,
      [
        row({ memberId: '100', rowNumber: 2 }),
        row({ memberId: '999', memberName: 'Departed', rowNumber: 3 }),
      ],
      new Map([['100', 'Alice']]),
    );

    expect(outcome.recorded.map((r) => r.memberId)).toEqual(['100', '999']);
    expect(repo.records.map((r) => r.memberId)).toEqual(['100', '999']);
    expect(outcome.notInGroup).toEqual([
      expect.objectContaining({ memberId: '999', rowNumber: 3 }),
    ]);
  });

  it('flags a duration that differs from 30 days doubled per earlier suspension', async () => {
    await repo.insert(
      row({ memberId: '100', suspendedAt: new Date('2026-03-01T00:00:00Z') }),
    );

    const outcome = await recordCsvRows(
      repo,
      [
        row({ memberId: '100', durationDays: 30, rowNumber: 2 }), // expected 60
        row({ memberId: '200', durationDays: 30, rowNumber: 3 }), // matches
      ],
      new Map([
        ['100', 'Alice'],
        ['200', 'Bob'],
      ]),
    );

    expect(outcome.recorded.map((r) => r.memberId)).toEqual(['100', '200']);
    expect(outcome.durationMismatches).toEqual([
      expect.objectContaining({
        memberId: '100',
        rowNumber: 2,
        durationDays: 30,
        expectedDays: 60,
        priorCount: 1,
      }),
    ]);
  });

  it('counts earlier rows from the same file as prior suspensions', async () => {
    const outcome = await recordCsvRows(
      repo,
      [
        // Out of date order on purpose: the later row still doubles.
        row({
          memberId: '100',
          durationDays: 60,
          suspendedAt: new Date('2026-09-01T00:00:00Z'),
          rowNumber: 2,
        }),
        row({
          memberId: '100',
          durationDays: 30,
          suspendedAt: new Date('2026-03-01T00:00:00Z'),
          rowNumber: 3,
        }),
      ],
      new Map([['100', 'Alice']]),
    );

    expect(outcome.recorded).toHaveLength(2);
    expect(outcome.durationMismatches).toEqual([]);
  });

  it('reports rows already on file, and repeats within the file, as duplicates', async () => {
    await repo.insert(row({ memberId: '100', suspendedAt: sept1 }));
    const oct1 = new Date('2026-10-01T00:00:00Z');

    const outcome = await recordCsvRows(
      repo,
      [
        row({ memberId: '100', suspendedAt: sept1, rowNumber: 2 }), // on file
        row({ memberId: '200', suspendedAt: oct1, rowNumber: 3 }), // new
        row({ memberId: '200', suspendedAt: oct1, rowNumber: 4 }), // repeat
      ],
      new Map([
        ['100', 'Alice'],
        ['200', 'Bob'],
      ]),
    );

    expect(outcome.recorded.map((r) => r.rowNumber)).toEqual([3]);
    expect(outcome.duplicates.map((r) => r.rowNumber)).toEqual([2, 4]);
  });

  it('flags a row on file with a different duration, naming the record to void', async () => {
    const existing = await repo.insert(
      row({ memberId: '100', suspendedAt: sept1, durationDays: 30 }),
    );

    const outcome = await recordCsvRows(
      repo,
      [row({ memberId: '100', suspendedAt: sept1, durationDays: 60 })],
      new Map([['100', 'Alice']]),
    );

    expect(outcome.duplicates).toEqual([
      expect.objectContaining({
        memberId: '100',
        durationDays: 60,
        existing: { id: existing?.id, durationDays: 30 },
      }),
    ]);
    const summary = formatRecordSummary(outcome);
    expect(summary.body).toContain(
      `on file #${existing?.id} has 30 days, this row has 60`,
    );
    expect(summary.body).toContain(
      `void #${existing?.id} and re-import to correct`,
    );
    expect(summary.content).toContain('1 differ from the record on file');
    // Not the policy check: that one is only for rows actually recorded.
    expect(outcome.durationMismatches).toEqual([]);
  });

  it('points a repeat within the file at the row it repeats, not at a record to void and re-import', async () => {
    // Re-importing the same file would record row 2 again, so "void and
    // re-import" would send the moderator in a circle.
    const outcome = await recordCsvRows(
      repo,
      [
        row({ memberId: '100', durationDays: 30, rowNumber: 2 }),
        row({ memberId: '100', durationDays: 60, rowNumber: 5 }),
      ],
      new Map([['100', 'Alice']]),
    );

    const recordedId = repo.records[0].id;
    expect(outcome.duplicates).toEqual([
      expect.objectContaining({
        rowNumber: 5,
        repeatsRow: { rowNumber: 2, id: recordedId, durationDays: 30 },
      }),
    ]);
    expect(outcome.duplicates[0].existing).toBeUndefined();

    const summary = formatRecordSummary(outcome);
    expect(summary.body).toContain(
      `same member and date as row 2, recorded as #${recordedId} with 30 days; this row has 60`,
    );
    expect(summary.body).toContain(
      `if this row is right, void #${recordedId} and upload a CSV with just this row`,
    );
    expect(summary.content).not.toContain('differ from the record on file');
    expect(summary.content).toContain('1 repeat another row in the file');
  });

  it('notes a matching repeat within the file without asking for a fix', async () => {
    const outcome = await recordCsvRows(
      repo,
      [row({ rowNumber: 2 }), row({ rowNumber: 3 })],
      new Map([['100', 'Alice']]),
    );

    const summary = formatRecordSummary(outcome);
    expect(summary.body).toContain('same member and date as row 2');
    expect(summary.body).not.toContain('void #');
  });

  it('leaves a matching duplicate unflagged', async () => {
    await repo.insert(row({ memberId: '100', suspendedAt: sept1 }));

    const outcome = await recordCsvRows(
      repo,
      [row({ memberId: '100', suspendedAt: sept1 })],
      new Map([['100', 'Alice']]),
    );

    const summary = formatRecordSummary(outcome);
    expect(summary.body).not.toContain('void #');
    expect(summary.content).not.toContain('differ');
  });

  it('fills a missing name from the group lookup', async () => {
    const outcome = await recordCsvRows(
      repo,
      [row({ memberId: '100', memberName: null })],
      new Map([['100', 'Alice']]),
    );

    expect(outcome.recorded[0].memberName).toBe('Alice');
  });
});

describe('formatRecordSummary', () => {
  const alice = {
    id: 1,
    memberId: '100',
    memberName: 'Alice',
    suspendedAt: sept1,
    durationDays: 30,
    notes: null,
    rowNumber: 2,
  };

  it('counts each outcome and lists every flagged row', () => {
    const summary = formatRecordSummary({
      recorded: [
        alice,
        { ...alice, id: 2, memberId: '999', memberName: null, rowNumber: 7 },
      ],
      duplicates: [
        {
          memberId: '200',
          memberName: 'Bob',
          suspendedAt: sept1,
          rowNumber: 4,
          durationDays: 30,
        },
      ],
      notInGroup: [{ memberId: '999', memberName: null, rowNumber: 7 }],
      durationMismatches: [{ ...alice, expectedDays: 60, priorCount: 1 }],
      banned: [],
      needsAnswer: [],
      tooFew: [],
      beforeCase: [],
      overlapping: [],
    });

    expect(summary.content).toBe(
      'Recorded 2 suspension(s) (1 already on file, 1 not a current member, 1 duration to check). Details in the attachment.',
    );
    expect(summary.body).toContain('100 (Alice): 30 days from 2026-09-01');
    expect(summary.body).toContain(
      '100 (Alice): 30 days recorded, 60 expected (prior suspensions 1) [row 2]',
    );
    expect(summary.body).toContain('200 (Bob): 2026-09-01 [row 4]');
    expect(summary.body).toContain('Recorded, but not a current member');
    expect(summary.body).toContain('999 [row 7]');
  });

  it('formats dates in UTC, never the previous day', () => {
    // A UTC-midnight date formatted in Pacific local time reads Aug 31.
    const summary = formatRecordSummary({
      recorded: [alice],
      duplicates: [],
      notInGroup: [],
      durationMismatches: [],
      banned: [],
      needsAnswer: [],
      tooFew: [],
      beforeCase: [],
      overlapping: [],
    });

    expect(summary.body).toContain('2026-09-01');
    expect(summary.body).not.toContain('2026-08-31');
  });
});

describe('an active ban (M5: Hai, 2026-10-22)', () => {
  let repo: FakeSuspensionRepository;

  beforeEach(() => {
    repo = new FakeSuspensionRepository();
  });

  it('refuses every row of a banned member and records the rest of the file', async () => {
    repo.banned.add('300');
    const outcome = await recordCsvRows(
      repo,
      [
        row({ memberId: '100', rowNumber: 2 }),
        row({ memberId: '300', memberName: 'Banned Name', rowNumber: 3 }),
        row({ memberId: '200', rowNumber: 4 }),
        row({
          memberId: '300',
          suspendedAt: new Date('2026-10-01T00:00:00Z'),
          rowNumber: 5,
        }),
      ],
      new Map([['100', 'Alice']]),
    );
    expect(outcome.recorded.map((r) => r.memberId)).toEqual(['100', '200']);
    expect(repo.records.map((r) => r.memberId)).toEqual(['100', '200']);
    expect(outcome.banned).toEqual([
      { memberId: '300', memberName: 'Banned Name', rowNumber: 3 },
      { memberId: '300', memberName: null, rowNumber: 5 },
    ]);
    // A refused row is no duplicate, no departed member, no duration to check.
    expect(outcome.duplicates).toEqual([]);
    expect(outcome.notInGroup.map((m) => m.memberId)).toEqual(['200']);
    expect(outcome.durationMismatches.map((m) => m.memberId)).not.toContain(
      '300',
    );
  });

  it('the reply counts the refusals and the attachment names each id with fixed wording, never the name', async () => {
    repo.banned.add('300');
    const outcome = await recordCsvRows(
      repo,
      [
        row({ memberId: '100', rowNumber: 2 }),
        row({ memberId: '300', memberName: 'Banned Name', rowNumber: 3 }),
      ],
      new Map([
        ['100', 'Alice'],
        ['300', 'Banned Name'],
      ]),
    );
    const summary = formatRecordSummary(outcome);
    expect(summary.result).toBe(
      'Recorded 1 suspension(s) (1 refused: member is banned).',
    );
    expect(summary.content).toBe(
      'Recorded 1 suspension(s) (1 refused: member is banned). Details in the attachment.',
    );
    expect(summary.body).toContain(
      'Refused — the member has an active ban (1):\n- member 300 is banned [row 3]',
    );
    expect(summary.body).not.toContain('Banned Name');
  });

  it('with no ban, the summary is exactly what it was', async () => {
    const outcome = await recordCsvRows(
      repo,
      [row({ memberId: '100', rowNumber: 2 })],
      new Map([['100', 'Alice']]),
    );
    expect(outcome.banned).toEqual([]);
    const summary = formatRecordSummary(outcome);
    expect(summary.content).toBe(
      'Recorded 1 suspension(s). Details in the attachment.',
    );
    expect(summary.body).toBe(
      'Recorded (1):\n- 100 (Alice): 30 days from 2026-09-01 [row 2]',
    );
  });
});
