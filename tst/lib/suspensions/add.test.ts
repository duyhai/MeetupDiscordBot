import { Mock, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';

import { RecorderRepository } from '../../../src/lib/helpers/recordSuspensions.js';
import { parseSuspensionCsv } from '../../../src/lib/helpers/suspensionCsv.js';
import {
  InsertManyOptions,
  InsertManyResult,
  SuspensionInsert,
  SuspensionRecord,
} from '../../../src/lib/repositories/types.js';
import {
  AddSuspensionDeps,
  AddSuspensionInput,
  SUSPENSION_LOOKUP_MS,
  checkSuspensionForm,
  recordSuspensionFromForm,
  reviewSuspension,
  suspensionAddedEntry,
} from '../../../src/lib/suspensions/add.js';

const LEAD = '123456789012345678';
// 10am Pacific on Dec 14 2026.
const NOW = new Date('2026-12-14T18:00:00Z');
const at = (day: string) => new Date(`${day}T00:00:00Z`);

const lastDay = (r: Pick<SuspensionRecord, 'suspendedAt' | 'durationDays'>) =>
  new Date(r.suspendedAt.getTime() + (r.durationDays - 1) * 86_400_000);

/** In memory, with the repository's uniqueness, ban refusal and overlap rule. */
class FakeRepo implements RecorderRepository {
  records: SuspensionRecord[] = [];

  banned = new Set<string>();

  calls: { records: SuspensionInsert[]; options?: InsertManyOptions }[] = [];

  private nextId = 1;

  seed(memberId: string, day: string, durationDays: number): SuspensionRecord {
    const record: SuspensionRecord = {
      id: this.nextId,
      memberId,
      memberName: null,
      suspendedAt: at(day),
      durationDays,
      notes: null,
      createdAt: NOW,
    };
    this.nextId += 1;
    this.records.push(record);
    return record;
  }

  async insertMany(
    records: SuspensionInsert[],
    options?: InsertManyOptions,
  ): Promise<InsertManyResult> {
    this.calls.push({ records, options });
    const inserted: SuspensionRecord[] = [];
    const overlapping: NonNullable<InsertManyResult['overlapping']> = [];
    for (const record of records) {
      if (this.banned.has(record.memberId)) continue;
      if (options?.refuseOverlapping) {
        const hit = this.records
          .filter(
            (r) =>
              r.memberId === record.memberId &&
              r.suspendedAt <= lastDay(record) &&
              lastDay(r) >= record.suspendedAt,
          )
          .sort((a, b) => a.suspendedAt.getTime() - b.suspendedAt.getTime())[0];
        if (hit) {
          overlapping.push({ record, existing: hit });
          continue;
        }
      }
      if (
        this.records.some(
          (r) =>
            r.memberId === record.memberId &&
            r.suspendedAt.getTime() === record.suspendedAt.getTime(),
        )
      ) {
        continue;
      }
      const row = { ...record, id: this.nextId, createdAt: NOW };
      this.nextId += 1;
      this.records.push(row);
      inserted.push(row);
    }
    const banned = [
      ...new Set(
        records.map((r) => r.memberId).filter((id) => this.banned.has(id)),
      ),
    ];
    return options?.refuseOverlapping
      ? { inserted, banned, overlapping }
      : { inserted, banned };
  }

  async listByMemberId(memberId: string) {
    return this.records.filter((r) => r.memberId === memberId);
  }

  async countSuspensionsBefore(memberId: string, before: Date) {
    return this.records.filter(
      (r) => r.memberId === memberId && r.suspendedAt < before,
    ).length;
  }
}

let repo: FakeRepo;
let deps: AddSuspensionDeps & {
  moderationLog: Mock<(entry: LogEntry) => Promise<unknown>>;
  meetupMemberName: Mock<(memberId: string) => Promise<string | undefined>>;
};

beforeEach(() => {
  repo = new FakeRepo();
  deps = {
    now: () => NOW,
    repository: async () => repo,
    bans: async () => ({
      activeMemberIds: async (ids: string[]) =>
        new Set(ids.filter((id) => repo.banned.has(id))),
    }),
    moderationLog: vi.fn().mockResolvedValue(true),
    meetupMemberName: vi.fn().mockResolvedValue('Alice'),
  };
});

const form = (
  overrides: Partial<AddSuspensionInput> = {},
): AddSuspensionInput => ({
  actor: LEAD,
  leadershipConfirmed: true,
  memberId: '100',
  durationDays: '30',
  suspendedOn: '2026-12-14',
  notes: 'Shared a private event link',
  ...overrides,
});

/** Lets postWithoutWaiting's promise chain run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('checkSuspensionForm', () => {
  const check = (overrides: Partial<AddSuspensionInput>) =>
    checkSuspensionForm(form(overrides), '2026-12-14');

  it('accepts a good form, trimming and storing UTC midnight', () => {
    const result = check({ memberId: ' 100 ', notes: ' late \r\nagain ' });
    expect(result).toEqual({
      ok: true,
      value: {
        memberId: '100',
        durationDays: 30,
        suspendedOn: '2026-12-14',
        suspendedAt: at('2026-12-14'),
        notes: 'late \nagain',
      },
    });
  });

  it.each([
    [{ memberId: '' }, 'bad-member-id'],
    [{ memberId: '0123' }, 'bad-member-id'],
    [{ memberId: '12a' }, 'bad-member-id'],
    [{ memberId: '1'.repeat(21) }, 'bad-member-id'],
    [{ memberId: '1'.repeat(17) }, 'member-id-looks-like-discord'],
    [{ memberId: '9'.repeat(20) }, 'member-id-looks-like-discord'],
    [{ durationDays: '0' }, 'bad-duration'],
    [{ durationDays: '-5' }, 'bad-duration'],
    [{ durationDays: '1.5' }, 'bad-duration'],
    [{ durationDays: '1e1' }, 'bad-duration'],
    [{ durationDays: '3651' }, 'bad-duration'],
    [{ durationDays: '' }, 'bad-duration'],
    [{ suspendedOn: '2026-02-30' }, 'bad-date'],
    [{ suspendedOn: '2026-12-15' }, 'bad-date'],
    [{ suspendedOn: '2013-02-28' }, 'bad-date'],
    [{ suspendedOn: '12/14/2026' }, 'bad-date'],
    [{ notes: '   ' }, 'notes-required'],
    [{ notes: 'x'.repeat(501) }, 'notes-too-long'],
    [{ notes: 'a\u0000b' }, 'invalid'],
    [{ memberId: ['1', '2'] }, 'invalid'],
  ] as const)('%j is %s', (overrides, code) => {
    expect(check(overrides as Partial<AddSuspensionInput>)).toEqual({
      ok: false,
      code,
    });
  });

  it('takes 3650 days and 500 characters of notes, counted in code points', () => {
    expect(check({ durationDays: '3650' }).ok).toBe(true);
    expect(check({ notes: '😀'.repeat(500) }).ok).toBe(true);
  });
});

describe('reviewSuspension', () => {
  it('shows the Meetup name, dates and the policy length, and writes nothing', async () => {
    repo.seed('100', '2026-01-01', 30);
    const result = await reviewSuspension(deps, form({ durationDays: '60' }));
    expect(result).toMatchObject({
      code: 'review',
      review: {
        memberId: '100',
        memberName: 'Alice',
        suspendedOn: '2026-12-14',
        lastDay: '2027-02-11',
        durationDays: 60,
        priorCount: 1,
        expectedDays: 60,
        banned: false,
      },
    });
    expect('review' in result && result.review.conflict).toBeFalsy();
    expect(deps.meetupMemberName).toHaveBeenCalledWith('100');
    expect(repo.calls).toEqual([]);
    expect(deps.moderationLog).not.toHaveBeenCalled();
  });

  it('says when Meetup does not list them as a current member', async () => {
    deps.meetupMemberName.mockResolvedValue(undefined);
    const result = await reviewSuspension(deps, form());
    expect('review' in result && result.review.memberName).toBeUndefined();
    expect(result.code).toBe('review');
  });

  it('refuses when Meetup cannot answer, rather than guessing', async () => {
    deps.meetupMemberName.mockRejectedValue(new Error('organizer token'));
    expect(await reviewSuspension(deps, form())).toEqual({
      code: 'lookup-unavailable',
    });
  });

  it('refuses when Meetup is slower than the lookup deadline', async () => {
    vi.useFakeTimers();
    try {
      deps.meetupMemberName.mockReturnValue(new Promise(() => {}));
      const pending = reviewSuspension(deps, form());
      await vi.advanceTimersByTimeAsync(SUSPENSION_LOOKUP_MS + 1);
      expect(await pending).toEqual({ code: 'lookup-unavailable' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('flags a live suspension covering the date', async () => {
    const existing = repo.seed('100', '2026-12-01', 30);
    const result = await reviewSuspension(deps, form());
    expect('review' in result && result.review.conflict).toEqual({
      id: existing.id,
      from: '2026-12-01',
      through: '2026-12-30',
      covers: true,
    });
  });

  it('flags a later live suspension the new days would run into', async () => {
    const existing = repo.seed('100', '2026-12-10', 30);
    const result = await reviewSuspension(
      deps,
      form({ suspendedOn: '2026-12-01' }),
    );
    expect('review' in result && result.review.conflict).toEqual({
      id: existing.id,
      from: '2026-12-10',
      through: '2027-01-08',
      covers: false,
    });
  });

  it('flags an active ban', async () => {
    repo.banned.add('100');
    const result = await reviewSuspension(deps, form());
    expect('review' in result && result.review.banned).toBe(true);
  });

  it('checks the form before asking Meetup', async () => {
    expect(await reviewSuspension(deps, form({ memberId: 'x' }))).toEqual({
      code: 'bad-member-id',
    });
    expect(deps.meetupMemberName).not.toHaveBeenCalled();
  });

  it('refuses without the live Leadership confirmation or a real actor', async () => {
    for (const input of [
      form({ leadershipConfirmed: false as unknown as true }),
      form({ actor: 'someone' }),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await reviewSuspension(deps, input)).toEqual({ code: 'invalid' });
    }
    expect(deps.meetupMemberName).not.toHaveBeenCalled();
  });
});

describe('recordSuspensionFromForm', () => {
  it('writes the row the CSV import writes for the same suspension', async () => {
    const result = await recordSuspensionFromForm(deps, form());
    expect(result).toEqual({ code: 'recorded', recordId: 1 });

    const csv = parseSuspensionCsv(
      'member_id,member_name,duration_days,suspended_at,notes\n' +
        '100,Alice,30,2026-12-14,Shared a private event link\n',
    );
    const { rowNumber: _row, ...csvInsert } = csv[0];
    expect(repo.calls).toHaveLength(1);
    expect(repo.calls[0].records).toEqual([{ ...csvInsert, rowNumber: 1 }]);
    expect(repo.calls[0].options).toEqual({ refuseOverlapping: true });
    expect(repo.records[0]).toMatchObject(csvInsert);
  });

  it('stores Meetup’s name, never one from the form', async () => {
    deps.meetupMemberName.mockResolvedValue('  Alice B  ');
    await recordSuspensionFromForm(deps, {
      ...form(),
      memberName: 'Mallory',
    } as AddSuspensionInput);
    expect(repo.records[0].memberName).toBe('Alice B');
  });

  it('records someone Meetup does not list, with no name, and flags it in the log', async () => {
    deps.meetupMemberName.mockResolvedValue(undefined);
    expect((await recordSuspensionFromForm(deps, form())).code).toBe(
      'recorded',
    );
    expect(repo.records[0].memberName).toBeNull();
    await flush();
    const entry = deps.moderationLog.mock.calls[0][0];
    expect(entry.fields).toContainEqual({
      name: 'Member to check',
      value: 'Not a current member of the group on Meetup',
    });
  });

  it('records nothing when Meetup cannot answer', async () => {
    deps.meetupMemberName.mockRejectedValue(new Error('down'));
    expect(await recordSuspensionFromForm(deps, form())).toEqual({
      code: 'lookup-unavailable',
    });
    expect(repo.calls).toEqual([]);
  });

  it('refuses a duplicate: a live suspension already covering that date', async () => {
    repo.seed('100', '2026-12-01', 30);
    expect(await recordSuspensionFromForm(deps, form())).toEqual({
      code: 'already-suspended',
    });
    expect(repo.records).toHaveLength(1);
    await flush();
    expect(deps.moderationLog).not.toHaveBeenCalled();
  });

  it('refuses the same member and date (the CSV’s duplicate)', async () => {
    repo.seed('100', '2026-12-14', 30);
    expect((await recordSuspensionFromForm(deps, form())).code).toBe(
      'already-suspended',
    );
  });

  it('refuses days that run into a later live suspension', async () => {
    repo.seed('100', '2026-12-10', 30);
    expect(
      (
        await recordSuspensionFromForm(
          deps,
          form({ suspendedOn: '2026-12-01' }),
        )
      ).code,
    ).toBe('overlaps');
  });

  it('records after an earlier suspension has ended', async () => {
    repo.seed('100', '2026-10-01', 30);
    expect((await recordSuspensionFromForm(deps, form())).code).toBe(
      'recorded',
    );
  });

  it('refuses a banned member, as the CSV import does', async () => {
    repo.banned.add('100');
    expect(await recordSuspensionFromForm(deps, form())).toEqual({
      code: 'banned',
    });
    expect(repo.records).toEqual([]);
  });

  it('posts one embed: ids, dates and length; never the name, notes or a ping', async () => {
    repo.seed('100', '2026-01-01', 30);
    await recordSuspensionFromForm(deps, form({ durationDays: '30' }));
    await flush();
    expect(deps.moderationLog).toHaveBeenCalledTimes(1);
    const entry = deps.moderationLog.mock.calls[0][0];
    expect(entry).not.toHaveProperty('content');
    expect(entry.title).toBe('Suspension recorded');
    expect(entry.fields).toEqual([
      { name: 'Member', value: '100' },
      { name: 'Dates', value: '2026-12-14 through 2027-01-12' },
      { name: 'Length', value: '30 days' },
      {
        name: 'Length to check',
        value: '60 days expected (prior suspensions 1)',
      },
    ]);
    const text = JSON.stringify(entry);
    expect(text).not.toContain('Alice');
    expect(text).not.toContain('private event link');
    expect(text).not.toMatch(/@everyone|@here|<@&/);
  });
});

describe('suspensionAddedEntry', () => {
  it('names the actor only in the embed description (never content, never a role)', () => {
    const entry = suspensionAddedEntry(
      {
        id: 7,
        memberId: '100',
        suspendedOn: '2026-12-14',
        lastDay: '2027-01-12',
        durationDays: 30,
      },
      LEAD,
      { notInGroup: false },
    );
    expect(entry.description).toContain(`<@${LEAD}> recorded suspension #7`);
    expect(entry.description).toContain('/dashboard/suspensions');
    expect(entry.fields).toHaveLength(3);
  });
});
