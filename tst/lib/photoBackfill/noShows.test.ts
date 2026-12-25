import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { NotThere, ReadNotThere } from '../../../src/lib/noShows/attendance.js';
import { KNOWN_PEOPLE_RULES } from '../../../src/lib/photoBackfill/types.js';
import {
  LIMITS,
  PostgresPhotoBackfillRepository,
} from '../../../src/lib/repositories/postgresPhotoBackfillRepository.js';

// Whose events are left out is decided by the shared no-show rule. The
// numbers themselves are compared over real Postgres in
// tst/integration/photoBackfillNoShows.test.ts.
const NOW = new Date('2026-12-12T02:30:00Z');
const LEADER = '700000000000000001';

const out = new NotThere([
  { eventId: '9001', memberId: '1001', onList: true, storedCount: 3 },
  { eventId: '9002', memberId: '1002', onList: false, storedCount: 3 },
]);

function setup(readNotThere: ReadNotThere) {
  const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({
    rows: [],
  }));
  const connect = vi.fn(async () => {
    throw new Error('no connection in this test');
  });
  const repo = new PostgresPhotoBackfillRepository(
    { query, connect } as unknown as pg.Pool,
    KNOWN_PEOPLE_RULES,
    LIMITS,
    readNotThere,
  );
  /** The query that counts events, with what it was given. */
  const counting = () => {
    const calls = query.mock.calls.filter(([sql]) =>
      sql.includes('meetup_event_rsvps'),
    );
    expect(calls).toHaveLength(1);
    const [sql, values = []] = calls[0];
    return { sql, missed: values.slice(6) };
  };
  return { repo, query, connect, counting };
}

describe('our no-shows on the photo check list', () => {
  const readers: [
    string,
    (repo: PostgresPhotoBackfillRepository) => Promise<unknown>,
  ][] = [
    ['the whole list', (repo) => repo.activePeople(NOW)],
    ['the same people again', (repo) => repo.peopleById(['1001'], NOW)],
  ];

  it.each(readers)(
    '%s leaves out exactly the events the shared rule names, asked once',
    async (_name, run) => {
      const ask = vi.fn(async () => out);
      const { repo, counting } = setup(ask);
      await run(repo);
      expect(counting().missed).toEqual([
        ['9001', '9002'],
        ['1001', '1002'],
      ]);
      expect(ask).toHaveBeenCalledTimes(1);
    },
  );

  it.each(readers)(
    '%s leaves nothing out with the switch off, or when our marks cannot be read',
    async (_name, run) => {
      const asks: ReadNotThere[] = [
        async () => undefined,
        async () => {
          throw new Error('made up');
        },
      ];
      for (const ask of asks) {
        const { repo, counting } = setup(ask);
        // eslint-disable-next-line no-await-in-loop
        await run(repo);
        expect(counting().missed).toEqual([[], []]);
      }
    },
  );

  it('the query has no no-show rule of its own', async () => {
    const { repo, counting } = setup(async () => undefined);
    await repo.activePeople(NOW);
    expect(counting().sql).not.toMatch(/no-show|no_show/);
  });

  it('a save asks before it takes a connection, so no lock waits for the answer', async () => {
    let answer: (value: undefined) => void = () => undefined;
    const ask = vi.fn(
      () =>
        new Promise<undefined>((resolve) => {
          answer = resolve;
        }),
    );
    const { repo, connect } = setup(ask);
    const saving = repo.save({
      leaderDiscordId: LEADER,
      memberIds: ['1001'],
      leftOut: [],
      inGroup: new Set(['1001']),
      seenPhotos: new Map(),
      now: NOW,
    });
    const failed = expect(saving).rejects.toThrow('no connection');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(connect).not.toHaveBeenCalled();
    answer(undefined);
    await failed;
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
