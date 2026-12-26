import pg from 'pg';

import Configuration from '../../configuration.js';
import { EventSummary } from '../client/meetup/types.js';
import { SnapshotEvent, SnapshotRsvp } from '../snapshot/meetup.js';
import { HostedEvent } from '../wrapped/stats.js';
import {
  dashboardPool,
  inDashboardTransaction,
  ReadLimit,
  limitedRead,
} from './dashboardPool.js';

export type SnapshotKind = 'full' | 'incremental';

export interface SnapshotRun {
  id: number;
  /** 'job', or the Discord id of the staff member who asked for it. */
  trigger: string;
  kind: SnapshotKind;
  startedAt: Date;
  finishedAt: Date | undefined;
  /** When this run's listing phase finished; undefined before. */
  listedAt: Date | undefined;
  eventsListed: number;
  eventsFetched: number;
  rsvpsStored: number;
  failed: number;
  requests: number;
  /** An error class name (or 'ShortListing'), never a message. */
  lastError: string | undefined;
}

export interface SnapshotDelta {
  eventsFetched: number;
  rsvpsStored: number;
  failed: number;
}

export interface RsvpWork {
  eventId: string;
  dateTime: Date;
  /** Meetup's YES + ATTENDED total from the listing. */
  yesCount: number | null;
  /** The error class of the event's last failed read (an earlier run's). */
  lastError: string | undefined;
  /** A short read was already accepted for it (rsvps_hidden). */
  hidden: boolean;
}

export interface RsvpWorkQuery {
  runStartedAt: Date;
  now: Date;
  settleDays: number;
}

/**
 * The group snapshot's durable state (meetup_events, meetup_event_rsvps,
 * meetup_snapshot_runs). The tick (src/lib/snapshot/ingest.ts) and the
 * staff card read and write it through this interface; tests use an
 * in-memory one.
 */
export interface SnapshotStore {
  openRun(): Promise<SnapshotRun | undefined>;
  lastFinishedRun(): Promise<SnapshotRun | undefined>;
  hasFinishedFull(): Promise<boolean>;
  /** undefined when a run is already open. */
  startRun(
    trigger: string,
    kind: SnapshotKind,
  ): Promise<SnapshotRun | undefined>;
  /** Non-deleted events stored with status PAST. */
  pastEventCount(): Promise<number>;
  upsertEvents(events: SnapshotEvent[], listedAt: Date): Promise<void>;
  /** deleted_at = at on non-deleted, non-ACTIVE rows last listed before `before`. */
  markDelisted(before: Date, at: Date): Promise<number>;
  /** deleted_at from the event audit's confirmed deletions. */
  markAuditDeletions(): Promise<number>;
  /** deleted_at = at on one event (a by-id read answered null). */
  markDeleted(eventId: string, at: Date): Promise<void>;
  /** `short`: the listing had too few past events (kept on the run). */
  markListed(
    runId: number,
    listedAt: Date,
    eventsListed: number,
    short?: boolean,
  ): Promise<void>;
  /**
   * PAST, not deleted, not failed during this run, and never read, read
   * before it happened, or within `settleDays` and read before this run
   * started. Oldest first.
   */
  eventsNeedingRsvps(
    query: RsvpWorkQuery & { limit: number },
  ): Promise<RsvpWork[]>;
  pendingRsvpCount(query: RsvpWorkQuery): Promise<number>;
  /** rsvp_failures + 1, rsvp_failed_at = at, rsvp_error = the class name. */
  recordRsvpFailure(
    eventId: string,
    errorName: string,
    at: Date,
  ): Promise<void>;
  /** Live events whose last RSVP read failed. */
  failingEventCount(): Promise<number>;
  /**
   * One transaction: the event's rows replaced by these, rsvps_fetched_at
   * set, failures cleared; `hidden` marks a short read accepted as final.
   */
  replaceRsvps(
    eventId: string,
    rsvps: SnapshotRsvp[],
    fetchedAt: Date,
    options?: { hidden?: boolean },
  ): Promise<void>;
  /** Live events whose short read was accepted (attendees left Meetup). */
  hiddenEventCount(): Promise<number>;
  advance(runId: number, delta: SnapshotDelta): Promise<void>;
  recordRequests(runId: number, calls: number): Promise<void>;
  /** last_error on the run; undefined clears it. */
  recordError(runId: number, errorName: string | undefined): Promise<void>;
  finishRun(runId: number): Promise<SnapshotRun | undefined>;
  totals(): Promise<{ events: number; rsvps: number }>;
}

/**
 * What Wrapped reads from the snapshot: PAST, live events only, and RSVPs
 * that are YES or ATTENDED (never WAITLIST). Meetup ids only.
 */
export interface SnapshotReader {
  /** A full pull has finished. */
  isReady(): Promise<boolean>;
  /** When the latest run finished; undefined before any. */
  updatedAt(): Promise<Date | undefined>;
  /** The member's YES/ATTENDED past events. */
  memberEvents(meetupId: string): Promise<EventSummary[]>;
  /** Past events the member hosted, with YES + ATTENDED attendance. */
  hostedEvents(meetupId: string): Promise<HostedEvent[]>;
  /** YES/ATTENDED member ids per event. */
  attendeesOf(eventIds: string[]): Promise<Record<string, string[]>>;
  /** Flagged as undercounted by the snapshot: the token path from then on. */
  isFlagged(meetupId: string): Promise<boolean>;
  flagUndercounted(
    meetupId: string,
    snapshotCount: number,
    selfCount: number,
  ): Promise<void>;
  /** A later cross-check agreed: the snapshot path again. */
  clearFlag(meetupId: string): Promise<void>;
}

/** The upcoming events of some hosts, as the latest listing had them. */
export interface UpcomingCopy {
  /** When that listing was read from Meetup. */
  at: Date;
  events: (EventSummary & { hostIds: string[]; duration?: string })[];
}

interface RunRow {
  id: number;
  trigger: string;
  kind: SnapshotKind;
  started_at: Date;
  finished_at: Date | null;
  listed_at: Date | null;
  events_listed: number;
  events_fetched: number;
  rsvps_stored: number;
  failed: number;
  requests: number;
  last_error: string | null;
}

const RUN_COLUMNS =
  'id, trigger, kind, started_at, finished_at, listed_at, events_listed, events_fetched, rsvps_stored, failed, requests, last_error';

function toRun(row: RunRow): SnapshotRun {
  return {
    id: row.id,
    trigger: row.trigger,
    kind: row.kind,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
    listedAt: row.listed_at ?? undefined,
    eventsListed: row.events_listed,
    eventsFetched: row.events_fetched,
    rsvpsStored: row.rsvps_stored,
    failed: row.failed,
    requests: row.requests,
    lastError: row.last_error ?? undefined,
  };
}

/** The work-set predicate; $1 run start, $2 now, $3 settle days. */
const NEEDS_RSVPS = `deleted_at IS NULL AND status = 'PAST' AND date_time <= $2
  AND (rsvp_failed_at IS NULL OR rsvp_failed_at < $1)
  AND (rsvps_fetched_at IS NULL
       OR rsvps_fetched_at < date_time
       OR (date_time > $2 - make_interval(days => $3) AND rsvps_fetched_at < $1))`;

/** A hosted event on the host profile; attendance undefined where unknown. */
export interface ProfileEvent {
  id: string;
  title: string;
  dateTime: string;
  eventUrl: string;
  attendance: number | undefined;
}

interface EventRow {
  event_id: string;
  title: string;
  date_time: Date;
  event_url: string | null;
  status: string;
}

const LIVE_PAST = `e.status = 'PAST' AND e.deleted_at IS NULL`;

function summary(row: EventRow): EventSummary {
  return {
    id: row.event_id,
    title: row.title,
    dateTime: row.date_time.toISOString(),
    eventUrl:
      row.event_url ??
      `https://www.meetup.com/${Configuration.meetup.groupUrlName}/events/${row.event_id}/`,
  };
}

/** A past event with everyone who hosted it, each once. */
export interface HostedWith {
  eventId: string;
  title: string;
  dateTime: string;
  hostIds: string[];
}

export class PostgresSnapshotRepository
  implements SnapshotStore, SnapshotReader
{
  private static singleton: Promise<PostgresSnapshotRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresSnapshotRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(
        (pool) => new PostgresSnapshotRepository(pool),
      );
      this.singleton = pending;
      pending.catch(() => {
        if (this.singleton === pending) {
          this.singleton = undefined;
        }
      });
    }
    return this.singleton;
  }

  async openRun(): Promise<SnapshotRun | undefined> {
    const result = await this.pool.query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM meetup_snapshot_runs WHERE finished_at IS NULL LIMIT 1`,
    );
    return result.rows[0] ? toRun(result.rows[0]) : undefined;
  }

  async lastFinishedRun(): Promise<SnapshotRun | undefined> {
    const result = await this.pool.query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM meetup_snapshot_runs
        WHERE finished_at IS NOT NULL ORDER BY finished_at DESC, id DESC LIMIT 1`,
    );
    return result.rows[0] ? toRun(result.rows[0]) : undefined;
  }

  async hasFinishedFull(): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM meetup_snapshot_runs
        WHERE kind = 'full' AND finished_at IS NOT NULL LIMIT 1`,
    );
    return (result.rowCount ?? 0) > 0;
  }

  async startRun(
    trigger: string,
    kind: SnapshotKind,
  ): Promise<SnapshotRun | undefined> {
    // The partial unique index refuses a second open row (as the backfill's).
    try {
      const result = await this.pool.query<RunRow>(
        `INSERT INTO meetup_snapshot_runs (trigger, kind)
         VALUES ($1, $2) RETURNING ${RUN_COLUMNS}`,
        [trigger, kind],
      );
      return toRun(result.rows[0]);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        return undefined;
      }
      throw error;
    }
  }

  async pastEventCount(): Promise<number> {
    const result = await this.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM meetup_events
        WHERE status = 'PAST' AND deleted_at IS NULL`,
    );
    return Number(result.rows[0].n);
  }

  async upsertEvents(events: SnapshotEvent[], listedAt: Date): Promise<void> {
    if (events.length === 0) {
      return;
    }
    // Host ids travel as one comma-joined text per event (digits only, by
    // validation), since unnest cannot take a ragged text[][].
    await this.pool.query(
      `INSERT INTO meetup_events
         (event_id, title, date_time, event_url, status, host_ids,
          yes_count, waitlist_count, listed_at,
          place_lat_e2, place_lon_e2, place_city, place_listed)
       SELECT e.id, e.title, e.at, e.url, e.status,
              CASE WHEN e.hosts = '' THEN '{}'::text[] ELSE string_to_array(e.hosts, ',') END,
              e.yes, e.waitlist, $9, e.plat, e.plon, e.pcity, e.plisted
         FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::text[],
                     $5::text[], $6::text[], $7::int[], $8::int[],
                     $10::int[], $11::int[], $12::text[], $13::boolean[])
              AS e(id, title, at, url, status, hosts, yes, waitlist, plat, plon, pcity, plisted)
       ON CONFLICT (event_id) DO UPDATE SET
         title = EXCLUDED.title, date_time = EXCLUDED.date_time,
         event_url = EXCLUDED.event_url, status = EXCLUDED.status,
         host_ids = EXCLUDED.host_ids, yes_count = EXCLUDED.yes_count,
         waitlist_count = EXCLUDED.waitlist_count, listed_at = EXCLUDED.listed_at,
         place_lat_e2 = EXCLUDED.place_lat_e2, place_lon_e2 = EXCLUDED.place_lon_e2,
         place_city = EXCLUDED.place_city, place_listed = EXCLUDED.place_listed,
         deleted_at = NULL`,
      [
        events.map((e) => e.eventId),
        events.map((e) => e.title),
        events.map((e) => e.dateTime),
        events.map((e) => e.eventUrl),
        events.map((e) => e.status),
        events.map((e) => e.hostIds.join(',')),
        events.map((e) => e.yesCount),
        events.map((e) => e.waitlistCount),
        listedAt,
        events.map((e) => e.place?.latE2 ?? null),
        events.map((e) => e.place?.lonE2 ?? null),
        events.map((e) => e.place?.city ?? null),
        events.map((e) => e.place !== undefined),
      ],
    );
    await this.upsertHostNames(events, listedAt);
  }

  /** The listing's host names; the latest listing wins. */
  private async upsertHostNames(
    events: SnapshotEvent[],
    seenAt: Date,
  ): Promise<void> {
    const names = new Map<string, string>();
    events.forEach((e) => {
      Object.entries(e.hostNames ?? {}).forEach(([id, name]) => {
        names.set(id, name);
      });
    });
    if (names.size === 0) {
      return;
    }
    await this.pool.query(
      `INSERT INTO meetup_host_names (member_id, name, seen_at)
       SELECT h.id, h.name, $3 FROM unnest($1::text[], $2::text[]) AS h(id, name)
       ON CONFLICT (member_id) DO UPDATE SET
         name = EXCLUDED.name, seen_at = EXCLUDED.seen_at
       WHERE meetup_host_names.seen_at <= EXCLUDED.seen_at`,
      [[...names.keys()], [...names.values()], seenAt],
    );
  }

  async markDelisted(before: Date, at: Date): Promise<number> {
    const result = await this.pool.query(
      `UPDATE meetup_events SET deleted_at = $2
        WHERE deleted_at IS NULL AND status <> 'ACTIVE' AND listed_at < $1`,
      [before, at],
    );
    return result.rowCount ?? 0;
  }

  async markAuditDeletions(): Promise<number> {
    // The audit's table lives in its own schema SQL; absent until the
    // audit has booted once, and then there is nothing to copy.
    const exists = await this.pool.query<{ t: string | null }>(
      `SELECT to_regclass('event_audit_state')::text AS t`,
    );
    if (exists.rows[0]?.t == null) {
      return 0;
    }
    const result = await this.pool.query(
      `UPDATE meetup_events e SET deleted_at = s.deleted_at
         FROM event_audit_state s
        WHERE s.meetup_event_id = e.event_id
          AND s.deleted_at IS NOT NULL AND e.deleted_at IS NULL`,
    );
    return result.rowCount ?? 0;
  }

  async markDeleted(eventId: string, at: Date): Promise<void> {
    await this.pool.query(
      'UPDATE meetup_events SET deleted_at = $2 WHERE event_id = $1 AND deleted_at IS NULL',
      [eventId, at],
    );
  }

  async markListed(
    runId: number,
    listedAt: Date,
    eventsListed: number,
    short = false,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE meetup_snapshot_runs
          SET listed_at = $2, events_listed = $3, listing_short = $4
        WHERE id = $1`,
      [runId, listedAt, eventsListed, short],
    );
  }

  /**
   * When the latest finished run's listing ended, if that listing was
   * complete: not short, and the run carries no error. Undefined otherwise
   * (and before any run, or while the open run's listing came back short:
   * the stored events already reflect it), so nothing permanent is decided
   * off a partial listing. Per-event RSVP failures (`failed`) do not count against it:
   * they never change an event's hosts.
   */
  async lastCompleteListing(): Promise<Date | undefined> {
    const result = await this.pool.query<{
      listed_at: Date | null;
      listing_short: boolean;
      last_error: string | null;
      open_short: boolean;
    }>(
      `SELECT listed_at, listing_short, last_error,
              EXISTS (SELECT 1 FROM meetup_snapshot_runs o
                       WHERE o.finished_at IS NULL AND o.listing_short) AS open_short
         FROM meetup_snapshot_runs
        WHERE finished_at IS NOT NULL ORDER BY finished_at DESC, id DESC LIMIT 1`,
    );
    const row = result.rows[0];
    return row &&
      !row.listing_short &&
      row.last_error === null &&
      !row.open_short
      ? (row.listed_at ?? undefined)
      : undefined;
  }

  async eventsNeedingRsvps(
    query: RsvpWorkQuery & { limit: number },
  ): Promise<RsvpWork[]> {
    const result = await this.pool.query<{
      event_id: string;
      date_time: Date;
      yes_count: number | null;
      rsvp_error: string | null;
      rsvps_hidden: boolean;
    }>(
      `SELECT event_id, date_time, yes_count, rsvp_error, rsvps_hidden FROM meetup_events
        WHERE ${NEEDS_RSVPS}
        ORDER BY date_time, event_id LIMIT $4`,
      [query.runStartedAt, query.now, query.settleDays, query.limit],
    );
    return result.rows.map((row) => ({
      eventId: row.event_id,
      dateTime: row.date_time,
      yesCount: row.yes_count,
      lastError: row.rsvp_error ?? undefined,
      hidden: row.rsvps_hidden,
    }));
  }

  async recordRsvpFailure(
    eventId: string,
    errorName: string,
    at: Date,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE meetup_events
          SET rsvp_failures = rsvp_failures + 1, rsvp_failed_at = $2, rsvp_error = $3
        WHERE event_id = $1`,
      [eventId, at, errorName.slice(0, 100)],
    );
  }

  async hiddenEventCount(): Promise<number> {
    const result = await this.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM meetup_events
        WHERE rsvps_hidden AND deleted_at IS NULL`,
    );
    return Number(result.rows[0].n);
  }

  async failingEventCount(): Promise<number> {
    const result = await this.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM meetup_events
        WHERE rsvp_failures > 0 AND deleted_at IS NULL`,
    );
    return Number(result.rows[0].n);
  }

  async pendingRsvpCount(query: RsvpWorkQuery): Promise<number> {
    const result = await this.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM meetup_events WHERE ${NEEDS_RSVPS}`,
      [query.runStartedAt, query.now, query.settleDays],
    );
    return Number(result.rows[0].n);
  }

  async replaceRsvps(
    eventId: string,
    rsvps: SnapshotRsvp[],
    fetchedAt: Date,
    options: { hidden?: boolean } = {},
  ): Promise<void> {
    // Last wins for a member listed twice (a page boundary moving under us).
    const byMember = new Map(rsvps.map((r) => [r.memberId, r.status]));
    await inDashboardTransaction(
      this.pool,
      'snapshot RSVP replace',
      async (client) => {
        await client.query(
          'DELETE FROM meetup_event_rsvps WHERE event_id = $1',
          [eventId],
        );
        if (byMember.size > 0) {
          await client.query(
            `INSERT INTO meetup_event_rsvps (event_id, member_id, status, fetched_at)
             SELECT $1, m, s, $4 FROM unnest($2::text[], $3::text[]) AS r(m, s)`,
            [eventId, [...byMember.keys()], [...byMember.values()], fetchedAt],
          );
        }
        await client.query(
          `UPDATE meetup_events
              SET rsvps_fetched_at = $2, rsvp_failures = 0, rsvp_failed_at = NULL, rsvp_error = NULL,
                  rsvps_hidden = $3
            WHERE event_id = $1`,
          [eventId, fetchedAt, options.hidden === true],
        );
      },
    );
  }

  async advance(runId: number, delta: SnapshotDelta): Promise<void> {
    await this.pool.query(
      `UPDATE meetup_snapshot_runs
          SET events_fetched = events_fetched + $2,
              rsvps_stored = rsvps_stored + $3,
              failed = failed + $4
        WHERE id = $1`,
      [runId, delta.eventsFetched, delta.rsvpsStored, delta.failed],
    );
  }

  async recordRequests(runId: number, calls: number): Promise<void> {
    await this.pool.query(
      'UPDATE meetup_snapshot_runs SET requests = requests + $2 WHERE id = $1',
      [runId, calls],
    );
  }

  async recordError(
    runId: number,
    errorName: string | undefined,
  ): Promise<void> {
    await this.pool.query(
      'UPDATE meetup_snapshot_runs SET last_error = $2 WHERE id = $1',
      [runId, errorName?.slice(0, 100) ?? null],
    );
  }

  async finishRun(runId: number): Promise<SnapshotRun | undefined> {
    const result = await this.pool.query<RunRow>(
      `UPDATE meetup_snapshot_runs SET finished_at = now()
        WHERE id = $1 AND finished_at IS NULL RETURNING ${RUN_COLUMNS}`,
      [runId],
    );
    return result.rows[0] ? toRun(result.rows[0]) : undefined;
  }

  isReady(): Promise<boolean> {
    return this.hasFinishedFull();
  }

  async updatedAt(): Promise<Date | undefined> {
    return (await this.lastFinishedRun())?.finishedAt;
  }

  async memberEvents(meetupId: string): Promise<EventSummary[]> {
    const result = await this.pool.query<EventRow>(
      `SELECT e.event_id, e.title, e.date_time, e.event_url, e.status
         FROM meetup_event_rsvps r JOIN meetup_events e USING (event_id)
        WHERE r.member_id = $1 AND r.status IN ('YES', 'ATTENDED') AND ${LIVE_PAST}
        ORDER BY e.date_time, e.event_id`,
      [meetupId],
    );
    return result.rows.map(summary);
  }

  async hostedEvents(meetupId: string): Promise<HostedEvent[]> {
    // Attendance is Meetup's YES + ATTENDED total from the listing, the same
    // number the token path reads (its totalCount counts the RSVPs the
    // organizer view hides); the stored rows only when the listing had none.
    return (await this.hostedRows(meetupId)).map(
      ({ attendance, stored, read: _read, ...event }) => ({
        ...event,
        attendance: attendance ?? stored ?? 0,
      }),
    );
  }

  /**
   * The host profile's view of the same events: attendance is undefined when
   * there is no data for it (no listing count and the RSVPs never read),
   * rather than 0.
   */
  async profileEvents(meetupId: string): Promise<ProfileEvent[]> {
    return (await this.hostedRows(meetupId)).map(
      ({ attendance, stored, read, ...event }) => ({
        ...event,
        attendance: attendance ?? (read ? (stored ?? 0) : undefined),
      }),
    );
  }

  /**
   * One host's live past events. `host_ids @> ARRAY[$1]` can use the GIN
   * index (`$1 = ANY(...)` cannot); the stored RSVP count is only computed
   * where the listing had no count.
   */
  private async hostedRows(meetupId: string): Promise<
    (Omit<ProfileEvent, 'attendance'> & {
      attendance: number | null;
      stored: number | null;
      read: boolean;
    })[]
  > {
    const result = await this.pool.query<
      EventRow & {
        stored: number | null;
        yes_count: number | null;
        read: boolean;
      }
    >(
      `SELECT e.event_id, e.title, e.date_time, e.event_url, e.status, e.yes_count,
              e.rsvps_fetched_at IS NOT NULL AS read,
              CASE WHEN e.yes_count IS NULL THEN
                (SELECT count(*)::int FROM meetup_event_rsvps r
                  WHERE r.event_id = e.event_id AND r.status IN ('YES', 'ATTENDED'))
              END AS stored
         FROM meetup_events e
        WHERE e.host_ids @> ARRAY[$1]::text[] AND ${LIVE_PAST}
        ORDER BY e.date_time, e.event_id`,
      [meetupId],
    );
    return result.rows.map((row) => ({
      ...summary(row),
      attendance: row.yes_count,
      stored: row.stored,
      read: row.read,
    }));
  }

  /** The live past events of these hosts: one row per host and event. */
  async hostedTitles(
    memberIds: string[],
  ): Promise<{ memberId: string; title: string }[]> {
    if (memberIds.length === 0) {
      return [];
    }
    const result = await this.pool.query<{ member_id: string; title: string }>(
      `SELECT h.member_id, e.title
         FROM meetup_events e
        CROSS JOIN LATERAL (SELECT DISTINCT unnest(e.host_ids) AS member_id) h
        WHERE e.host_ids && $1::text[] AND h.member_id = ANY($1::text[])
          AND ${LIVE_PAST}`,
      [memberIds],
    );
    return result.rows.map((r) => ({ memberId: r.member_id, title: r.title }));
  }

  /** The live past events any of these hosted, newest first. */
  async hostedWith(memberIds: string[]): Promise<HostedWith[]> {
    if (memberIds.length === 0) {
      return [];
    }
    const result = await this.pool.query<{
      event_id: string;
      title: string;
      date_time: Date;
      host_ids: string[];
    }>(
      `SELECT e.event_id, e.title, e.date_time,
              ARRAY(SELECT DISTINCT unnest(e.host_ids) ORDER BY 1) AS host_ids
         FROM meetup_events e
        WHERE e.host_ids && $1::text[] AND ${LIVE_PAST}
        ORDER BY e.date_time DESC, e.event_id DESC`,
      [memberIds],
    );
    return result.rows.map((row) => ({
      eventId: row.event_id,
      title: row.title,
      dateTime: row.date_time.toISOString(),
      hostIds: row.host_ids,
    }));
  }

  /** The live past events from `since` on, with their hosts, newest first. */
  async eventsSince(since: Date): Promise<HostedWith[]> {
    const result = await this.pool.query<{
      event_id: string;
      title: string;
      date_time: Date;
      host_ids: string[];
    }>(
      `SELECT e.event_id, e.title, e.date_time,
              ARRAY(SELECT DISTINCT unnest(e.host_ids) ORDER BY 1) AS host_ids
         FROM meetup_events e
        WHERE e.date_time >= $1 AND ${LIVE_PAST}
        ORDER BY e.date_time DESC, e.event_id DESC`,
      [since],
    );
    return result.rows.map((row) => ({
      eventId: row.event_id,
      title: row.title,
      dateTime: row.date_time.toISOString(),
      hostIds: row.host_ids,
    }));
  }

  /**
   * Published events that any of these host, soonest first, from the latest
   * listing only: an event deleted since an older one is not in it but keeps
   * its row. `since` is the earliest start: one that has started may still be
   * on, which the caller works out from its length. The length is the event
   * audit's last answer, absent when it has none. undefined before any listing.
   */
  async upcomingOf(
    memberIds: string[],
    since: Date,
    limit?: ReadLimit,
  ): Promise<UpcomingCopy | undefined> {
    const latest = await limitedRead<{ at: Date | null; audit: string | null }>(
      this.pool,
      'latest listing read',
      limit,
      `SELECT max(listed_at) AS at,
              to_regclass('event_snapshots')::text AS audit
         FROM meetup_events`,
    );
    const at = latest.rows[0]?.at;
    if (!at) {
      return undefined;
    }
    // The audit's tables have their own schema; absent until it has run once.
    const length =
      latest.rows[0].audit === null
        ? 'NULL::text'
        : `(SELECT s.duration FROM event_snapshots s
                WHERE s.meetup_event_id = e.event_id
                ORDER BY s.taken_at DESC LIMIT 1)`;
    const result = await limitedRead<
      EventRow & { host_ids: string[]; duration: string | null }
    >(
      this.pool,
      'upcoming events read',
      limit,
      `SELECT e.event_id, e.title, e.date_time, e.event_url, e.status, e.host_ids,
              ${length} AS duration
         FROM meetup_events e
        WHERE e.host_ids && $1::text[] AND e.status = 'ACTIVE'
          AND e.deleted_at IS NULL AND e.date_time > $2 AND e.listed_at = $3
        ORDER BY e.date_time, e.event_id`,
      [memberIds, since, at],
    );
    return {
      at,
      events: result.rows.map((row) => ({
        ...summary(row),
        hostIds: row.host_ids,
        ...(row.duration !== null && { duration: row.duration }),
      })),
    };
  }

  async attendeesOf(eventIds: string[]): Promise<Record<string, string[]>> {
    const byEvent: Record<string, string[]> = Object.fromEntries(
      eventIds.map((id) => [id, []]),
    );
    if (eventIds.length === 0) {
      return byEvent;
    }
    const result = await this.pool.query<{
      event_id: string;
      member_id: string;
    }>(
      `SELECT event_id, member_id FROM meetup_event_rsvps
        WHERE event_id = ANY($1::text[]) AND status IN ('YES', 'ATTENDED')
        ORDER BY event_id, member_id`,
      [eventIds],
    );
    result.rows.forEach((row) => {
      byEvent[row.event_id]?.push(row.member_id);
    });
    return byEvent;
  }

  async isFlagged(meetupId: string): Promise<boolean> {
    const result = await this.pool.query(
      'SELECT 1 FROM wrapped_snapshot_flags WHERE meetup_id = $1',
      [meetupId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async flagUndercounted(
    meetupId: string,
    snapshotCount: number,
    selfCount: number,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO wrapped_snapshot_flags (meetup_id, snapshot_count, self_count)
       VALUES ($1, $2, $3)
       ON CONFLICT (meetup_id) DO UPDATE
         SET snapshot_count = EXCLUDED.snapshot_count, self_count = EXCLUDED.self_count`,
      [meetupId, snapshotCount, selfCount],
    );
  }

  async clearFlag(meetupId: string): Promise<void> {
    await this.pool.query(
      'DELETE FROM wrapped_snapshot_flags WHERE meetup_id = $1',
      [meetupId],
    );
  }

  async totals(): Promise<{ events: number; rsvps: number }> {
    const result = await this.pool.query<{ events: string; rsvps: string }>(
      `SELECT (SELECT count(*) FROM meetup_events)::text AS events,
              (SELECT count(*) FROM meetup_event_rsvps)::text AS rsvps`,
    );
    return {
      events: Number(result.rows[0].events),
      rsvps: Number(result.rows[0].rsvps),
    };
  }
}
