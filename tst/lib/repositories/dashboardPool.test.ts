import { EventEmitter } from 'node:events';

import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DASHBOARD_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  DASHBOARD_LOCK_CLASS,
  DASHBOARD_LOCK_TIMEOUT_MS,
  DASHBOARD_SCHEMA_SQL,
  dashboardPoolSize,
  ensureDashboardSchema,
  limitedRead,
  READ_GIVE_UP_MS,
  SCHEMA_LOCK_KEY,
} from '../../../src/lib/repositories/dashboardPool.js';

describe('dashboardPoolSize', () => {
  it('PG_POOL_MAX overrides the pool size', () => {
    expect(dashboardPoolSize({})).toBe(3);
    expect(dashboardPoolSize({ PG_POOL_MAX: '2' })).toBe(2);
    expect(dashboardPoolSize({ PG_POOL_MAX: '1' })).toBe(1);
    expect(dashboardPoolSize({ PG_POOL_MAX: '10' })).toBe(10);
    for (const bad of ['0', '11', 'abc', '2.5', '', '-1']) {
      expect(dashboardPoolSize({ PG_POOL_MAX: bad })).toBe(3);
    }
  });
});

interface Call {
  text: string;
  values?: unknown[];
}

interface FakeOptions {
  commitCommand?: string;
  /** This statement rejects with 'boom'. */
  failOn?: string;
  /** This statement emits a client 'error' (connection lost), then rejects. */
  dieOn?: string;
  /** ROLLBACK itself rejects. */
  rollbackFails?: boolean;
  /** This statement never answers: the connection went silent. */
  hangOn?: string;
}

/** A pool whose one client records every query and how it was released. */
function fakePool(options: FakeOptions = {}) {
  const calls: Call[] = [];
  const releases: unknown[] = [];
  let hung: (error: Error) => void = () => undefined;
  const client = Object.assign(new EventEmitter(), {
    query: (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      if (text === options.dieOn) {
        client.emit('error', new Error('terminating connection'));
        return Promise.reject(new Error('Connection terminated'));
      }
      if (text === options.hangOn) {
        return new Promise((_resolve, reject) => {
          hung = reject;
        });
      }
      if (text === options.failOn) {
        return Promise.reject(new Error('boom'));
      }
      if (text === 'ROLLBACK' && options.rollbackFails) {
        return Promise.reject(new Error('rollback failed'));
      }
      return Promise.resolve({
        command:
          text === 'COMMIT' ? (options.commitCommand ?? 'COMMIT') : 'SELECT',
        rows: [],
      });
    },
    release: (destroy?: unknown) => {
      releases.push(destroy);
      // As pg does: destroying a client ends the query it waits for.
      if (destroy) {
        hung(new Error('Connection terminated'));
      }
    },
  });
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, client, calls, releases };
}

const SET_TIMEOUTS = `SELECT set_config('lock_timeout', $1, true),
              set_config('idle_in_transaction_session_timeout', $2, true)`;

describe('ensureDashboardSchema', () => {
  it('creates the schema inside a transaction that holds the schema advisory lock', async () => {
    const { pool, client, calls, releases } = fakePool();
    await ensureDashboardSchema(pool);
    expect(calls.map((c) => c.text)).toEqual([
      'BEGIN',
      SET_TIMEOUTS,
      'SELECT pg_advisory_xact_lock($1, $2)',
      DASHBOARD_SCHEMA_SQL,
      'COMMIT',
    ]);
    expect(calls[1].values).toEqual([
      `${DASHBOARD_LOCK_TIMEOUT_MS}ms`,
      `${DASHBOARD_IDLE_IN_TRANSACTION_TIMEOUT_MS}ms`,
    ]);
    expect(calls[2].values).toEqual([DASHBOARD_LOCK_CLASS, SCHEMA_LOCK_KEY]);
    expect(DASHBOARD_LOCK_CLASS).toBe(52061);
    expect(SCHEMA_LOCK_KEY).toBe(0);
    expect(releases).toEqual([false]);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('passes a test lock timeout through', async () => {
    const { pool, calls } = fakePool();
    await ensureDashboardSchema(pool, { lockTimeoutMs: 250 });
    expect(calls[1].values[0]).toBe('250ms');
  });

  it('rejects when COMMIT reports a rollback', async () => {
    const { pool, releases } = fakePool({ commitCommand: 'ROLLBACK' });
    await expect(ensureDashboardSchema(pool)).rejects.toThrow(
      'dashboard schema transaction rolled back',
    );
    expect(releases).toEqual([false]);
  });

  it('rolls back and rethrows when the schema statement fails', async () => {
    const { pool, calls, releases } = fakePool({
      failOn: DASHBOARD_SCHEMA_SQL,
    });
    await expect(ensureDashboardSchema(pool)).rejects.toThrow('boom');
    expect(calls.map((c) => c.text).at(-1)).toBe('ROLLBACK');
    expect(releases).toEqual([false]);
  });

  it('destroys a client whose connection died, without a ROLLBACK or an unhandled error', async () => {
    const { pool, client, calls, releases } = fakePool({
      dieOn: DASHBOARD_SCHEMA_SQL,
    });
    // An EventEmitter with no 'error' listener throws from emit(): if the
    // helper attached none, this rejects with the emitted error instead.
    await expect(ensureDashboardSchema(pool)).rejects.toThrow(
      'Connection terminated',
    );
    expect(calls.map((c) => c.text)).not.toContain('ROLLBACK');
    expect(releases).toEqual([true]);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('destroys a client whose ROLLBACK failed', async () => {
    const { pool, releases } = fakePool({
      failOn: DASHBOARD_SCHEMA_SQL,
      rollbackFails: true,
    });
    await expect(ensureDashboardSchema(pool)).rejects.toThrow('boom');
    expect(releases).toEqual([true]);
  });

  it('defines the three dashboard tables and the one-current-row index', () => {
    for (const fragment of [
      'CREATE TABLE IF NOT EXISTS report_snapshots',
      'CREATE UNIQUE INDEX IF NOT EXISTS report_snapshots_current_idx',
      'WHERE superseded_by IS NULL',
      'DEFERRABLE INITIALLY DEFERRED',
      'CREATE TABLE IF NOT EXISTS link_progress_daily',
      'CREATE TABLE IF NOT EXISTS dashboard_notices',
    ]) {
      expect(DASHBOARD_SCHEMA_SQL).toContain(fragment);
    }
  });
});

describe('limitedRead', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const LIMIT = { timeoutMs: 1_000 };
  const READ = 'SELECT 1 AS one';

  it('without a limit is the plain query', async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    await limitedRead(
      { query } as unknown as pg.Pool,
      'a read',
      undefined,
      READ,
    );
    expect(query).toHaveBeenCalledWith(READ, []);
  });

  it('that answers hands its client back once, whole', async () => {
    vi.useFakeTimers();
    const { pool, releases } = fakePool();
    await limitedRead(pool, 'a read', LIMIT, READ);
    await vi.advanceTimersByTimeAsync(10 * READ_GIVE_UP_MS);
    expect(releases).toEqual([false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  // The database's own limit cannot help when its answer never arrives.
  it.each([
    'BEGIN',
    SET_TIMEOUTS,
    `SELECT set_config('statement_timeout', $1, true)`,
    READ,
    'COMMIT',
  ])(
    'on a silent connection (%s) rejects and destroys the client',
    async (hangOn) => {
      vi.useFakeTimers();
      const { pool, client, calls, releases } = fakePool({ hangOn });
      const read = limitedRead(pool, 'a read', LIMIT, READ);
      const settled = expect(read).rejects.toMatchObject({
        name: 'WorkspaceDeadlineError',
      });
      await vi.advanceTimersByTimeAsync(READ_GIVE_UP_MS - 1);
      expect(releases).toEqual([]);
      // Its socket can still fail late: that must not be an unhandled error.
      expect(client.listenerCount('error')).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await settled;
      await vi.advanceTimersByTimeAsync(0);
      // Once, though the query then fails as well.
      expect(releases).toEqual([true]);
      expect(calls.map((c) => c.text)).not.toContain('ROLLBACK');
    },
  );

  it('on a silent ROLLBACK is destroyed too', async () => {
    vi.useFakeTimers();
    const { pool, releases } = fakePool({ failOn: READ, hangOn: 'ROLLBACK' });
    const settled = expect(
      limitedRead(pool, 'a read', LIMIT, READ),
    ).rejects.toMatchObject({ name: 'WorkspaceDeadlineError' });
    await vi.advanceTimersByTimeAsync(READ_GIVE_UP_MS);
    await settled;
    expect(releases).toEqual([true]);
  });

  it('given up on while still waiting for a connection gives that one straight back', async () => {
    vi.useFakeTimers();
    const { pool, client, calls, releases } = fakePool();
    let connected: (c: unknown) => void = () => undefined;
    pool.connect = (() =>
      new Promise((resolve) => {
        connected = resolve;
      })) as never;
    const settled = expect(
      limitedRead(pool, 'a read', LIMIT, READ),
    ).rejects.toMatchObject({ name: 'WorkspaceDeadlineError' });
    await vi.advanceTimersByTimeAsync(READ_GIVE_UP_MS);
    await settled;
    connected(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([]);
    expect(releases).toEqual([false]);
  });
});
