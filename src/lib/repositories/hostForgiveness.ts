import pg from 'pg';

/**
 * What check-in does to a host's forgiveness of a no-show, inside its own
 * transaction. The tables are made by postgresNoShowSourcesRepository.ts,
 * which imports check-in's; this file is what both share.
 */

/**
 * Every answer about a no-show waits for the one before it, whoever it is
 * about: the logs' numbers are then in the order the answers became visible.
 * Always taken before check-in's own lock for the person.
 */
export const lockNoShowAnswers = (client: pg.PoolClient) =>
  client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('no_show_answers', 0))`,
  );

/** Whether a host's forgiveness stands. False before the tables were ever made. */
export async function hostForgave(
  client: pg.PoolClient,
  eventId: string,
  memberId: string,
): Promise<boolean> {
  const table = await client.query<{ made: boolean }>(
    `SELECT to_regclass(quote_ident(current_schema()) || '.no_show_forgiveness')
              IS NOT NULL AS made`,
  );
  if (!table.rows[0].made) {
    return false;
  }
  const { rows } = await client.query(
    `SELECT 1 FROM no_show_forgiveness
      WHERE event_id = $1 AND member_id = $2 AND forgiven AND role = 'host'`,
    [eventId, memberId],
  );
  return rows.length > 0;
}

/**
 * Takes a host's forgiveness back because the mark does not say no-show any
 * more; else a later no-show would be forgiven without anyone pressing it.
 * The reason is erased with it. Leadership's own answer is never touched.
 * Under lockNoShowAnswers and the lock for the person. `by` is left out when
 * nobody pressed anything: the entry keeps the host whose forgiveness ends.
 * `before`: only one given before then. Says whether there was one.
 */
export async function takeBackHostForgiveness(
  client: pg.PoolClient,
  eventId: string,
  memberId: string,
  { by, before }: { by?: string; before?: Date },
): Promise<boolean> {
  const { rowCount } = await client.query(
    `WITH now AS (
       UPDATE no_show_forgiveness
          SET forgiven = false, changed_by = COALESCE($3, changed_by),
              reason = NULL,
              changed_at = clock_timestamp()
        WHERE event_id = $1 AND member_id = $2 AND forgiven AND role = 'host'
          AND ($4::timestamptz IS NULL OR changed_at < $4)
        RETURNING event_id, member_id, forgiven, role, changed_by, changed_at)
     INSERT INTO no_show_forgiveness_log
       (event_id, member_id, forgiven, role, changed_by, changed_at)
     SELECT event_id, member_id, forgiven, role, changed_by, changed_at
       FROM now`,
    [eventId, memberId, by ?? null, before ?? null],
  );
  return rowCount > 0;
}
