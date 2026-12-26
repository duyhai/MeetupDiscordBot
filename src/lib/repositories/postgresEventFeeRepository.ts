import pg from 'pg';

import {
  AMOUNT_CENTS,
  COVERS_MAX,
  Handles,
  PAY_BY_DAYS,
  PAY_METHODS,
  PayMethod,
  REFUND_LINES,
  RefundLine,
  dollars,
  normalizeHandle,
} from '../fees/feeRules.js';
import { isSlug, newPayCode, newSlug } from '../fees/payCode.js';

import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  dashboardPoolOnly,
  DashboardTransactionOptions,
  inDashboardTransaction,
  limitedRead,
  ReadLimit,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';

const MEETUP_ID = /^[1-9][0-9]{0,19}$/;
const MEETUP_ID_SQL = `'^[1-9][0-9]{0,19}$'`;
const EVENT_ID = /^[0-9]{1,20}$/;
const ROW_ID = /^[1-9][0-9]{0,17}$/;
/** An attendee and up to ten guests (Meetup's own guest limit). */
export const PEOPLE_MAX = 11;
/** Who-paid rows go this long after the event; the trail, a year after it was written. */
export const FEE_KEEP_DAYS = 90;
export const FEE_AUDIT_KEEP_DAYS = 365;
const DRAWS = 10;
const DETAIL_MAX = 200;

export type PaymentState = 'unpaid' | 'says_paid' | 'paid' | 'refunded';
export type FeeAction =
  | 'set'
  | 'change'
  | 'remove'
  | 'open'
  | 'say_paid'
  | 'unsay'
  | 'confirm'
  | 'mark_paid'
  | 'undo'
  | 'refund'
  | 'not_received'
  | 'paid_how'
  | 'statement_tick'
  | 'handles_delete'
  | 'hand_tracking'
  | 'take_tracking';
const FEE_ACTIONS: readonly FeeAction[] = [
  'set',
  'change',
  'remove',
  'open',
  'say_paid',
  'unsay',
  'confirm',
  'mark_paid',
  'undo',
  'refund',
  'not_received',
  'paid_how',
  'statement_tick',
  'handles_delete',
  'hand_tracking',
  'take_tracking',
];

export interface EventFee {
  id: string;
  /** The six characters of its pay address. Never changes. */
  slug: string;
  meetupEventId: string;
  /** Who set the fee and is paid. Only they change or remove it. */
  hostMemberId: string;
  /** Who ticks besides the host: null until the host hands tracking over. */
  trackerMemberId: string | null;
  amountCents: number;
  covers: string;
  payByDays: number;
  refundLine: RefundLine;
  methods: PayMethod[];
  eventStart: Date;
  state: 'active' | 'removed';
  /** When the host took it off Home, after the event; else null. */
  offHomeAt?: Date | null;
}
export type NewEventFee = Omit<
  EventFee,
  'id' | 'slug' | 'state' | 'trackerMemberId' | 'offHomeAt'
>;

export interface FeePayment {
  feeId: string;
  meetupMemberId: string;
  code: string;
  state: PaymentState;
  method: PayMethod | 'cash' | null;
  /** Follows their RSVP while unpaid, then fixed with the amount. */
  people: number;
  /**
   * What they owed when they said they paid or were marked paid; null while
   * unpaid. A later change of the fee never alters it.
   */
  amountCents: number | null;
  openedAt: Date | null;
  saidAt: Date | null;
  /** When it was marked paid. A refund leaves it and sets refundedAt. */
  settledAt: Date | null;
  /** Set while the row is refunded. */
  refundedAt: Date | null;
  /** The host's last "I never got this", until they say they paid again. */
  notReceivedAt?: Date | null;
  /** They are paying again after a refund: stepping back goes to it. */
  refundedBefore?: boolean;
  /**
   * Goes up by one each time the state changes, and never back: it tells
   * this claim or payment from an earlier one that looks the same.
   */
  version: number;
}

export interface FeeAuditRow {
  action: FeeAction;
  actor: string;
  meetupMemberId: string | null;
  detail: string | null;
  at: Date;
}

/**
 * A host's changes to their own handles, one per way to pay: from what
 * their page showed to what they want. Undefined is "none saved". Each in
 * its stored form.
 */
export type HandleChanges = Partial<
  Record<PayMethod, { from?: string; to?: string }>
>;

/** One press on the paid list. */
export interface Tick {
  feeId: string;
  meetupMemberId: string;
  /** Who pressed. Only the fee's own host changes anything. */
  actor: string;
  action: 'confirm' | 'mark-paid' | 'undo' | 'refund' | 'not-received';
  /** The state the presser saw. On any other state nothing happens. */
  expect: PaymentState;
  /**
   * The person and their guests, and the amount in cents, as the presser
   * saw them. When they are not what is stored (or, for mark-paid, what the
   * fee comes to now) nothing happens.
   */
  people: number;
  amountCents: number;
  /** The row's version as the presser saw it; 0 while there is no row. */
  version: number;
}

/** How a paid row was paid, as the host says it. It moves no money. */
export interface PaidHow extends Omit<Tick, 'action' | 'expect'> {
  method: PayMethod | 'cash';
  /** What the row said before. When it says something else nothing happens. */
  seen: PayMethod | 'cash' | null;
}

/** What each press may act on. */
const TICK_FROM: Record<Tick['action'], readonly PaymentState[]> = {
  confirm: ['says_paid'],
  // From refunded: they are going again and paid again.
  'mark-paid': ['unpaid', 'refunded'],
  undo: ['paid', 'refunded'],
  refund: ['paid'],
  'not-received': ['says_paid'],
};

/** Another host already owns this event's fee. */
export class FeeOwnerError extends Error {
  constructor() {
    super('another host owns the fee for this event');
    this.name = 'FeeOwnerError';
  }
}

/**
 * A handle a fee form would write is no longer what that form showed: it
 * was corrected or deleted since. Nothing of the fee was stored.
 */
export class HandlesChangedError extends Error {
  constructor(readonly methods: readonly PayMethod[]) {
    super('payment details changed since the form was opened');
    this.name = 'HandlesChangedError';
  }
}

const quoted = (values: readonly (string | number)[]) =>
  values.map((value) => `'${value}'`).join(', ');

/**
 * Idempotent; runs under the dashboard schema lock.
 *
 * - `host_pay_handles`: where a host is paid, one row per host. Text to
 *   show and link; no login, token or account number of any kind.
 * - `event_fees`: one fee per Meetup event. `slug` is its pay address.
 * - `event_fee_payments`: one row per attendee who opened the pay page or
 *   was marked paid by the host, with their own code. Deleted with the fee.
 * - `event_fee_events`: the append-only trail of every change. It never
 *   holds a handle. It has no foreign key to the fee, because it outlives
 *   it; rows can only be deleted by the purge, a year after they were
 *   written.
 */
export const EVENT_FEE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_pay_handles (
  host_member_id TEXT PRIMARY KEY CHECK (host_member_id ~ ${MEETUP_ID_SQL}),
  venmo          TEXT CHECK (venmo ~ '^[A-Za-z0-9_-]{5,30}$'),
  paypal         TEXT CHECK (paypal ~ '^[A-Za-z0-9]{1,20}$'),
  zelle          TEXT CHECK (length(zelle) BETWEEN 1 AND 100 AND zelle ~ '^[a-z0-9._%+@-]+$'),
  cashapp        TEXT CHECK (cashapp ~ '^[A-Za-z][A-Za-z0-9_]{0,19}$'),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS event_fees (
  id                BIGSERIAL PRIMARY KEY,
  slug              TEXT NOT NULL UNIQUE CHECK (slug ~ '^[abcdefghjkmnpqrstuvwxyz2-9]{6}$'),
  meetup_event_id   TEXT NOT NULL UNIQUE CHECK (meetup_event_id ~ '^[0-9]{1,20}$'),
  host_member_id    TEXT NOT NULL CHECK (host_member_id ~ ${MEETUP_ID_SQL}),
  tracker_member_id TEXT CHECK (tracker_member_id ~ ${MEETUP_ID_SQL}),
  amount_cents      INTEGER NOT NULL CHECK (amount_cents BETWEEN ${AMOUNT_CENTS.min} AND ${AMOUNT_CENTS.max}),
  covers            TEXT NOT NULL CHECK (length(covers) BETWEEN 1 AND ${COVERS_MAX}),
  pay_by_days       INTEGER NOT NULL CHECK (pay_by_days IN (${PAY_BY_DAYS.join(', ')})),
  refund_line       TEXT NOT NULL CHECK (refund_line IN (${quoted(Object.keys(REFUND_LINES))})),
  methods           TEXT[] NOT NULL CHECK (
                      cardinality(methods) BETWEEN 1 AND ${PAY_METHODS.length}
                      AND methods <@ ARRAY[${quoted(PAY_METHODS)}]::TEXT[]),
  event_start       TIMESTAMPTZ NOT NULL,
  state             TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'removed')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (tracker_member_id IS NULL OR tracker_member_id <> host_member_id)
);
CREATE INDEX IF NOT EXISTS event_fees_host_idx ON event_fees (host_member_id, event_start);
CREATE INDEX IF NOT EXISTS event_fees_start_idx ON event_fees (event_start);
CREATE TABLE IF NOT EXISTS event_fee_payments (
  fee_id           BIGINT NOT NULL REFERENCES event_fees (id) ON DELETE CASCADE,
  meetup_member_id TEXT NOT NULL CHECK (meetup_member_id ~ ${MEETUP_ID_SQL}),
  code             TEXT NOT NULL UNIQUE CHECK (
                     code ~ '^[BCDFGHJKMNPQRSTVWXYZ2-9]{4}$' AND code ~ '[A-Z]' AND code ~ '[2-9]'),
  state            TEXT NOT NULL DEFAULT 'unpaid'
                   CHECK (state IN ('unpaid', 'says_paid', 'paid', 'refunded')),
  method           TEXT CHECK (method IN (${quoted(PAY_METHODS)}, 'cash')),
  people           INTEGER NOT NULL CHECK (people BETWEEN 1 AND ${PEOPLE_MAX}),
  amount_cents     INTEGER CHECK (amount_cents BETWEEN 0 AND ${AMOUNT_CENTS.max * PEOPLE_MAX}),
  opened_at        TIMESTAMPTZ,
  said_at          TIMESTAMPTZ,
  settled_at       TIMESTAMPTZ,
  PRIMARY KEY (fee_id, meetup_member_id)
);
-- These came after the table: when it was refunded, and, while someone pays
-- again after a refund, the refunded payment as it was, so that taking the
-- new one back can restore it; when the host said it never came; what
-- the person said they paid with, once the host has said otherwise; and a
-- count of the changes of state, which a press on the paid list carries. The
-- catalog read keeps a normal boot to a read: a bare ADD COLUMN IF NOT
-- EXISTS takes the table lock each time.
DO $do$
BEGIN
  IF (
    SELECT count(*) FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'event_fee_payments'
       AND column_name IN ('refunded_at', 'earlier', 'not_received_at', 'said_method', 'version')
  ) < 5 THEN
    ALTER TABLE event_fee_payments
      ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS earlier     JSONB,
      ADD COLUMN IF NOT EXISTS not_received_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS said_method TEXT CHECK (said_method IN (${quoted(PAY_METHODS)}, 'cash')),
      ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0;
  END IF;
END
$do$;
-- When the host took the event off Home. It came after the table too.
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'event_fees'
       AND column_name = 'off_home_at'
  ) THEN
    ALTER TABLE event_fees ADD COLUMN IF NOT EXISTS off_home_at TIMESTAMPTZ;
  END IF;
END
$do$;
CREATE TABLE IF NOT EXISTS event_fee_events (
  id               BIGSERIAL PRIMARY KEY,
  fee_id           BIGINT,
  action           TEXT NOT NULL CHECK (action IN (${quoted(FEE_ACTIONS)})),
  actor            TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 40),
  meetup_member_id TEXT CHECK (meetup_member_id ~ ${MEETUP_ID_SQL}),
  detail           TEXT CHECK (length(detail) <= ${DETAIL_MAX}),
  at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- A trail made before the last two actions gets the longer list, once.
DO $do$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'event_fee_events'::regclass
       AND conname = 'event_fee_events_action_check'
       AND pg_get_constraintdef(oid) NOT LIKE '%paid_how%'
  ) THEN
    ALTER TABLE event_fee_events
      DROP CONSTRAINT event_fee_events_action_check,
      ADD CONSTRAINT event_fee_events_action_check
        CHECK (action IN (${quoted(FEE_ACTIONS)}));
  END IF;
END
$do$;
CREATE INDEX IF NOT EXISTS event_fee_events_fee_idx ON event_fee_events (fee_id, id);
CREATE INDEX IF NOT EXISTS event_fee_events_at_idx ON event_fee_events (at);
-- Append-only. The one way a row leaves is the purge, which says so for its
-- own transaction only (SET LOCAL) and deletes by age.
CREATE OR REPLACE FUNCTION event_fee_events_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('event_fees.purging', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'event_fee_events is append-only';
END $fn$;
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE t.tgname = 'event_fee_events_append_only'
       AND c.relname = 'event_fee_events'
       AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())
  ) THEN
    CREATE TRIGGER event_fee_events_append_only
      BEFORE UPDATE OR DELETE ON event_fee_events
      FOR EACH ROW EXECUTE FUNCTION event_fee_events_append_only();
  END IF;
END
$do$;
`;

/** EVENT_FEE_SCHEMA_SQL in one transaction under the dashboard schema lock. */
export async function ensureEventFeeSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'event fee schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(EVENT_FEE_SCHEMA_SQL);
    },
    options,
  );
}

interface FeeRow {
  id: string;
  slug: string;
  meetup_event_id: string;
  host_member_id: string;
  tracker_member_id: string | null;
  amount_cents: number;
  covers: string;
  pay_by_days: number;
  refund_line: RefundLine;
  methods: PayMethod[];
  event_start: Date;
  state: 'active' | 'removed';
  off_home_at: Date | null;
}

interface PaymentRow {
  fee_id: string;
  meetup_member_id: string;
  code: string;
  state: PaymentState;
  method: PayMethod | 'cash' | null;
  people: number;
  amount_cents: number | null;
  opened_at: Date | null;
  said_at: Date | null;
  settled_at: Date | null;
  refunded_at: Date | null;
  not_received_at: Date | null;
  refunded_before: boolean;
  version: number;
}

const FEE_COLUMNS = `id, slug, meetup_event_id, host_member_id, tracker_member_id,
  amount_cents, covers, pay_by_days, refund_line, methods, event_start, state, off_home_at`;
/** Of the payments table, by the name `p`. */
const PAYMENT_COLUMNS = `p.fee_id, p.meetup_member_id, p.code, p.state, p.method,
  p.people, p.amount_cents, p.opened_at, p.said_at, p.settled_at, p.refunded_at,
  p.not_received_at, p.earlier IS NOT NULL AS refunded_before, p.version`;

/** In every statement that changes the state. */
const NEXT_VERSION = 'version = p.version + 1';

/** What a row stands for: what was recorded, or what they owe now. */
const ROW_CENTS = 'COALESCE(p.amount_cents, f.amount_cents * p.people)';
/**
 * Keeps a refunded payment while the person pays again (STEP_BACK), with
 * the refund before it inside, so each step back finds the one before.
 */
const KEEP_EARLIER = `earlier = CASE WHEN p.state = 'refunded' THEN jsonb_build_object(
               'people', p.people, 'amount_cents', p.amount_cents,
               'method', p.method, 'said_method', p.said_method,
               'said_at', p.said_at,
               'settled_at', p.settled_at, 'refunded_at', p.refunded_at,
               'earlier', p.earlier)
             ELSE p.earlier END`;
/** Each column before they paid: unpaid, or the earlier refund as it was. */
const BEFORE_PAYING = {
  state: `CASE WHEN p.earlier IS NULL THEN 'unpaid' ELSE 'refunded' END`,
  people: `COALESCE((p.earlier->>'people')::INTEGER, p.people)`,
  amount_cents: `(p.earlier->>'amount_cents')::INTEGER`,
  method: `p.earlier->>'method'`,
  said_method: `p.earlier->>'said_method'`,
  said_at: `(p.earlier->>'said_at')::TIMESTAMPTZ`,
  settled_at: `(p.earlier->>'settled_at')::TIMESTAMPTZ`,
  refunded_at: `(p.earlier->>'refunded_at')::TIMESTAMPTZ`,
  // With no refund before it this holds JSON's null, not SQL's.
  earlier: `NULLIF(p.earlier->'earlier', 'null'::JSONB)`,
};
const STEP_BACK = Object.entries(BEFORE_PAYING)
  .map(([column, before]) => `${column} = ${before}`)
  .join(', ');
/** Each column that changes when "paid" goes back to what they said. */
const AS_SAID: Record<string, string> = {
  state: `'says_paid'`,
  // Their own word, not the host's later answer to "Paid how?".
  method: 'COALESCE(p.said_method, p.method)',
  said_method: 'NULL',
  settled_at: 'NULL',
};
/** Undoing "paid": back to what they said, if they said it, else as above. */
const UNDO_PAID = Object.entries(BEFORE_PAYING)
  .map(([column, before]) => {
    const said = AS_SAID[column] ?? `p.${column}`;
    return `${column} = CASE WHEN p.said_at IS NOT NULL THEN ${said} ELSE ${before} END`;
  })
  .join(', ');

function toFee(row: FeeRow): EventFee {
  return {
    id: row.id,
    slug: row.slug,
    meetupEventId: row.meetup_event_id,
    hostMemberId: row.host_member_id,
    trackerMemberId: row.tracker_member_id,
    amountCents: row.amount_cents,
    covers: row.covers,
    payByDays: row.pay_by_days,
    refundLine: row.refund_line,
    // In the order the pages list them, whatever order they were stored in.
    methods: PAY_METHODS.filter((method) => row.methods.includes(method)),
    eventStart: row.event_start,
    state: row.state,
    offHomeAt: row.off_home_at,
  };
}

function toPayment(row: PaymentRow): FeePayment {
  return {
    feeId: row.fee_id,
    meetupMemberId: row.meetup_member_id,
    code: row.code,
    state: row.state,
    method: row.method,
    people: row.people,
    amountCents: row.amount_cents,
    openedAt: row.opened_at,
    saidAt: row.said_at,
    settledAt: row.settled_at,
    refundedAt: row.refunded_at,
    notReceivedAt: row.not_received_at,
    refundedBefore: row.refunded_before,
    version: row.version,
  };
}

function memberId(value: string): string {
  if (typeof value !== 'string' || !MEETUP_ID.test(value)) {
    throw new RangeError('not a Meetup member id');
  }
  return value;
}

function rowId(value: string): string {
  if (typeof value !== 'string' || !ROW_ID.test(value)) {
    throw new RangeError('not a fee id');
  }
  return value;
}

const isUniqueViolation = (error: unknown, constraint: string) =>
  (error as { code?: unknown }).code === '23505' &&
  (error as { constraint?: unknown }).constraint === constraint;

/** What a set or change is recorded as: the terms, never where to pay. */
function termsDetail(fee: NewEventFee): string {
  return `${dollars(fee.amountCents)}, due ${fee.payByDays} days before, ${fee.refundLine}, ${fee.methods.join('+')}`;
}

function storedHandle(
  method: PayMethod,
  handle: string | undefined,
): string | null {
  if (handle === undefined) {
    return null;
  }
  if (normalizeHandle(method, handle) !== handle) {
    throw new RangeError(`not a stored ${method} handle`);
  }
  return handle;
}

export interface EventFeeRepositoryOptions {
  newPayCode?: () => string;
  newSlug?: () => string;
}

/** Each change with both sides as the table has them: null for "none". */
function storedChanges(changes: HandleChanges) {
  return PAY_METHODS.flatMap((method) => {
    const change = changes[method];
    return change === undefined
      ? []
      : [
          {
            method,
            from: change.from ?? null,
            to: storedHandle(method, change.to),
          },
        ];
  });
}

/**
 * Applies the changes to one host's handles, inside the caller's
 * transaction, and records what was deleted. When one of them is no longer
 * what `from` says, nothing is written and those are returned. One that
 * already is what it should be is fine, so the same press twice is.
 */
async function applyHandleChanges(
  client: Pick<pg.PoolClient, 'query'>,
  hostMemberId: string,
  changes: HandleChanges,
): Promise<PayMethod[]> {
  memberId(hostMemberId);
  const wanted = storedChanges(changes);
  if (wanted.length === 0) {
    return [];
  }
  // Takes the row, or makes an empty one, so that two tabs, or a fee being
  // saved and a change on My payment details, go one after the other.
  const {
    rows: [row],
  } = await client.query<Record<PayMethod, string | null>>(
    `INSERT INTO host_pay_handles AS h (host_member_id) VALUES ($1)
     ON CONFLICT (host_member_id) DO UPDATE SET updated_at = h.updated_at
     RETURNING venmo, paypal, zelle, cashapp`,
    [hostMemberId],
  );
  const open = wanted.filter(({ method, to }) => row[method] !== to);
  const stale = open
    .filter(({ method, from }) => row[method] !== from)
    .map(({ method }) => method);
  const next = { ...row };
  if (stale.length === 0) {
    open.forEach(({ method, to }) => {
      next[method] = to;
    });
  }
  if (PAY_METHODS.every((method) => next[method] === null)) {
    await client.query(
      'DELETE FROM host_pay_handles WHERE host_member_id = $1',
      [hostMemberId],
    );
  } else if (stale.length === 0 && open.length > 0) {
    await client.query(
      `UPDATE host_pay_handles
          SET venmo = $2, paypal = $3, zelle = $4, cashapp = $5,
              updated_at = now()
        WHERE host_member_id = $1`,
      [hostMemberId, ...PAY_METHODS.map((method) => next[method])],
    );
  }
  const gone = open.filter(({ to }) => to === null);
  if (stale.length === 0 && gone.length > 0) {
    await client.query(
      `INSERT INTO event_fee_events (action, actor, detail)
       VALUES ('handles_delete', $1, $2)`,
      [hostMemberId, gone.map(({ method }) => method).join('+')],
    );
  }
  return stale;
}

/** Fees, handles, payment rows and their trail, on the dashboard pool. */
export class PostgresEventFeeRepository {
  private static singleton: Promise<PostgresEventFeeRepository> | undefined;

  private readonly newPayCode: () => string;

  private readonly newSlug: () => string;

  constructor(
    private readonly pool: pg.Pool,
    options: EventFeeRepositoryOptions = {},
  ) {
    this.newPayCode = options.newPayCode ?? (() => newPayCode());
    this.newSlug = options.newSlug ?? (() => newSlug());
  }

  static instance(): Promise<PostgresEventFeeRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureEventFeeSchema(pool);
        return new PostgresEventFeeRepository(pool);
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
   * On the same pool, for a read that every page asks for: it makes no table
   * and waits for none. Only for handlesOf with a limit, which reads a
   * missing table as nothing saved.
   */
  static withoutSchema(): PostgresEventFeeRepository {
    return new PostgresEventFeeRepository(dashboardPoolOnly());
  }

  /**
   * With a limit (the menu, on every page) the database ends a late read
   * itself, so the connection goes back to the pages; and a table that is
   * not there yet means nothing is saved.
   */
  async handlesOf(hostMemberId: string, limit?: ReadLimit): Promise<Handles> {
    memberId(hostMemberId);
    let rows: Record<PayMethod, string | null>[];
    try {
      ({ rows } = await limitedRead<Record<PayMethod, string | null>>(
        this.pool,
        'payment details read',
        limit,
        `SELECT venmo, paypal, zelle, cashapp FROM host_pay_handles
          WHERE host_member_id = $1`,
        [hostMemberId],
      ));
    } catch (error: unknown) {
      if (limit && (error as { code?: string }).code === '42P01') {
        return {};
      }
      throw error;
    }
    const handles: Handles = {};
    for (const method of PAY_METHODS) {
      const value = rows[0]?.[method];
      if (typeof value === 'string') {
        handles[method] = value;
      }
    }
    return handles;
  }

  /**
   * Adds or replaces the handles given, and leaves every other one as it
   * is: a method that is not in `handles` is never blanked, so saving one
   * fee cannot strip a handle another fee of this host shows. Only
   * changeHandles and deleteHandles remove one. Each must be in its stored
   * form.
   */
  async saveHandles(hostMemberId: string, handles: Handles): Promise<void> {
    memberId(hostMemberId);
    const values = PAY_METHODS.map((method) =>
      storedHandle(method, handles[method]),
    );
    if (values.every((value) => value === null)) {
      return;
    }
    await this.pool.query(
      `INSERT INTO host_pay_handles AS h (host_member_id, venmo, paypal, zelle, cashapp)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (host_member_id) DO UPDATE
         SET venmo = COALESCE(EXCLUDED.venmo, h.venmo),
             paypal = COALESCE(EXCLUDED.paypal, h.paypal),
             zelle = COALESCE(EXCLUDED.zelle, h.zelle),
             cashapp = COALESCE(EXCLUDED.cashapp, h.cashapp),
             updated_at = now()`,
      [hostMemberId, ...values],
    );
  }

  /**
   * The host changes their own handles: corrects, adds or deletes the ones
   * named in `changes`, and leaves the others. All or nothing: 'changed',
   * and nothing is stored, when one of them is no longer what their page
   * showed (another tab). One that already is what they want is fine, so
   * the same press twice is. The trail names a deleted way to pay, never
   * the handle.
   */
  async changeHandles(
    hostMemberId: string,
    changes: HandleChanges,
  ): Promise<'saved' | 'changed'> {
    memberId(hostMemberId);
    return inDashboardTransaction(
      this.pool,
      'own payment details transaction',
      async (client) => {
        const stale = await applyHandleChanges(client, hostMemberId, changes);
        return stale.length > 0 ? 'changed' : 'saved';
      },
    );
  }

  /** Recorded once, and only when there was something to delete. */
  async deleteHandles(hostMemberId: string): Promise<void> {
    memberId(hostMemberId);
    await this.pool.query(
      `WITH gone AS (
         DELETE FROM host_pay_handles WHERE host_member_id = $1
         RETURNING host_member_id)
       INSERT INTO event_fee_events (action, actor)
       SELECT 'handles_delete', host_member_id FROM gone`,
      [hostMemberId],
    );
  }

  async feeForEvent(meetupEventId: string): Promise<EventFee | undefined> {
    if (typeof meetupEventId !== 'string' || !EVENT_ID.test(meetupEventId)) {
      return undefined;
    }
    const { rows } = await this.pool.query<FeeRow>(
      `SELECT ${FEE_COLUMNS} FROM event_fees WHERE meetup_event_id = $1`,
      [meetupEventId],
    );
    return rows[0] ? toFee(rows[0]) : undefined;
  }

  /**
   * The fee of each of these events that has one, whoever set it and
   * removed or not: a removed fee still belongs to its host, so another
   * host of the event is not offered to add one.
   */
  async feesForEvents(
    meetupEventIds: readonly string[],
    limit?: ReadLimit,
  ): Promise<EventFee[]> {
    const ids = meetupEventIds.filter(
      (id) => typeof id === 'string' && EVENT_ID.test(id),
    );
    if (ids.length === 0) {
      return [];
    }
    const { rows } = await limitedRead<FeeRow>(
      this.pool,
      'event fees read',
      limit,
      `SELECT ${FEE_COLUMNS} FROM event_fees
        WHERE meetup_event_id = ANY($1::TEXT[])
        ORDER BY event_start, id`,
      [ids],
    );
    return rows.map(toFee);
  }

  /** Removed fees too: their address says so rather than vanishing. */
  async feeBySlug(slug: string): Promise<EventFee | undefined> {
    if (typeof slug !== 'string' || !isSlug(slug)) {
      return undefined;
    }
    const { rows } = await this.pool.query<FeeRow>(
      `SELECT ${FEE_COLUMNS} FROM event_fees WHERE slug = $1`,
      [slug],
    );
    return rows[0] ? toFee(rows[0]) : undefined;
  }

  /** The host's active fees, soonest event first. */
  async feesOfHost(hostMemberId: string): Promise<EventFee[]> {
    memberId(hostMemberId);
    const { rows } = await this.pool.query<FeeRow>(
      `SELECT ${FEE_COLUMNS} FROM event_fees
        WHERE host_member_id = $1 AND state = 'active'
        ORDER BY event_start, id`,
      [hostMemberId],
    );
    return rows.map(toFee);
  }

  /**
   * The host's fees that can have something to settle: the active ones, and
   * removed ones that somebody paid, or says they paid.
   */
  async feesToSettle(hostMemberId: string): Promise<EventFee[]> {
    memberId(hostMemberId);
    const { rows } = await this.pool.query<FeeRow>(
      `SELECT ${FEE_COLUMNS} FROM event_fees
        WHERE host_member_id = $1
          AND (state = 'active' OR EXISTS (
            SELECT 1 FROM event_fee_payments p
             WHERE p.fee_id = event_fees.id AND p.state <> 'unpaid'))
        ORDER BY event_start, id`,
      [hostMemberId],
    );
    return rows.map(toFee);
  }

  /**
   * The host takes an event that is over off Home. `seen` is when the page
   * they pressed on was made: who says they paid after that brings it back
   * (afterEvent). Not in the trail: it changes nobody's payment.
   */
  async takeOffHome(
    feeId: string,
    actor: string,
    seen: Date,
  ): Promise<boolean> {
    rowId(feeId);
    memberId(actor);
    if (!(seen instanceof Date) || Number.isNaN(seen.getTime())) {
      throw new RangeError('not a time');
    }
    const { rowCount } = await this.pool.query(
      `UPDATE event_fees
          SET off_home_at = GREATEST(off_home_at, LEAST($3::TIMESTAMPTZ, now()))
        WHERE id = $1 AND host_member_id = $2`,
      [feeId, actor, seen],
    );
    return rowCount === 1;
  }

  /**
   * Creates or changes the event's fee. Throws FeeOwnerError when another
   * host owns it, removed or not. The caller has already checked that
   * `actor` hosts the event; this only keeps one owner per event.
   *
   * With `handles`, those of the host's handles are saved in the same
   * transaction: the fee and the handles it shows are both stored or
   * neither is. Throws HandlesChangedError when one it would write is no
   * longer what the form showed (`from`), so an old form never brings back
   * a deleted handle or undoes a correction. Others are left alone.
   */
  async setFee(
    input: NewEventFee,
    actor: string,
    handles: HandleChanges = {},
  ): Promise<EventFee> {
    memberId(input.hostMemberId);
    memberId(actor);
    if (!EVENT_ID.test(input.meetupEventId)) {
      throw new RangeError('not a Meetup event id');
    }
    return inDashboardTransaction(
      this.pool,
      'event fee set transaction',
      async (client) => {
        // One writer per event, so two first saves cannot both insert.
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtextextended('event-fee:' || $1, 0))`,
          [input.meetupEventId],
        );
        // On this transaction's client, and first: whatever refuses the
        // fee below (another host's, a bad term) takes the handles back
        // with it. On the pool they would be saved for a fee that was not.
        const stale = await applyHandleChanges(
          client,
          input.hostMemberId,
          handles,
        );
        if (stale.length > 0) {
          throw new HandlesChangedError(stale);
        }
        const existing = await client.query<FeeRow>(
          `SELECT ${FEE_COLUMNS} FROM event_fees WHERE meetup_event_id = $1`,
          [input.meetupEventId],
        );
        const terms = [
          input.amountCents,
          input.covers,
          input.payByDays,
          input.refundLine,
          input.methods,
          input.eventStart,
        ];
        let row: FeeRow;
        let action: FeeAction;
        if (existing.rows[0]) {
          if (existing.rows[0].host_member_id !== input.hostMemberId) {
            throw new FeeOwnerError();
          }
          action = existing.rows[0].state === 'active' ? 'change' : 'set';
          ({
            rows: [row],
          } = await client.query<FeeRow>(
            `UPDATE event_fees
                SET amount_cents = $2, covers = $3, pay_by_days = $4,
                    refund_line = $5, methods = $6, event_start = $7,
                    state = 'active', off_home_at = NULL, updated_at = now()
              WHERE id = $1
            RETURNING ${FEE_COLUMNS}`,
            [existing.rows[0].id, ...terms],
          ));
        } else {
          action = 'set';
          row = await this.insertFee(client, input, terms);
        }
        await client.query(
          `INSERT INTO event_fee_events (fee_id, action, actor, detail)
           VALUES ($1, $2, $3, $4)`,
          [row.id, action, actor, termsDetail(input).slice(0, DETAIL_MAX)],
        );
        return toFee(row);
      },
    );
  }

  /** A slug that is taken is drawn again, up to DRAWS times. */
  private async insertFee(
    client: pg.PoolClient,
    input: NewEventFee,
    terms: unknown[],
  ): Promise<FeeRow> {
    for (let attempt = 0; attempt < DRAWS; attempt += 1) {
      /* eslint-disable no-await-in-loop */
      await client.query('SAVEPOINT fee_slug');
      try {
        const { rows } = await client.query<FeeRow>(
          `INSERT INTO event_fees (slug, meetup_event_id, host_member_id,
             amount_cents, covers, pay_by_days, refund_line, methods, event_start)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING ${FEE_COLUMNS}`,
          [this.newSlug(), input.meetupEventId, input.hostMemberId, ...terms],
        );
        await client.query('RELEASE SAVEPOINT fee_slug');
        return rows[0];
      } catch (error: unknown) {
        await client.query('ROLLBACK TO SAVEPOINT fee_slug');
        if (!isUniqueViolation(error, 'event_fees_slug_key')) {
          throw error;
        }
      }
      /* eslint-enable no-await-in-loop */
    }
    throw new Error('could not draw a free pay address');
  }

  /**
   * Keeps the stored start in step with the event's, which the host can
   * move on Meetup after setting the fee: the pay-by date is worked out
   * from the live start, but the 90-day purge reads this column. True when
   * it changed.
   */
  async refreshEventStart(feeId: string, eventStart: Date): Promise<boolean> {
    rowId(feeId);
    if (!(eventStart instanceof Date) || Number.isNaN(eventStart.getTime())) {
      throw new RangeError('not a start time');
    }
    const { rowCount } = await this.pool.query(
      `UPDATE event_fees SET event_start = $2
        WHERE id = $1 AND event_start IS DISTINCT FROM $2`,
      [feeId, eventStart],
    );
    return rowCount === 1;
  }

  /** True when `actor` owned an active fee and it is now removed. */
  async removeFee(feeId: string, actor: string): Promise<boolean> {
    rowId(feeId);
    memberId(actor);
    const { rowCount } = await this.pool.query(
      `WITH gone AS (
         UPDATE event_fees SET state = 'removed', updated_at = now()
          WHERE id = $1 AND host_member_id = $2 AND state = 'active'
         RETURNING id)
       INSERT INTO event_fee_events (fee_id, action, actor)
       SELECT id, 'remove', $2 FROM gone`,
      [feeId, actor],
    );
    return rowCount === 1;
  }

  /**
   * The attendee's row, created with a fresh code on first use; 'open' is
   * recorded once, with the row, in one statement. Later calls return the
   * same code and keep `people` current until they say they paid.
   */
  async openPayment(
    feeId: string,
    meetupMemberId: string,
    people: number,
  ): Promise<FeePayment> {
    rowId(feeId);
    memberId(meetupMemberId);
    if (!Number.isInteger(people) || people < 1 || people > PEOPLE_MAX) {
      throw new RangeError('people out of range');
    }
    const existing = await this.pool.query<PaymentRow>(
      `UPDATE event_fee_payments p
          SET people = CASE WHEN p.state = 'unpaid' THEN $3 ELSE p.people END
         FROM event_fees f
        WHERE p.fee_id = $1 AND p.meetup_member_id = $2
          AND f.id = p.fee_id AND f.state = 'active'
      RETURNING ${PAYMENT_COLUMNS}`,
      [feeId, meetupMemberId, people],
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      return toPayment(
        row.opened_at === null
          ? { ...row, opened_at: await this.noteOpened(feeId, meetupMemberId) }
          : row,
      );
    }
    const made = await this.withFreshCode(async (code) => {
      const { rows } = await this.pool.query<PaymentRow>(
        `WITH made AS (
             INSERT INTO event_fee_payments AS p (fee_id, meetup_member_id, code, people, opened_at)
             SELECT id, $2, $3, $4, now() FROM event_fees
              WHERE id = $1 AND state = 'active'
             ON CONFLICT (fee_id, meetup_member_id) DO NOTHING
             RETURNING ${PAYMENT_COLUMNS}),
           noted AS (
             INSERT INTO event_fee_events (fee_id, action, actor, meetup_member_id)
             SELECT fee_id, 'open', meetup_member_id, meetup_member_id FROM made)
           SELECT * FROM made`,
        [feeId, meetupMemberId, code, people],
      );
      return rows[0];
    });
    if (made) {
      return toPayment(made);
    }
    // Nothing inserted: another request made the row first, or there is no
    // active fee.
    const { rows } = await this.pool.query<PaymentRow>(
      `SELECT ${PAYMENT_COLUMNS}
         FROM event_fee_payments p JOIN event_fees f ON f.id = p.fee_id
        WHERE p.fee_id = $1 AND p.meetup_member_id = $2 AND f.state = 'active'`,
      [feeId, meetupMemberId],
    );
    if (!rows[0]) {
      throw new Error('no active fee to open a payment for');
    }
    return toPayment(rows[0]);
  }

  /**
   * The first time someone the host had already marked paid opens the page:
   * recorded once, like any other opening.
   */
  private async noteOpened(
    feeId: string,
    meetupMemberId: string,
  ): Promise<Date> {
    const { rows } = await this.pool.query<{ opened_at: Date }>(
      `WITH opened AS (
         UPDATE event_fee_payments SET opened_at = now()
          WHERE fee_id = $1 AND meetup_member_id = $2 AND opened_at IS NULL
         RETURNING fee_id, meetup_member_id, opened_at),
       noted AS (
         INSERT INTO event_fee_events (fee_id, action, actor, meetup_member_id)
         SELECT fee_id, 'open', meetup_member_id, meetup_member_id FROM opened)
       SELECT opened_at FROM opened`,
      [feeId, meetupMemberId],
    );
    return rows[0]?.opened_at ?? new Date();
  }

  /** Runs `insert` with a new code, again with another while it is taken. */
  private async withFreshCode<T>(
    insert: (code: string) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < DRAWS; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return await insert(this.newPayCode());
      } catch (error: unknown) {
        if (!isUniqueViolation(error, 'event_fee_payments_code_key')) {
          throw error;
        }
      }
    }
    throw new Error('could not draw a free payment code');
  }

  /**
   * One press on the paid list, by the fee's own host. True when it changed
   * the row; false when the row was not as the presser saw it (its state,
   * amount, people or version), or the fee is not theirs, and then nothing is
   * changed or recorded.
   *
   * The change and its trail row are one statement that holds only while
   * the row is still what they saw, so of two presses at once one counts.
   * The trail row carries the amount.
   * - confirm keeps the amount recorded when they said they paid.
   * - mark-paid records what the fee comes to now. Someone who never opened
   *   the pay page has no row yet: marking them paid makes it, with a code.
   *   After a refund it is a new payment.
   * - undo puts back what was there before: a refund goes back to paid;
   *   paid, to "says paid" with how they said they paid; and otherwise to
   *   unpaid, or to the refund that came before.
   * - not-received takes back what the person said: to unpaid, or to the
   *   refund that came before, with a note of when.
   *
   * A removed fee can still be settled; nobody new is added to it.
   */
  async tick(input: Tick): Promise<boolean> {
    const { feeId, meetupMemberId, actor, action, expect } = input;
    const { people, amountCents, version } = input;
    rowId(feeId);
    memberId(meetupMemberId);
    memberId(actor);
    if (!Number.isInteger(people) || people < 1 || people > PEOPLE_MAX) {
      throw new RangeError('people out of range');
    }
    if (!Number.isInteger(amountCents)) {
      throw new RangeError('not an amount');
    }
    if (!Number.isInteger(version)) {
      throw new RangeError('not a version');
    }
    if (!TICK_FROM[action].includes(expect)) {
      return false;
    }
    const marking = action === 'mark-paid';
    const change = {
      confirm: `state = 'paid', settled_at = now(), amount_cents = ${ROW_CENTS}`,
      'mark-paid': `state = 'paid', settled_at = now(), people = $6::INTEGER,
             amount_cents = $7::INTEGER, method = NULL, said_method = NULL, said_at = NULL,
             refunded_at = NULL, ${KEEP_EARLIER}`,
      undo:
        expect === 'refunded'
          ? `state = 'paid', refunded_at = NULL`
          : UNDO_PAID,
      refund: `state = 'refunded', refunded_at = now()`,
      'not-received': `${STEP_BACK}, not_received_at = now()`,
    }[action];
    const { rowCount } = await this.pool.query(
      `WITH ticked AS (
         UPDATE event_fee_payments p SET ${change}, ${NEXT_VERSION}
           FROM event_fees f
          WHERE p.fee_id = $1 AND p.meetup_member_id = $2 AND p.state = $4
            AND p.version = $9::INTEGER
            AND f.id = p.fee_id AND f.host_member_id = $3
            AND ${
              marking
                ? 'f.amount_cents * $6::INTEGER = $7::INTEGER'
                : `p.people = $6::INTEGER AND ${ROW_CENTS} = $7::INTEGER`
            }
         RETURNING p.fee_id, p.meetup_member_id)
       INSERT INTO event_fee_events (fee_id, action, actor, meetup_member_id, detail)
       SELECT fee_id, $5, $3, meetup_member_id, $8 FROM ticked`,
      [
        feeId,
        meetupMemberId,
        actor,
        expect,
        action.replace('-', '_'),
        people,
        amountCents,
        `${action === 'undo' ? `from ${expect}, ` : ''}${amountCents} cents`,
        version,
      ],
    );
    if (rowCount === 1) {
      return true;
    }
    // A row that is not there yet has no change to its name.
    if (!marking || expect !== 'unpaid' || version !== 0) {
      return false;
    }
    return this.withFreshCode(async (code) => {
      const made = await this.pool.query(
        `WITH made AS (
           INSERT INTO event_fee_payments
             (fee_id, meetup_member_id, code, state, people, amount_cents, settled_at, version)
           SELECT id, $2, $5, 'paid', $4::INTEGER, amount_cents * $4::INTEGER, now(), 1
             FROM event_fees
            WHERE id = $1 AND host_member_id = $3 AND state = 'active'
              AND amount_cents * $4::INTEGER = $6::INTEGER
           ON CONFLICT (fee_id, meetup_member_id) DO NOTHING
           RETURNING fee_id, meetup_member_id, amount_cents)
         INSERT INTO event_fee_events (fee_id, action, actor, meetup_member_id, detail)
         SELECT fee_id, 'mark_paid', $3, meetup_member_id, amount_cents || ' cents'
           FROM made`,
        [feeId, meetupMemberId, actor, people, code, amountCents],
      );
      return made.rowCount === 1;
    });
  }

  /**
   * How a paid row was paid, by the fee's own host: cash, or a way the fee
   * takes. True when the row says so now, also when it already did (then
   * nothing is recorded); false when the row is not as the presser saw it.
   * What the person said they paid with is kept for undo. The version stays:
   * it is the same payment, and `seen` guards the answer.
   */
  async setPaidHow(input: PaidHow): Promise<boolean> {
    const { feeId, meetupMemberId, actor, method, seen } = input;
    const { people, amountCents, version } = input;
    rowId(feeId);
    memberId(meetupMemberId);
    memberId(actor);
    if (method !== 'cash' && !PAY_METHODS.includes(method)) {
      throw new RangeError('not a way to pay');
    }
    if (!Number.isInteger(people) || !Number.isInteger(amountCents)) {
      throw new RangeError('not an amount');
    }
    if (!Number.isInteger(version)) {
      throw new RangeError('not a version');
    }
    const asSeen = `p.fee_id = $1 AND p.meetup_member_id = $2 AND p.state = 'paid'
            AND f.id = p.fee_id AND f.host_member_id = $3
            AND p.people = $4::INTEGER AND ${ROW_CENTS} = $5::INTEGER
            AND p.version = $7::INTEGER`;
    const row = [
      feeId,
      meetupMemberId,
      actor,
      people,
      amountCents,
      method,
      version,
    ];
    const { rowCount } = await this.pool.query(
      `WITH told AS (
         UPDATE event_fee_payments p
            SET method = $6,
                said_method = CASE WHEN p.said_at IS NOT NULL
                  THEN COALESCE(p.said_method, p.method) END
           FROM event_fees f
          WHERE ${asSeen} AND p.method IS NOT DISTINCT FROM $8
            AND p.method IS DISTINCT FROM $6
            AND ($6 = 'cash' OR $6 = ANY (f.methods))
         RETURNING p.fee_id, p.meetup_member_id)
       INSERT INTO event_fee_events (fee_id, action, actor, meetup_member_id, detail)
       SELECT fee_id, 'paid_how', $3, meetup_member_id, $9 FROM told`,
      [...row, seen, `${seen ?? 'not said'} to ${method}`],
    );
    if (rowCount === 1) {
      return true;
    }
    const same = await this.pool.query(
      `SELECT 1 FROM event_fee_payments p, event_fees f
        WHERE ${asSeen} AND p.method = $6`,
      row,
    );
    return same.rowCount === 1;
  }

  /** One attendee's row: they opened the pay page, or were marked paid. */
  async paymentOf(
    feeId: string,
    meetupMemberId: string,
  ): Promise<FeePayment | undefined> {
    rowId(feeId);
    memberId(meetupMemberId);
    const { rows } = await this.pool.query<PaymentRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM event_fee_payments p
        WHERE fee_id = $1 AND meetup_member_id = $2`,
      [feeId, meetupMemberId],
    );
    return rows[0] ? toPayment(rows[0]) : undefined;
  }

  /**
   * "I've paid", by the attendee: unpaid becomes says_paid, with how they
   * paid and `amountCents`, and the trail row, with both, is written in the
   * same statement. It is their word only; the host's tick is what makes a
   * row paid. After a refund they can say it again. Saying it twice changes
   * nothing ('already'); a row the host has marked paid is not touched
   * ('settled'); no row, or a fee that is removed, is 'none'. When
   * `amountCents`, what they saw, is not what `people` owe now, nothing is
   * changed or recorded ('changed').
   */
  async sayPaid(
    feeId: string,
    meetupMemberId: string,
    method: PayMethod,
    people: number,
    amountCents: number,
  ): Promise<'said' | 'already' | 'settled' | 'changed' | 'none'> {
    rowId(feeId);
    memberId(meetupMemberId);
    if (!Number.isInteger(people) || people < 1 || people > PEOPLE_MAX) {
      throw new RangeError('people out of range');
    }
    if (!PAY_METHODS.includes(method)) {
      throw new RangeError('not a way to pay');
    }
    if (!Number.isInteger(amountCents)) {
      throw new RangeError('not an amount');
    }
    const { rowCount } = await this.pool.query(
      `WITH said AS (
         UPDATE event_fee_payments p
            SET state = 'says_paid', method = $3, said_method = NULL,
                said_at = now(), not_received_at = NULL,
                people = $4::INTEGER, amount_cents = $5::INTEGER,
                settled_at = NULL, refunded_at = NULL, ${KEEP_EARLIER},
                ${NEXT_VERSION}
           FROM event_fees f
          WHERE p.fee_id = $1 AND p.meetup_member_id = $2
            AND p.state IN ('unpaid', 'refunded')
            AND f.id = p.fee_id AND f.state = 'active'
            AND f.amount_cents * $4::INTEGER = $5::INTEGER
         RETURNING p.fee_id, p.meetup_member_id)
       INSERT INTO event_fee_events (fee_id, action, actor, meetup_member_id, detail)
       SELECT fee_id, 'say_paid', meetup_member_id, meetup_member_id, $6 FROM said`,
      [
        feeId,
        meetupMemberId,
        method,
        people,
        amountCents,
        `${method}, ${amountCents} cents`,
      ],
    );
    if (rowCount === 1) {
      return 'said';
    }
    const state = await this.stateOf(feeId, meetupMemberId);
    if (state === undefined) {
      return 'none';
    }
    if (state === 'says_paid') {
      return 'already';
    }
    // Still to be paid: only the amount can have stood in the way.
    return state === 'paid' ? 'settled' : 'changed';
  }

  /**
   * Taking "I've paid" back: says_paid becomes unpaid, or the refund that
   * came before. Once the host has
   * settled the row it is theirs to change, not the attendee's ('settled').
   */
  async unsay(
    feeId: string,
    meetupMemberId: string,
  ): Promise<'unsaid' | 'already' | 'settled' | 'none'> {
    rowId(feeId);
    memberId(meetupMemberId);
    const { rowCount } = await this.pool.query(
      `WITH back AS (
         UPDATE event_fee_payments p
            SET ${STEP_BACK}, ${NEXT_VERSION}
           FROM event_fees f
          WHERE p.fee_id = $1 AND p.meetup_member_id = $2 AND p.state = 'says_paid'
            AND f.id = p.fee_id AND f.state = 'active'
         RETURNING p.fee_id, p.meetup_member_id)
       INSERT INTO event_fee_events (fee_id, action, actor, meetup_member_id)
       SELECT fee_id, 'unsay', meetup_member_id, meetup_member_id FROM back`,
      [feeId, meetupMemberId],
    );
    if (rowCount === 1) {
      return 'unsaid';
    }
    const state = await this.stateOf(feeId, meetupMemberId);
    if (state === 'unpaid') {
      return 'already';
    }
    return state === 'paid' || state === 'refunded' ? 'settled' : 'none';
  }

  /** Why a say or unsay changed nothing: the row's state, on an active fee. */
  private async stateOf(
    feeId: string,
    meetupMemberId: string,
  ): Promise<PaymentState | undefined> {
    const { rows } = await this.pool.query<{ state: PaymentState }>(
      `SELECT p.state FROM event_fee_payments p JOIN event_fees f ON f.id = p.fee_id
        WHERE p.fee_id = $1 AND p.meetup_member_id = $2 AND f.state = 'active'`,
      [feeId, meetupMemberId],
    );
    return rows[0]?.state;
  }

  async paymentsOf(feeId: string, limit?: ReadLimit): Promise<FeePayment[]> {
    rowId(feeId);
    const { rows } = await limitedRead<PaymentRow>(
      this.pool,
      'fee payments read',
      limit,
      `SELECT ${PAYMENT_COLUMNS} FROM event_fee_payments p
        WHERE fee_id = $1 ORDER BY opened_at, meetup_member_id`,
      [feeId],
    );
    return rows.map(toPayment);
  }

  async auditOf(feeId: string): Promise<FeeAuditRow[]> {
    rowId(feeId);
    const { rows } = await this.pool.query<{
      action: FeeAction;
      actor: string;
      meetup_member_id: string | null;
      detail: string | null;
      at: Date;
    }>(
      `SELECT action, actor, meetup_member_id, detail, at FROM event_fee_events
        WHERE fee_id = $1 ORDER BY id`,
      [feeId],
    );
    return rows.map((row) => ({
      action: row.action,
      actor: row.actor,
      meetupMemberId: row.meetup_member_id,
      detail: row.detail,
      at: row.at,
    }));
  }

  /**
   * Deletes fees whose event started over FEE_KEEP_DAYS ago, with their
   * payment rows, and trail rows written over FEE_AUDIT_KEEP_DAYS ago.
   * Handles stay: they are the host's own profile, deleted by the host.
   */
  async purge(now: Date): Promise<{ fees: number; auditRows: number }> {
    const day = 24 * 60 * 60 * 1000;
    return inDashboardTransaction(
      this.pool,
      'event fee purge transaction',
      async (client) => {
        const fees = await client.query(
          'DELETE FROM event_fees WHERE event_start < $1',
          [new Date(now.getTime() - FEE_KEEP_DAYS * day)],
        );
        await client.query(`SET LOCAL event_fees.purging = 'on'`);
        const audit = await client.query(
          'DELETE FROM event_fee_events WHERE at < $1',
          [new Date(now.getTime() - FEE_AUDIT_KEEP_DAYS * day)],
        );
        await client.query(`SET LOCAL event_fees.purging = 'off'`);
        return { fees: fees.rowCount ?? 0, auditRows: audit.rowCount ?? 0 };
      },
    );
  }
}
