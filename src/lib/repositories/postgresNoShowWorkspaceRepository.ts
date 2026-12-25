import pg from 'pg';

import { recommendedSuspensionDays } from '../helpers/noShowReport.js';
import {
  parsePeriodKey,
  Period,
  periodDate,
  periodKey,
} from '../reports/period.js';
import { linkWindow } from '../workspace/months.js';
import { decideTransition, normalizeNote } from '../workspace/transitions.js';
import {
  ActionOutcome,
  ActionRefusalReason,
  ActionRequest,
  BAN_BLOCKED_ACTIONS,
  Classification,
  KEPT_WHEN_DROPPED,
  MEMBER_NAME_MAX,
  NOTES_MAX,
  OPEN_STATUSES,
  PARKED_STATUSES,
  SyncCase,
  SyncOutcome,
  WorkspaceEvent,
  WorkspaceMonthState,
  WorkspaceRow,
  WorkspaceStatus,
} from '../workspace/types.js';
import { bannedAmong } from './bannedAccounts.js';
import { ensureBanSchema } from './postgresBanRepository.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  limitedRead,
  ReadLimit,
  MEMBER_LOCK_CLASS,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';
import {
  countSuspensionsBeforeInTx,
  insertSuspensionInTx,
  PostgresSuspensionRepository,
  SuspensionRecordRow,
  SuspensionRecordState,
  toStateRecord,
  voidSuspensionInTx,
} from './postgresSuspensionRepository.js';

const STATUS_LIST = `'new','warning_copied','warning_sent','on_hold','suspended','skipped','voided'`;
const ACTION_LIST = `'copy_warning','mark_sent','hold','skip','reopen','record_suspension','link_suspension',
  'void','edit_notes','sync_created','sync_reclassified','sync_dropped','sync_returned'`;

/**
 * The no-show workspace. Needs suspension_records (FK), so it is ensured by
 * ensureWorkspaceSchema after the suspension repository, never inside
 * DASHBOARD_SCHEMA_SQL (the backfill and the build job ensure that without
 * the suspension table). Idempotent; runs under the dashboard schema lock.
 *
 * A boot on an existing schema only reads the catalog: CREATE TABLE IF NOT
 * EXISTS returns before locking anything, but CREATE INDEX IF NOT EXISTS
 * takes a ShareLock on its table (blocking writes) before it notices the
 * index exists, and CREATE TRIGGER needs a table lock, so both are behind
 * catalog checks scoped to current_schema(). CREATE OR REPLACE FUNCTION
 * takes no table lock, so it runs every boot and a changed body ships.
 * Schemas are matched by nspname = current_schema(), never by casting the
 * name to regnamespace (which re-parses it and folds mixed case).
 */
export const WORKSPACE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS noshow_workspace_months (
  period            DATE PRIMARY KEY CHECK (EXTRACT(DAY FROM period) = 1),
  snapshot_id       INTEGER NOT NULL,
  snapshot_built_at TIMESTAMPTZ NOT NULL,
  synced_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS noshow_workspace_rows (
  id                   SERIAL PRIMARY KEY,
  period               DATE NOT NULL REFERENCES noshow_workspace_months(period),
  meetup_member_id     TEXT NOT NULL CHECK (meetup_member_id ~ '^[0-9]{1,20}$'),
  member_name          TEXT NOT NULL DEFAULT '' CHECK (length(member_name) <= ${MEMBER_NAME_MAX}),
  classification       TEXT NOT NULL CHECK (classification IN ('warning', 'suspension')),
  status               TEXT NOT NULL DEFAULT 'new' CHECK (status IN (${STATUS_LIST})),
  notes                TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= ${NOTES_MAX}),
  suspension_record_id INTEGER REFERENCES suspension_records(id),
  in_latest_snapshot   BOOLEAN NOT NULL DEFAULT true,
  version              INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by           TEXT CHECK (updated_by IS NULL OR updated_by = 'sync' OR updated_by ~ '^[0-9]{17,20}$'),
  UNIQUE (period, meetup_member_id),
  CHECK (status <> 'suspended' OR suspension_record_id IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS noshow_workspace_events (
  id                   BIGSERIAL PRIMARY KEY,
  row_id               INTEGER NOT NULL REFERENCES noshow_workspace_rows(id),
  actor                TEXT NOT NULL CHECK (actor = 'sync' OR actor ~ '^[0-9]{17,20}$'),
  action               TEXT NOT NULL CHECK (action IN (${ACTION_LIST})),
  old_status           TEXT NOT NULL CHECK (old_status IN (${STATUS_LIST})),
  new_status           TEXT NOT NULL CHECK (new_status IN (${STATUS_LIST})),
  note                 TEXT CHECK (note IS NULL OR length(note) <= ${NOTES_MAX}),
  suspension_record_id INTEGER,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The audit trail is append-only: UPDATE and DELETE are refused (TRUNCATE,
-- test-only, is not a row event).
CREATE OR REPLACE FUNCTION noshow_workspace_events_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'noshow_workspace_events is append-only'; END $fn$;
DO $do$
BEGIN
  -- One suspension record backs at most one workspace row.
  IF to_regclass(quote_ident(current_schema()) || '.noshow_workspace_rows_suspension_idx') IS NULL THEN
    CREATE UNIQUE INDEX noshow_workspace_rows_suspension_idx
      ON noshow_workspace_rows (suspension_record_id) WHERE suspension_record_id IS NOT NULL;
  END IF;
  IF to_regclass(quote_ident(current_schema()) || '.noshow_workspace_rows_member_idx') IS NULL THEN
    CREATE INDEX noshow_workspace_rows_member_idx ON noshow_workspace_rows (meetup_member_id);
  END IF;
  IF to_regclass(quote_ident(current_schema()) || '.noshow_workspace_events_row_idx') IS NULL THEN
    CREATE INDEX noshow_workspace_events_row_idx ON noshow_workspace_events (row_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE t.tgname = 'noshow_workspace_events_append_only'
       AND c.relname = 'noshow_workspace_events'
       AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())
  ) THEN
    CREATE TRIGGER noshow_workspace_events_append_only
      BEFORE UPDATE OR DELETE ON noshow_workspace_events
      FOR EACH ROW EXECUTE FUNCTION noshow_workspace_events_append_only();
  END IF;
END
$do$;
`;

/**
 * suspension_records first (FK target; its own pool, its own ensure), then
 * ours under the dashboard schema lock, then member_bans (applyAction reads
 * it), in its own transaction under the same lock.
 */
export async function ensureWorkspaceSchema(
  pool: pg.Pool,
  ensureSuspensions: () => Promise<unknown> = () =>
    PostgresSuspensionRepository.instance(),
): Promise<void> {
  await ensureSuspensions();
  await inDashboardTransaction(
    pool,
    'workspace schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(WORKSPACE_SCHEMA_SQL);
    },
  );
  await ensureBanSchema(pool);
}

export interface WorkspaceRepositoryOptions extends DashboardTransactionOptions {
  /** Test-only: runs on the action's client right before the suspension insert. */
  beforeSuspensionInsertForTest?: () => Promise<void>;
}

const ROW_COLUMNS = `id, to_char(period, 'YYYY-MM') AS period_key, meetup_member_id, member_name, classification,
  status, notes, suspension_record_id, in_latest_snapshot, version, updated_at, updated_by`;

const EVENT_COLUMNS = `id::text AS id, row_id, actor, action, old_status, new_status, note,
  suspension_record_id, created_at`;

const MONTH_COLUMNS = `to_char(period, 'YYYY-MM') AS period_key, snapshot_id, snapshot_built_at, synced_at`;

const MAX_PAGE_ROWS = 50;
const sqlList = (statuses: readonly string[]) =>
  statuses.map((st) => `'${st}'`).join(',');
/** countsInMonth (workspace/types.ts) in SQL. */
const COUNTED = `(in_latest_snapshot OR status IN (${sqlList(KEPT_WHEN_DROPPED)}))`;
/** listRows' first sort key: 0 to do, 1 on hold, 2 done, 3 not counted. Built from fixed status constants only. */
const STATUS_GROUP_ORDER =
  `CASE WHEN NOT ${COUNTED} THEN 3 WHEN status IN (${sqlList(OPEN_STATUSES)}) THEN 0 ` +
  `WHEN status IN (${sqlList(PARKED_STATUSES)}) THEN 1 ELSE 2 END`;
/** listRows' whole order; rowPosition ranks by the same one. */
const LIST_ROWS_ORDER = `${STATUS_GROUP_ORDER}, in_latest_snapshot DESC, (classification = 'suspension') DESC, lower(member_name), id`;
const MAX_MONTHS = 240;
const MAX_EVENTS_PER_ROW = 10;
const MAX_EVENT_ROWS = 50;
const MAX_COUNT_PERIODS = 24;
const MAX_ROW_ID = 2 ** 31 - 1;
const DAY_MS = 86_400_000;
const MEMBER_ID = /^[0-9]{1,20}$/;

interface RowRecord {
  id: number;
  period_key: string;
  meetup_member_id: string;
  member_name: string;
  classification: Classification;
  status: WorkspaceStatus;
  notes: string;
  suspension_record_id: number | null;
  in_latest_snapshot: boolean;
  version: number;
  updated_at: Date;
  updated_by: string | null;
}

/** What the sync reads of each existing row. */
type SyncRowRecord = Pick<
  RowRecord,
  | 'id'
  | 'meetup_member_id'
  | 'member_name'
  | 'classification'
  | 'in_latest_snapshot'
  | 'status'
>;

interface MonthRecord {
  period_key: string;
  snapshot_id: number;
  snapshot_built_at: Date;
  synced_at: Date;
}

interface EventRecord {
  id: string;
  row_id: number;
  actor: string;
  action: string;
  old_status: WorkspaceStatus;
  new_status: WorkspaceStatus;
  note: string | null;
  suspension_record_id: number | null;
  created_at: Date;
}

/** A stored period the CHECK guarantees; anything else is a corrupt row. */
function periodFrom(key: string): Period {
  const period = parsePeriodKey(key);
  if (period === undefined) {
    throw new Error('Workspace row has an unreadable period');
  }
  return period;
}

function toRow(r: RowRecord): WorkspaceRow {
  return {
    id: r.id,
    period: periodFrom(r.period_key),
    memberId: r.meetup_member_id,
    memberName: r.member_name,
    classification: r.classification,
    status: r.status,
    notes: r.notes,
    suspensionRecordId: r.suspension_record_id,
    inLatestSnapshot: r.in_latest_snapshot,
    version: r.version,
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
  };
}

function toMonth(r: MonthRecord): WorkspaceMonthState {
  return {
    period: periodFrom(r.period_key),
    snapshotId: r.snapshot_id,
    snapshotBuiltAt: r.snapshot_built_at,
    syncedAt: r.synced_at,
  };
}

function toEvent(r: EventRecord): WorkspaceEvent {
  return {
    id: r.id,
    rowId: r.row_id,
    actor: r.actor,
    action: r.action,
    oldStatus: r.old_status,
    newStatus: r.new_status,
    note: r.note,
    suspensionRecordId: r.suspension_record_id,
    createdAt: r.created_at,
  };
}

/** `value` truncated into lo..hi; junk and infinities become `fallback`. */
function clampInt(
  value: number,
  lo: number,
  hi: number,
  fallback: number,
): number {
  const n = Math.trunc(value);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(hi, Math.max(lo, n));
}

/** linkedRecordIds' ids per query (it reads any number, in chunks of this many). */
const MAX_LINKED_LOOKUP = 1000;
/** statusesByMember's cap: callers ask for one page of members. */
const MAX_STATUS_MEMBERS = 1000;

const isRowId = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 1 && value <= MAX_ROW_ID;

/** A refusal thrown out of the action transaction, so it rolls back; applyAction returns its outcome. */
class ActionRefusal extends Error {
  constructor(readonly outcome: Extract<ActionOutcome, { ok: false }>) {
    super(outcome.reason);
    this.name = 'ActionRefusal';
  }
}

const refuse = (
  reason: ActionRefusalReason,
  existing?: { id: number; suspendedAt: Date },
): ActionRefusal =>
  new ActionRefusal({ ok: false, reason, ...(existing && { existing }) });

/**
 * The member's ($1) latest live record dated strictly after $2: a record on
 * the chosen day itself is not later (the same-date ON CONFLICT link).
 */
const LATER_LIVE = `SELECT s.id, s.suspended_at FROM suspension_records s
  WHERE s.member_id = $1 AND s.voided_at IS NULL AND s.suspended_at > $2
  ORDER BY s.suspended_at DESC, s.id DESC LIMIT 1`;

/**
 * The period floor in the suspended_at convention (UTC midnight of the
 * 1st), not periodStart (Pacific midnight, 07:00 or 08:00 UTC): a record
 * dated the 1st is in the month.
 */
const periodFloor = (p: Period): Date =>
  new Date(`${periodDate(p)}T00:00:00.000Z`);

/**
 * A live record of member $1 dated in or after the month ($2, periodFloor)
 * that backs no workspace row yet. Only the same-date ON CONFLICT path uses
 * it bare: that record carries the very date this card's form chose.
 */
const UNLINKED_LIVE = `s.member_id = $1 AND s.voided_at IS NULL AND s.suspended_at >= $2
  AND NOT EXISTS (SELECT 1 FROM noshow_workspace_rows w WHERE w.suspension_record_id = s.id)`;

/**
 * UNLINKED_LIVE dated inside the card's link window (linkWindow): from $2
 * (its `from`, which is periodFloor) up to $3 (its `until`, excluded). What
 * a card may link, or be offered to link. A record another card links is
 * never in it (NOT EXISTS), and the one-row-per-record unique index is the
 * backstop.
 */
const UNLINKED_IN_WINDOW = `${UNLINKED_LIVE} AND s.suspended_at < $3`;

/**
 * A live record of member $1 whose active range overlaps the new one: the
 * UTC day of $2 (UTC midnight of a date) through $2's day + $3 days - 1.
 * A record's range is its suspended_at UTC day through its last day,
 * inclusive (lastSuspendedDay and isSuspensionActive's rule, in SQL).
 */
const START_DAY = `(s.suspended_at AT TIME ZONE 'UTC')::date`;
const LAST_DAY = `(${START_DAY} + s.duration_days - 1)`;
const NEW_START = `($2::timestamptz AT TIME ZONE 'UTC')::date`;
const NEW_LAST = `(${NEW_START} + $3::int - 1)`;
const OVERLAPS_RANGE = `s.member_id = $1 AND s.voided_at IS NULL
  AND ${START_DAY} <= ${NEW_LAST} AND ${LAST_DAY} >= ${NEW_START}`;

/**
 * The month-by-month no-show workspace: one row per member per month,
 * synced from the stored no-show report, plus an append-only event trail.
 * Uses the dashboard pool; suspension SQL inside its transactions runs on
 * the same client, so the two commit together.
 */
export class PostgresNoShowWorkspaceRepository {
  private static singleton:
    Promise<PostgresNoShowWorkspaceRepository> | undefined;

  constructor(
    private readonly pool: pg.Pool,
    private readonly options: WorkspaceRepositoryOptions = {},
  ) {}

  static instance(): Promise<PostgresNoShowWorkspaceRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureWorkspaceSchema(pool);
        return new PostgresNoShowWorkspaceRepository(pool);
      });
      this.singleton = pending;
      // A failed schema ensure is retried on the next call.
      pending.catch(() => {
        if (this.singleton === pending) {
          this.singleton = undefined;
        }
      });
    }
    return this.singleton;
  }

  /**
   * Brings the month's rows in line with one stored no-show build, in one
   * transaction. Never changes status, notes or suspension_record_id: edited
   * rows keep what staff did. 'current' when this build (id and built_at:
   * the open month is rebuilt in place) is already synced; 'older' when a
   * later build is.
   */
  async syncFromSnapshot(input: {
    period: Period;
    snapshotId: number;
    snapshotBuiltAt: Date;
    cases: SyncCase[];
  }): Promise<SyncOutcome> {
    const outcome: SyncOutcome = {
      status: 'synced',
      created: 0,
      reclassified: 0,
      dropped: 0,
      returned: 0,
    };
    const day = periodDate(input.period);
    return inDashboardTransaction(
      this.pool,
      'workspace sync',
      async (client) => {
        // One sync per month at a time, across dynos.
        await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
          DASHBOARD_LOCK_CLASS,
          `noshow_workspace:${periodKey(input.period)}`,
        ]);
        const state = await client.query<{
          snapshot_id: number;
          snapshot_built_at: Date;
        }>(
          'SELECT snapshot_id, snapshot_built_at FROM noshow_workspace_months WHERE period = $1::date',
          [day],
        );
        const stored = state.rows[0];
        if (
          stored &&
          stored.snapshot_id === input.snapshotId &&
          stored.snapshot_built_at.getTime() === input.snapshotBuiltAt.getTime()
        ) {
          return { ...outcome, status: 'current' };
        }
        if (
          stored &&
          stored.snapshot_built_at.getTime() > input.snapshotBuiltAt.getTime()
        ) {
          // Never regress to an older build.
          return { ...outcome, status: 'older' };
        }
        await client.query(
          `INSERT INTO noshow_workspace_months (period, snapshot_id, snapshot_built_at)
           VALUES ($1::date, $2, $3)
           ON CONFLICT (period) DO UPDATE SET snapshot_id = EXCLUDED.snapshot_id,
             snapshot_built_at = EXCLUDED.snapshot_built_at, synced_at = now()`,
          [day, input.snapshotId, input.snapshotBuiltAt],
        );
        const existing = await client.query<SyncRowRecord>(
          `SELECT id, meetup_member_id, member_name, classification, in_latest_snapshot, status
             FROM noshow_workspace_rows WHERE period = $1::date FOR UPDATE`,
          [day],
        );
        const byMember = new Map(
          existing.rows.map((r) => [r.meetup_member_id, r]),
        );
        const event = (
          rowId: number,
          action: string,
          status: string,
          note: string | null,
        ) =>
          client.query(
            `INSERT INTO noshow_workspace_events (row_id, actor, action, old_status, new_status, note)
             VALUES ($1, 'sync', $2, $3, $3, $4)`,
            [rowId, action, status, note],
          );
        for (const c of input.cases) {
          const row = byMember.get(c.memberId);
          byMember.delete(c.memberId);
          if (row === undefined) {
            // eslint-disable-next-line no-await-in-loop -- one month's cases, in one transaction
            const inserted = await client.query<{ id: number }>(
              `INSERT INTO noshow_workspace_rows (period, meetup_member_id, member_name, classification, updated_by)
               VALUES ($1::date, $2, $3, $4, 'sync') RETURNING id`,
              [day, c.memberId, c.memberName, c.classification],
            );
            // eslint-disable-next-line no-await-in-loop -- as above
            await event(inserted.rows[0].id, 'sync_created', 'new', null);
            outcome.created += 1;
            continue;
          }
          const reclassified = row.classification !== c.classification;
          const returned = !row.in_latest_snapshot;
          if (!reclassified && !returned) {
            if (row.member_name !== c.memberName) {
              // A renamed member: cosmetic, so no version bump and no event.
              // eslint-disable-next-line no-await-in-loop -- as above
              await client.query(
                'UPDATE noshow_workspace_rows SET member_name = $2 WHERE id = $1',
                [row.id, c.memberName],
              );
            }
            continue;
          }
          // eslint-disable-next-line no-await-in-loop -- as above
          await client.query(
            `UPDATE noshow_workspace_rows SET member_name = $2, classification = $3, in_latest_snapshot = true,
               version = version + 1, updated_at = now(), updated_by = 'sync' WHERE id = $1`,
            [row.id, c.memberName, c.classification],
          );
          if (reclassified) {
            // eslint-disable-next-line no-await-in-loop -- as above
            await event(
              row.id,
              'sync_reclassified',
              row.status,
              `${row.classification} → ${c.classification}`,
            );
            outcome.reclassified += 1;
          }
          if (returned) {
            // eslint-disable-next-line no-await-in-loop -- as above
            await event(row.id, 'sync_returned', row.status, null);
            outcome.returned += 1;
          }
        }
        const dropped = [...byMember.values()].filter(
          (r) => r.in_latest_snapshot,
        );
        if (dropped.length > 0) {
          await client.query(
            `UPDATE noshow_workspace_rows SET in_latest_snapshot = false, version = version + 1,
               updated_at = now(), updated_by = 'sync' WHERE id = ANY($1::int[])`,
            [dropped.map((r) => r.id)],
          );
          for (const r of dropped) {
            // eslint-disable-next-line no-await-in-loop -- as above
            await event(r.id, 'sync_dropped', r.status, null);
          }
          outcome.dropped = dropped.length;
        }
        return outcome;
      },
      this.options,
    );
  }

  /**
   * One workspace action in one transaction. The first statement is the
   * optimistic version check: it bumps the version only if the form's
   * version is current, and it takes the row lock, so a concurrent action
   * with the same version waits, then finds the version changed. Any
   * refusal or failure after that rolls everything back, the bump and any
   * suspension write included. Suspension SQL is the command's (shared
   * constants), run on this transaction's client.
   *
   * record_suspension is refused, in this order, as already-suspended when
   * an unlinked live record dated in the card's link window exists (offered
   * to link) or when any live record, linked to another row or not,
   * overlaps the new suspension's days; then as out-of-order when any live
   * record is dated after the chosen day (its length was set without
   * counting this one). Out-of-order is the last check before the insert, so
   * a record on the same day that appears after the overlap check still
   * reaches the ON CONFLICT link. The /meetup_record_suspension CSV import
   * has no such check: it also backfills older records after newer ones.
   *
   * A refusal writes nothing here, not even an event (the events CHECK has
   * no refusal action). Who may act is the caller's check.
   */
  async applyAction(req: ActionRequest): Promise<ActionOutcome> {
    try {
      return await inDashboardTransaction(
        this.pool,
        'workspace action',
        async (client) => {
          const day = periodDate(req.period);
          const bumped = await client.query<RowRecord>(
            `UPDATE noshow_workspace_rows SET version = version + 1
              WHERE id = $1 AND period = $2::date AND version = $3 RETURNING ${ROW_COLUMNS}`,
            [req.rowId, day, req.expectedVersion],
          );
          if (bumped.rowCount !== 1) {
            const found = await client.query(
              'SELECT 1 FROM noshow_workspace_rows WHERE id = $1 AND period = $2::date',
              [req.rowId, day],
            );
            throw refuse(found.rowCount === 1 ? 'stale' : 'not-found');
          }
          const row = toRow(bumped.rows[0]);
          const statusBeforePark =
            req.action === 'reopen'
              ? await this.statusBeforePark(client, row)
              : undefined;
          const decision = decideTransition({
            action: req.action,
            status: row.status,
            classification: row.classification,
            inLatestSnapshot: row.inLatestSnapshot,
            note: req.note,
            statusBeforePark,
          });
          if (decision.ok === false) {
            throw refuse(decision.reason);
          }
          const floor = periodFloor(req.period);
          const { until } = linkWindow(req.period);
          let recordId = row.suspensionRecordId;
          let suspension: SuspensionRecordState | undefined;
          let linkedExisting = false;
          let alreadyVoided = false;
          if (
            req.action === 'record_suspension' ||
            req.action === 'link_suspension'
          ) {
            // Two rows of one member (two months) cannot both suspend at once.
            await client.query(
              'SELECT pg_advisory_xact_lock($1, hashtext($2))',
              [MEMBER_LOCK_CLASS, `suspension:${row.memberId}`],
            );
          }
          // After the member lock, which recording a ban also takes (D9): a
          // ban committed while this action waited is seen here.
          if (BAN_BLOCKED_ACTIONS.includes(req.action)) {
            const banned = await bannedAmong(client, {
              meetupIds: [row.memberId],
              discordIds: [],
            });
            if (banned.meetupIds.length > 0) {
              throw refuse('banned');
            }
          }
          if (req.action === 'record_suspension') {
            const on = req.suspendedOn;
            if (
              !(on instanceof Date) ||
              Number.isNaN(on.getTime()) ||
              // A calendar date is stored as its UTC midnight (parseUtcDateStrict).
              on.getTime() % DAY_MS !== 0 ||
              on < floor
            ) {
              throw refuse('bad-date');
            }
            const live = await client.query<{ id: number; suspended_at: Date }>(
              `SELECT s.id, s.suspended_at FROM suspension_records s WHERE ${UNLINKED_IN_WINDOW}
                ORDER BY s.suspended_at DESC, s.id DESC LIMIT 1`,
              [row.memberId, floor, until],
            );
            if (live.rows[0]) {
              throw refuse('already-suspended', {
                id: live.rows[0].id,
                suspendedAt: live.rows[0].suspended_at,
              });
            }
            const prior = await countSuspensionsBeforeInTx(
              client,
              row.memberId,
              on,
            );
            const durationDays = recommendedSuspensionDays(prior);
            // Linked to another row or not, earlier or later: never two live
            // suspensions over the same day.
            const overlapping = await client.query(
              `SELECT 1 FROM suspension_records s WHERE ${OVERLAPS_RANGE} LIMIT 1`,
              [row.memberId, on, durationDays],
            );
            if (overlapping.rowCount > 0) {
              throw refuse('already-suspended');
            }
            // Runs before the out-of-order check, so tests can plant a same-date
            // or later record that only the last checks and the insert see.
            await this.options.beforeSuspensionInsertForTest?.();
            // Never backdated before a live record: that record's length
            // was set without counting this one. Strictly later only.
            const later = await client.query<{
              id: number;
              suspended_at: Date;
            }>(LATER_LIVE, [row.memberId, on]);
            if (later.rows[0]) {
              throw new ActionRefusal({
                ok: false,
                reason: 'out-of-order',
                later: {
                  id: later.rows[0].id,
                  suspendedAt: later.rows[0].suspended_at,
                },
              });
            }
            const inserted = await insertSuspensionInTx(client, {
              memberId: row.memberId,
              memberName: row.memberName || null,
              suspendedAt: on,
              durationDays,
              notes: normalizeNote(row.notes) || null,
            });
            if (inserted) {
              suspension = {
                ...inserted,
                voidedAt: null,
                voidedBy: null,
                voidReason: null,
              };
            } else {
              // ON CONFLICT: a live record for this member and date appeared
              // after the check (a CSV import in between). Link it, unless
              // another row already holds it.
              const same = await client.query<SuspensionRecordRow>(
                `SELECT s.* FROM suspension_records s WHERE ${UNLINKED_LIVE} AND s.suspended_at = $3`,
                [row.memberId, floor, on],
              );
              if (!same.rows[0]) {
                throw refuse('record-unavailable');
              }
              suspension = toStateRecord(same.rows[0]);
              linkedExisting = true;
            }
            recordId = suspension.id;
          } else if (req.action === 'link_suspension') {
            const id = req.linkRecordId;
            if (!Number.isSafeInteger(id) || id < 1 || id > MAX_ROW_ID) {
              throw refuse('record-unavailable');
            }
            const rec = await client.query<SuspensionRecordRow>(
              `SELECT s.* FROM suspension_records s WHERE s.id = $4 AND ${UNLINKED_IN_WINDOW} FOR UPDATE`,
              [row.memberId, floor, until, id],
            );
            if (!rec.rows[0]) {
              throw refuse('record-unavailable');
            }
            suspension = toStateRecord(rec.rows[0]);
            recordId = suspension.id;
            linkedExisting = true;
          } else if (req.action === 'void') {
            if (recordId === null) {
              throw refuse('record-unavailable');
            }
            // As /meetup_void_suspension: who voided, and the trimmed reason.
            const voided = await voidSuspensionInTx(
              client,
              recordId,
              req.actor,
              decision.note ?? '',
            );
            if (voided) {
              suspension = voided;
            } else {
              // Voided outside the workspace (/meetup_void_suspension): the
              // row follows; nothing is voided twice.
              const rec = await client.query<SuspensionRecordRow>(
                'SELECT * FROM suspension_records WHERE id = $1',
                [recordId],
              );
              if (!rec.rows[0] || rec.rows[0].voided_at === null) {
                throw refuse('record-unavailable');
              }
              suspension = toStateRecord(rec.rows[0]);
              alreadyVoided = true;
            }
          }
          const notes =
            req.action === 'edit_notes' ? (decision.note ?? '') : row.notes;
          const updated = await client.query<RowRecord>(
            `UPDATE noshow_workspace_rows SET status = $2, notes = $3, suspension_record_id = $4,
               updated_at = now(), updated_by = $5 WHERE id = $1 RETURNING ${ROW_COLUMNS}`,
            [row.id, decision.to, notes, recordId, req.actor],
          );
          const event = await client.query<EventRecord>(
            `INSERT INTO noshow_workspace_events
               (row_id, actor, action, old_status, new_status, note, suspension_record_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${EVENT_COLUMNS}`,
            [
              row.id,
              req.actor,
              req.action,
              row.status,
              decision.to,
              decision.note,
              recordId,
            ],
          );
          return {
            ok: true as const,
            row: toRow(updated.rows[0]),
            previousStatus: row.status,
            event: toEvent(event.rows[0]),
            suspension,
            linkedExisting,
            alreadyVoided,
          };
        },
        this.options,
      );
    } catch (error) {
      if (error instanceof ActionRefusal) {
        return error.outcome;
      }
      // The record was linked to another row between our check and our
      // update (the one-row-per-record unique index).
      if ((error as { code?: unknown }).code === '23505') {
        return { ok: false, reason: 'record-unavailable' };
      }
      throw error;
    }
  }

  /** The status the latest hold or skip left from. */
  private async statusBeforePark(
    client: pg.PoolClient,
    row: WorkspaceRow,
  ): Promise<WorkspaceStatus | undefined> {
    const result = await client.query<{ old_status: WorkspaceStatus }>(
      `SELECT old_status FROM noshow_workspace_events
        WHERE row_id = $1 AND action IN ('hold', 'skip') AND new_status = $2
        ORDER BY id DESC LIMIT 1`,
      [row.id, row.status],
    );
    return result.rows[0]?.old_status;
  }

  async monthState(
    period: Period,
    limit?: ReadLimit,
  ): Promise<WorkspaceMonthState | undefined> {
    const result = await limitedRead<MonthRecord>(
      this.pool,
      'month state read',
      limit,
      `SELECT ${MONTH_COLUMNS} FROM noshow_workspace_months WHERE period = $1::date`,
      [periodDate(period)],
    );
    return result.rows[0] === undefined ? undefined : toMonth(result.rows[0]);
  }

  /** Synced months, newest first. */
  async listMonths(): Promise<WorkspaceMonthState[]> {
    const result = await this.pool.query<MonthRecord>(
      `SELECT ${MONTH_COLUMNS} FROM noshow_workspace_months ORDER BY period DESC LIMIT ${MAX_MONTHS}`,
    );
    return result.rows.map(toMonth);
  }

  /**
   * One page (at most 50): to do first (OPEN_STATUSES), then on hold
   * (PARKED_STATUSES), then done, so undone cards lead every page, then
   * the rows statusCounts leaves out; within each, in-report rows first,
   * suspension candidates first, then by name.
   */
  async listRows(
    period: Period,
    page: { offset: number; limit: number },
  ): Promise<WorkspaceRow[]> {
    const limit = clampInt(page.limit, 1, MAX_PAGE_ROWS, MAX_PAGE_ROWS);
    const offset = clampInt(page.offset, 0, Number.MAX_SAFE_INTEGER, 0);
    const result = await this.pool.query<RowRecord>(
      `SELECT ${ROW_COLUMNS} FROM noshow_workspace_rows WHERE period = $1::date
        ORDER BY ${LIST_ROWS_ORDER}
        LIMIT $2 OFFSET $3`,
      [periodDate(period), limit, offset],
    );
    return result.rows.map(toRow);
  }

  /**
   * The row's 1-based place in listRows' order for its month, so a redirect
   * can name the page it is on now; undefined for an unknown row or id.
   */
  async rowPosition(
    period: Period,
    rowId: number,
  ): Promise<number | undefined> {
    if (!isRowId(rowId)) {
      return undefined;
    }
    const result = await this.pool.query<{ pos: string }>(
      `SELECT pos FROM (
         SELECT id, row_number() OVER (ORDER BY ${LIST_ROWS_ORDER}) AS pos
           FROM noshow_workspace_rows WHERE period = $1::date
       ) t WHERE id = $2`,
      [periodDate(period), rowId],
    );
    const pos = result.rows[0]?.pos;
    return pos === undefined ? undefined : Number(pos);
  }

  async countRows(
    period: Period,
  ): Promise<{ total: number; inLatest: number }> {
    const result = await this.pool.query<{ total: number; in_latest: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE in_latest_snapshot)::int AS in_latest
         FROM noshow_workspace_rows WHERE period = $1::date`,
      [periodDate(period)],
    );
    return {
      total: result.rows[0].total,
      inLatest: result.rows[0].in_latest,
    };
  }

  /** The row, only if it belongs to `period`; a junk id runs no query. */
  async getRow(
    period: Period,
    rowId: number,
  ): Promise<WorkspaceRow | undefined> {
    if (!isRowId(rowId)) {
      return undefined;
    }
    const result = await this.pool.query<RowRecord>(
      `SELECT ${ROW_COLUMNS} FROM noshow_workspace_rows WHERE id = $1 AND period = $2::date`,
      [rowId, periodDate(period)],
    );
    return result.rows[0] === undefined ? undefined : toRow(result.rows[0]);
  }

  /** Each row's latest events (newest first, 1..10 per row) for at most 50 rows. */
  async listRecentEvents(
    rowIds: number[],
    perRow = MAX_EVENTS_PER_ROW,
  ): Promise<Map<number, WorkspaceEvent[]>> {
    const ids = [...new Set(rowIds)].filter(isRowId);
    const byRow = new Map<number, WorkspaceEvent[]>();
    if (ids.length === 0) {
      return byRow;
    }
    if (ids.length > MAX_EVENT_ROWS) {
      throw new RangeError(
        `listRecentEvents takes at most ${MAX_EVENT_ROWS} rows`,
      );
    }
    const limit = clampInt(perRow, 1, MAX_EVENTS_PER_ROW, MAX_EVENTS_PER_ROW);
    const result = await this.pool.query<EventRecord>(
      // ORDER BY t.id, the bigint: a bare `id` would name the text output
      // column and sort '9' after '10'.
      `SELECT t.id::text AS id, row_id, actor, action, old_status, new_status, note, suspension_record_id, created_at
         FROM (
           SELECT e.*, row_number() OVER (PARTITION BY row_id ORDER BY id DESC) AS rn
             FROM noshow_workspace_events e WHERE row_id = ANY($1::int[])
         ) t
        WHERE rn <= $2 ORDER BY t.row_id, t.id DESC`,
      [ids, limit],
    );
    for (const record of result.rows) {
      const list = byRow.get(record.row_id) ?? [];
      list.push(toEvent(record));
      byRow.set(record.row_id, list);
    }
    return byRow;
  }

  /**
   * Which of these suspension records back a workspace row, in any month:
   * those cannot be linked again (UNLINKED_LIVE). Any number of ids, read
   * MAX_LINKED_LOOKUP distinct ids per query, one query at a time; no usable
   * id means no query.
   */
  async linkedRecordIds(ids: number[]): Promise<Set<number>> {
    const usable = [...new Set(ids)].filter(isRowId);
    const linked = new Set<number>();
    for (let i = 0; i < usable.length; i += MAX_LINKED_LOOKUP) {
      // eslint-disable-next-line no-await-in-loop -- one chunk at a time on a pool of three
      const result = await this.pool.query<{ suspension_record_id: number }>(
        'SELECT suspension_record_id FROM noshow_workspace_rows WHERE suspension_record_id = ANY($1::int[])',
        [usable.slice(i, i + MAX_LINKED_LOOKUP)],
      );
      for (const r of result.rows) {
        linked.add(r.suspension_record_id);
      }
    }
    return linked;
  }

  /**
   * Status counts per 'YYYY-MM' (at most 24 months), in one aggregate. A
   * row counts while it is in the latest report, and a suspended, voided or
   * skipped row counts even after a rebuild dropped it: recording a
   * suspension on the open month changes what its next build counts
   * (countableNoShows starts after the member's last suspension), and the
   * card must not vanish from the Home and months-list counts for that.
   */
  async statusCounts(
    periods: Period[],
    limit?: ReadLimit,
  ): Promise<Map<string, Partial<Record<WorkspaceStatus, number>>>> {
    const counts = new Map<string, Partial<Record<WorkspaceStatus, number>>>();
    if (periods.length === 0) {
      return counts;
    }
    if (periods.length > MAX_COUNT_PERIODS) {
      throw new RangeError(
        `statusCounts takes at most ${MAX_COUNT_PERIODS} months`,
      );
    }
    const result = await limitedRead<{
      period_key: string;
      status: WorkspaceStatus;
      count: number;
    }>(
      this.pool,
      'workspace counts read',
      limit,
      `SELECT to_char(period, 'YYYY-MM') AS period_key, status, count(*)::int AS count
         FROM noshow_workspace_rows
        WHERE period = ANY($1::date[])
          AND ${COUNTED}
        GROUP BY 1, 2`,
      [periods.map(periodDate)],
    );
    for (const r of result.rows) {
      const month = counts.get(r.period_key) ?? {};
      month[r.status] = r.count;
      counts.set(r.period_key, month);
    }
    return counts;
  }

  /**
   * The month's status for the given Meetup member ids (one page of a list,
   * at most MAX_STATUS_MEMBERS), keyed by id. Non-digit ids are dropped;
   * with none left, no query runs.
   */
  async statusesByMember(
    period: Period,
    memberIds: string[],
  ): Promise<Map<string, WorkspaceStatus>> {
    if (memberIds.length > MAX_STATUS_MEMBERS) {
      throw new RangeError(
        `statusesByMember takes at most ${MAX_STATUS_MEMBERS} members`,
      );
    }
    const ids = memberIds.filter(
      (id) => typeof id === 'string' && MEMBER_ID.test(id),
    );
    if (ids.length === 0) {
      return new Map();
    }
    const result = await this.pool.query<{
      meetup_member_id: string;
      status: WorkspaceStatus;
    }>(
      `SELECT meetup_member_id, status FROM noshow_workspace_rows
        WHERE period = $1::date AND meetup_member_id = ANY($2::text[])`,
      [periodDate(period), ids],
    );
    return new Map(result.rows.map((r) => [r.meetup_member_id, r.status]));
  }

  /** The member's status per 'YYYY-MM', newest first; a non-digit id runs no query. */
  async statusesForMember(
    memberId: string,
  ): Promise<Map<string, WorkspaceStatus>> {
    if (typeof memberId !== 'string' || !MEMBER_ID.test(memberId)) {
      return new Map();
    }
    const result = await this.pool.query<{
      period_key: string;
      status: WorkspaceStatus;
    }>(
      `SELECT to_char(period, 'YYYY-MM') AS period_key, status FROM noshow_workspace_rows
        WHERE meetup_member_id = $1 ORDER BY period DESC LIMIT ${MAX_MONTHS}`,
      [memberId],
    );
    return new Map(result.rows.map((r) => [r.period_key, r.status]));
  }
}
