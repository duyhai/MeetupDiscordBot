import pg from 'pg';

import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';

const MEETUP_ID_SQL = `'^[1-9][0-9]{0,19}$'`;
const ROW_ID = /^[1-9][0-9]{0,17}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Each note, in characters. */
export const FEEDBACK_NOTE_MAX = 1000;
/** "Ask again" keeps an ask open at least this long. */
export const ASK_AGAIN_OPEN_DAYS = 7;
/** One "Ask again" per ask in this long. */
export const ASK_AGAIN_EVERY_MS = DAY_MS;
/** How many times leadership can ask one person again about one event. */
export const ASK_AGAIN_MAX = 2;
/** Nobody is asked again about an event this many days old or more. */
export const ASK_AGAIN_UNTIL_DAYS = 30;

/** Feedback is deleted this many months after its event (Hai, 2026-12-23). */
export const FEEDBACK_KEPT_MONTHS = 12;

export const COMFORTS = ['yes', 'support', 'not-yet', 'absent'] as const;
/** "Would you be comfortable with them hosting on their own?" */
export type Comfort = (typeof COMFORTS)[number];

export interface NewAsk {
  eventId: string;
  eventTitle: string;
  eventAt: Date;
  /** The new host the question is about. */
  aboutId: string;
  /** The host who is asked. */
  askedId: string;
  closesAt: Date;
}

/**
 * What is kept about someone once feedback is deleted. feedback: a host
 * answered about them. cohost: they co-hosted, and nobody answered.
 */
export type KeptStep = 'feedback' | 'cohost';

/** One answer, without what it said. */
export interface RecentAnswer {
  aboutId: string;
  askedId: string;
  answeredAt: Date;
}

export interface FeedbackAsk extends NewAsk {
  id: string;
  toldAt: Date | null;
  remindedAt: Date | null;
  answer: Comfort | null;
  /** For leadership only. */
  privateNote: string | null;
  /** For the person it is about, and leadership. Kept as first saved. */
  sharedNote: string | null;
  sharedAt: Date | null;
  answeredAt: Date | null;
  version: number;
  /** How many times leadership asked again. */
  askedAgain: number;
}

/**
 * Idempotent; runs under the dashboard schema lock. One row per (event,
 * person it is about, person asked). cohost_feedback_start holds when the
 * feature first ran here: nothing is asked automatically about an event
 * before it. cohost_welcomes has one row per person welcomed after their
 * first co-hosted event, kept for good so nobody is welcomed twice;
 * cohost_welcome_start is empty until the first tick with the flag on.
 * cohost_steps_done is what purge() keeps (KeptStep), and nothing about the
 * event, who was asked or answered, what they said, or when.
 */
export const FEEDBACK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cohost_feedback_start (
  only_row   BOOLEAN PRIMARY KEY DEFAULT true CHECK (only_row),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO cohost_feedback_start DEFAULT VALUES ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS cohost_feedback (
  id               BIGSERIAL PRIMARY KEY,
  meetup_event_id  TEXT NOT NULL CHECK (length(meetup_event_id) BETWEEN 1 AND 64),
  event_title      TEXT NOT NULL,
  event_at         TIMESTAMPTZ NOT NULL,
  about_member_id  TEXT NOT NULL CHECK (about_member_id ~ ${MEETUP_ID_SQL}),
  asked_member_id  TEXT NOT NULL CHECK (asked_member_id ~ ${MEETUP_ID_SQL}),
  closes_at        TIMESTAMPTZ NOT NULL,
  told_at          TIMESTAMPTZ,
  reminded_at      TIMESTAMPTZ,
  asked_again_at   TIMESTAMPTZ,
  asked_again      INTEGER NOT NULL DEFAULT 0 CHECK (asked_again >= 0),
  answer           TEXT CHECK (answer IN ('yes', 'support', 'not-yet', 'absent')),
  private_note     TEXT CHECK (char_length(private_note) BETWEEN 1 AND ${FEEDBACK_NOTE_MAX}),
  shared_note      TEXT CHECK (char_length(shared_note) BETWEEN 1 AND ${FEEDBACK_NOTE_MAX}),
  shared_at        TIMESTAMPTZ,
  answered_at      TIMESTAMPTZ,
  version          INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (meetup_event_id, about_member_id, asked_member_id),
  CHECK (about_member_id <> asked_member_id),
  CHECK ((answer IS NULL) = (answered_at IS NULL)),
  CHECK ((shared_note IS NULL) = (shared_at IS NULL))
);
-- asked_again came after the table. The catalog read keeps a normal boot
-- to a read: a bare ADD COLUMN IF NOT EXISTS takes the table lock each time.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'cohost_feedback'
      AND column_name = 'asked_again'
  ) THEN
    ALTER TABLE cohost_feedback
      ADD COLUMN asked_again INTEGER NOT NULL DEFAULT 0 CHECK (asked_again >= 0);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS cohost_feedback_asked ON cohost_feedback (asked_member_id, closes_at);
CREATE INDEX IF NOT EXISTS cohost_feedback_about ON cohost_feedback (about_member_id);
CREATE TABLE IF NOT EXISTS cohost_welcome_start (
  only_row   BOOLEAN PRIMARY KEY DEFAULT true CHECK (only_row),
  started_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS cohost_welcomes (
  member_id   TEXT PRIMARY KEY CHECK (member_id ~ ${MEETUP_ID_SQL}),
  welcomed_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS cohost_steps_done (
  member_id TEXT NOT NULL CHECK (member_id ~ ${MEETUP_ID_SQL}),
  step      TEXT NOT NULL CHECK (step IN ('feedback', 'cohost')),
  PRIMARY KEY (member_id, step)
);
-- 'cohost' came after the table. Read first, for the same reason as above.
-- The CASE keeps the server from reading checks of tables in other schemas.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'cohost_steps_done'::regclass
      AND conname = 'cohost_steps_done_step_check'
      AND CASE WHEN conrelid = 'cohost_steps_done'::regclass
        THEN pg_get_constraintdef(oid) NOT LIKE '%cohost%' ELSE false END
  ) THEN
    ALTER TABLE cohost_steps_done
      DROP CONSTRAINT cohost_steps_done_step_check,
      ADD CONSTRAINT cohost_steps_done_step_check
        CHECK (step IN ('feedback', 'cohost'));
  END IF;
END $$;
`;

/** FEEDBACK_SCHEMA_SQL in one transaction under the dashboard schema lock. */
export async function ensureFeedbackSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'co-host feedback schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(FEEDBACK_SCHEMA_SQL);
    },
    options,
  );
}

interface Row {
  id: string;
  meetup_event_id: string;
  event_title: string;
  event_at: Date;
  about_member_id: string;
  asked_member_id: string;
  closes_at: Date;
  told_at: Date | null;
  reminded_at: Date | null;
  answer: Comfort | null;
  private_note: string | null;
  shared_note: string | null;
  shared_at: Date | null;
  answered_at: Date | null;
  version: number;
  asked_again: number;
}

const COLUMNS = `id, meetup_event_id, event_title, event_at, about_member_id,
  asked_member_id, closes_at, told_at, reminded_at, answer, private_note,
  shared_note, shared_at, answered_at, version, asked_again`;

const toAsk = (row: Row): FeedbackAsk => ({
  id: row.id,
  eventId: row.meetup_event_id,
  eventTitle: row.event_title,
  eventAt: row.event_at,
  aboutId: row.about_member_id,
  askedId: row.asked_member_id,
  closesAt: row.closes_at,
  toldAt: row.told_at,
  remindedAt: row.reminded_at,
  answer: row.answer,
  privateNote: row.private_note,
  sharedNote: row.shared_note,
  sharedAt: row.shared_at,
  answeredAt: row.answered_at,
  version: row.version,
  askedAgain: row.asked_again,
});

/** One ask about someone, as they may see it: whether it was answered, never how. */
export interface AskProgress {
  eventTitle: string;
  answered: boolean;
  closesAt: Date;
}

/** A note a host left for the person they co-hosted with. */
export interface SharedNote {
  eventTitle: string;
  eventAt: Date;
  /** The host who wrote it. */
  askedId: string;
  sharedNote: string;
  sharedAt: Date;
}

/** What hosts are asked about a new host they co-hosted with, and what they said. */
export class PostgresFeedbackRepository {
  private static singleton: Promise<PostgresFeedbackRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresFeedbackRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureFeedbackSchema(pool);
        return new PostgresFeedbackRepository(pool);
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
   * On the shared pool, without making this feature's tables: making them
   * records its start (cohost_feedback_start), which a purge with the flag
   * Off must not do.
   */
  static async withoutSchema(): Promise<PostgresFeedbackRepository> {
    return new PostgresFeedbackRepository(await dashboardPool());
  }

  /** When the schema was first made: events before this are never asked about automatically. */
  async startedAt(): Promise<Date> {
    const { rows } = await this.pool.query<{ started_at: Date }>(
      'SELECT started_at FROM cohost_feedback_start',
    );
    return rows[0].started_at;
  }

  /**
   * When welcomes started: `now` the first time this is called, and that
   * same moment ever after. Later than startedAt() where feedback ran
   * first, so nobody is welcomed for an event from before welcomes existed.
   */
  async welcomeStartedAt(now: Date): Promise<Date> {
    await this.pool.query(
      'INSERT INTO cohost_welcome_start (started_at) VALUES ($1) ON CONFLICT DO NOTHING',
      [now],
    );
    const { rows } = await this.pool.query<{ started_at: Date }>(
      'SELECT started_at FROM cohost_welcome_start',
    );
    return rows[0].started_at;
  }

  /**
   * True once per member, ever. Taken before the message goes out: a
   * restart in between loses that welcome, and never sends it twice.
   */
  async claimWelcome(memberId: string, now: Date): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO cohost_welcomes (member_id, welcomed_at) VALUES ($1, $2)
       ON CONFLICT (member_id) DO NOTHING`,
      [memberId, now],
    );
    return result.rowCount === 1;
  }

  /** Existing (event, about, asked) rows are left alone. Returns how many were new. */
  async add(asks: NewAsk[]): Promise<number> {
    if (asks.length === 0) {
      return 0;
    }
    const result = await this.pool.query(
      `INSERT INTO cohost_feedback
         (meetup_event_id, event_title, event_at, about_member_id, asked_member_id, closes_at)
       SELECT * FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::text[], $5::text[], $6::timestamptz[])
       ON CONFLICT (meetup_event_id, about_member_id, asked_member_id) DO NOTHING`,
      [
        asks.map((a) => a.eventId),
        asks.map((a) => a.eventTitle),
        asks.map((a) => a.eventAt),
        asks.map((a) => a.aboutId),
        asks.map((a) => a.askedId),
        asks.map((a) => a.closesAt),
      ],
    );
    return result.rowCount ?? 0;
  }

  /** Open, unanswered and not told yet. */
  async untold(now: Date): Promise<FeedbackAsk[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM cohost_feedback
        WHERE told_at IS NULL AND answer IS NULL AND closes_at > $1
        ORDER BY id`,
      [now],
    );
    return rows.map(toAsk);
  }

  /** Open, unanswered, told at or before `toldBefore`, not reminded. */
  async dueReminders(now: Date, toldBefore: Date): Promise<FeedbackAsk[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM cohost_feedback
        WHERE told_at <= $2 AND reminded_at IS NULL AND answer IS NULL AND closes_at > $1
        ORDER BY id`,
      [now, toldBefore],
    );
    return rows.map(toAsk);
  }

  /**
   * Marks them before the message goes out; returns the ids this call
   * marked, so two processes never both send. A reminder only after the
   * telling, and neither for an answered ask.
   */
  async claim(
    ids: string[],
    what: 'told' | 'reminded',
    now: Date,
  ): Promise<string[]> {
    const valid = ids.filter((id) => ROW_ID.test(id));
    if (valid.length === 0) {
      return [];
    }
    const { rows } = await this.pool.query<{ id: string }>(
      what === 'told'
        ? `UPDATE cohost_feedback SET told_at = $2
            WHERE id = ANY($1::bigint[]) AND told_at IS NULL AND answer IS NULL
            RETURNING id`
        : `UPDATE cohost_feedback SET reminded_at = $2
            WHERE id = ANY($1::bigint[]) AND told_at IS NOT NULL
              AND reminded_at IS NULL AND answer IS NULL
            RETURNING id`,
      [valid, now],
    );
    return rows.map((r) => r.id);
  }

  /** What this person can still answer or change, oldest event first. */
  async openFor(askedId: string, now: Date): Promise<FeedbackAsk[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM cohost_feedback
        WHERE asked_member_id = $1 AND closes_at > $2
        ORDER BY event_at, id`,
      [askedId, now],
    );
    return rows.map(toAsk);
  }

  async get(id: string): Promise<FeedbackAsk | undefined> {
    if (!ROW_ID.test(id)) {
      return undefined;
    }
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM cohost_feedback WHERE id = $1`,
      [id],
    );
    return rows[0] ? toAsk(rows[0]) : undefined;
  }

  /**
   * 'closed' for anyone but the person asked, an unknown ask, and after it
   * closed. The note for the co-host is kept as first saved: a later value
   * is ignored.
   */
  async answer(
    id: string,
    askedId: string,
    seenVersion: number,
    input: {
      answer: Comfort;
      privateNote: string | null;
      sharedNote: string | null;
    },
    now: Date,
  ): Promise<'saved' | 'stale' | 'closed'> {
    if (!ROW_ID.test(id)) {
      return 'closed';
    }
    const { rows } = await this.pool.query<{ saved: boolean }>(
      `WITH target AS (
         SELECT id, version FROM cohost_feedback
          WHERE id = $1 AND asked_member_id = $2 AND closes_at > $7
          FOR UPDATE
       ), saved AS (
         UPDATE cohost_feedback f
            SET answer = $4, private_note = $5, answered_at = $7,
                shared_note = COALESCE(f.shared_note, $6),
                shared_at = CASE WHEN f.shared_note IS NULL AND $6::text IS NOT NULL
                                 THEN $7 ELSE f.shared_at END,
                version = f.version + 1
           FROM target t
          WHERE f.id = t.id AND t.version = $3
          RETURNING f.id
       )
       SELECT EXISTS (SELECT 1 FROM saved) AS saved FROM target`,
      [
        id,
        askedId,
        seenVersion,
        input.answer,
        input.privateNote,
        input.sharedNote,
        now,
      ],
    );
    if (rows.length === 0) {
      return 'closed';
    }
    return rows[0].saved ? 'saved' : 'stale';
  }

  /**
   * How far the asks about one person are, newest event first, for their
   * own page. No answer, note or name leaves this method: only whether
   * each ask was answered.
   */
  async progressOf(memberId: string): Promise<AskProgress[]> {
    const { rows } = await this.pool.query<{
      event_title: string;
      answered: boolean;
      closes_at: Date;
    }>(
      `SELECT event_title, answer IS NOT NULL AS answered, closes_at
         FROM cohost_feedback
        WHERE about_member_id = $1
        ORDER BY event_at DESC, id`,
      [memberId],
    );
    return rows.map((row) => ({
      eventTitle: row.event_title,
      answered: row.answered,
      closesAt: row.closes_at,
    }));
  }

  /**
   * The notes hosts left for one person, newest first, for their own
   * page. Only the note: never the answer or what leadership was told.
   */
  async notesFor(memberId: string): Promise<SharedNote[]> {
    const { rows } = await this.pool.query<{
      event_title: string;
      event_at: Date;
      asked_member_id: string;
      shared_note: string;
      shared_at: Date;
    }>(
      `SELECT event_title, event_at, asked_member_id, shared_note, shared_at
         FROM cohost_feedback
        WHERE about_member_id = $1 AND shared_note IS NOT NULL
        ORDER BY shared_at DESC, id DESC`,
      [memberId],
    );
    return rows.map((row) => ({
      eventTitle: row.event_title,
      eventAt: row.event_at,
      askedId: row.asked_member_id,
      sharedNote: row.shared_note,
      sharedAt: row.shared_at,
    }));
  }

  /** Everything asked about these people. Newest event first. */
  async about(memberIds: string[]): Promise<FeedbackAsk[]> {
    if (memberIds.length === 0) {
      return [];
    }
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM cohost_feedback
        WHERE about_member_id = ANY($1::text[])
        ORDER BY event_at DESC, id`,
      [memberIds],
    );
    return rows.map(toAsk);
  }

  /**
   * Who answered about whom after `since`, latest first: never what was
   * said, so no note enters the path that only counts. For leadership's
   * count on staff Home; the caller checks who is looking.
   */
  async answeredSince(since: Date): Promise<RecentAnswer[]> {
    const { rows } = await this.pool.query<{
      about_member_id: string;
      asked_member_id: string;
      answered_at: Date;
    }>(
      `SELECT about_member_id, asked_member_id, answered_at
         FROM cohost_feedback
        WHERE answered_at > $1
        ORDER BY answered_at DESC, id`,
      [since],
    );
    return rows.map((row) => ({
      aboutId: row.about_member_id,
      askedId: row.asked_member_id,
      answeredAt: row.answered_at,
    }));
  }

  /**
   * Told and reminded are cleared, so the next tick tells them again, and
   * it stays open at least ASK_AGAIN_OPEN_DAYS more. At most ASK_AGAIN_MAX
   * times an ask ('limit' after that), once in ASK_AGAIN_EVERY_MS.
   * 'answered' also for an ask that does not exist.
   */
  async askAgain(
    id: string,
    now: Date,
  ): Promise<'asked' | 'too-soon' | 'limit' | 'answered'> {
    if (!ROW_ID.test(id)) {
      return 'answered';
    }
    const { rows } = await this.pool.query<{
      asked: boolean;
      asked_again: number;
    }>(
      `WITH target AS (
         SELECT id, asked_again_at, asked_again FROM cohost_feedback
          WHERE id = $1 AND answer IS NULL FOR UPDATE
       ), asked AS (
         UPDATE cohost_feedback f
            SET told_at = NULL, reminded_at = NULL, asked_again_at = $2,
                asked_again = f.asked_again + 1,
                closes_at = GREATEST(f.closes_at, $3::timestamptz)
           FROM target t
          WHERE f.id = t.id
            AND t.asked_again < $5
            AND (t.asked_again_at IS NULL OR t.asked_again_at <= $4)
          RETURNING f.id
       )
       SELECT EXISTS (SELECT 1 FROM asked) AS asked, asked_again FROM target`,
      [
        id,
        now,
        new Date(now.getTime() + ASK_AGAIN_OPEN_DAYS * DAY_MS),
        new Date(now.getTime() - ASK_AGAIN_EVERY_MS),
        ASK_AGAIN_MAX,
      ],
    );
    if (rows.length === 0) {
      return 'answered';
    }
    if (rows[0].asked) {
      return 'asked';
    }
    return rows[0].asked_again >= ASK_AGAIN_MAX ? 'limit' : 'too-soon';
  }

  /**
   * What purge() kept about someone. Read it after progressOf, so a purge
   * in between cannot hide both.
   */
  async stepsKept(memberId: string): Promise<KeptStep[]> {
    const { rows } = await this.pool.query<{ step: KeptStep }>(
      'SELECT step FROM cohost_steps_done WHERE member_id = $1',
      [memberId],
    );
    return rows.map((row) => row.step);
  }

  /**
   * Deletes every row whose event was more than FEEDBACK_KEPT_MONTHS ago:
   * the answer and both notes, answered or not. In the same statement it
   * keeps a KeptStep about each person (cohost_steps_done), so their steps
   * do not go back. Returns how many rows; 0 where the feature never ran.
   *
   * `coHosts` gives which of these members really co-hosted. It is asked
   * only about people nobody answered about, and when it rejects nothing is
   * deleted: the next day tries again. Someone it leaves out (their event
   * was cancelled, say) has nothing kept about them.
   *
   * Calendar months on the Pacific clock, so noon goes back to noon
   * whatever daylight saving did. On 29 February it goes back to the 28th;
   * an event on 29 February is kept until 1 March. Never later than the
   * database's own clock allows, so a fast server clock deletes nothing
   * early. The pages work out the same moment in feedbackGoneBefore.
   */
  async purge(
    now: Date,
    coHosts: (memberIds: string[]) => Promise<string[]>,
  ): Promise<number> {
    const { rows: found } = await this.pool.query<{ made: boolean }>(
      `SELECT to_regclass('cohost_feedback') IS NOT NULL AS made`,
    );
    if (!found[0].made) {
      return 0;
    }
    // The feature ran here, so its start is already recorded: this only
    // brings cohost_steps_done up to date.
    await ensureFeedbackSchema(this.pool);
    const { rows: due } = await this.pool.query<{
      cutoff: Date;
      unanswered: string[];
    }>(
      `WITH c AS (
         SELECT ((LEAST($1::timestamptz, now()) AT TIME ZONE 'America/Los_Angeles')
                 - make_interval(months => $2))
                AT TIME ZONE 'America/Los_Angeles' AS cutoff
       )
       SELECT c.cutoff, ARRAY(
         SELECT DISTINCT f.about_member_id FROM cohost_feedback f
          WHERE f.event_at < c.cutoff
            AND NOT EXISTS (SELECT 1 FROM cohost_feedback a
                             WHERE a.about_member_id = f.about_member_id
                               AND a.answer IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM cohost_steps_done k
                             WHERE k.member_id = f.about_member_id)
       ) AS unanswered
         FROM c`,
      [now, FEEDBACK_KEPT_MONTHS],
    );
    const [{ cutoff, unanswered }] = due;
    const hosted = unanswered.length > 0 ? await coHosts(unanswered) : [];
    const { rows } = await this.pool.query<{ gone: number }>(
      `WITH gone AS (
         DELETE FROM cohost_feedback
          WHERE event_at < $1
          RETURNING about_member_id, answer
       ), kept AS (
         INSERT INTO cohost_steps_done (member_id, step)
         SELECT about_member_id, 'feedback' FROM gone WHERE answer IS NOT NULL
         UNION
         SELECT about_member_id, 'cohost' FROM gone
          WHERE about_member_id = ANY($2::text[])
         ON CONFLICT DO NOTHING
       )
       SELECT count(*)::int AS gone FROM gone`,
      [cutoff, hosted],
    );
    return rows[0].gone;
  }
}
