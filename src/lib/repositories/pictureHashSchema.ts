import { BAN_HIT_REASONS, BAN_HIT_SOURCES } from '../bans/types.js';

const quoted = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

/**
 * Widens the CHECK on one column of member_ban_hits when it does not allow
 * every value the code can write. It is found by the column it is on,
 * whatever its name, and becomes what it was OR our list: a value another
 * build added stays allowed, so stored rows cannot fail it. Guarded on the
 * catalog, so an up-to-date table is only read. The CASE keeps the server from
 * reading checks of other tables.
 */
function widenHitCheck(column: string, values: readonly string[]): string {
  return `
  FOR old IN
    SELECT c.conname, pg_get_expr(c.conbin, c.conrelid) AS allowed
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = '${column}'
     WHERE c.conrelid = to_regclass(quote_ident(current_schema()) || '.member_ban_hits')
       AND c.contype = 'c'
       AND c.conkey = ARRAY[a.attnum]
       AND CASE WHEN c.conrelid = to_regclass(quote_ident(current_schema()) || '.member_ban_hits')
         THEN EXISTS (
           SELECT 1 FROM unnest(ARRAY[${quoted(values)}]) AS v(value)
            WHERE position(quote_literal(v.value) IN pg_get_constraintdef(c.oid)) = 0)
         ELSE false END
  LOOP
    EXECUTE format(
      'ALTER TABLE member_ban_hits DROP CONSTRAINT %1$I, '
        'ADD CONSTRAINT %1$I CHECK ((%2$s) OR (%3$s))',
      old.conname, old.allowed, $ours$${column} IN (${quoted(values)})$ours$);
  END LOOP;`;
}

/**
 * The reused-picture check's tables. Additive and idempotent; runs right
 * after BAN_SCHEMA_SQL in the same transaction, under the same schema lock.
 * Hashes only: no picture is stored here. A null hash is a picture that was
 * looked at and has nothing to compare (or does not decode), kept so it is
 * not fetched again every day.
 *
 * member_ban_picture_hashes: one row per ban photo, tied to that version of
 * the photo, deleted in the transaction that lifts the ban.
 * member_picture_hashes: one row per member, tied to Meetup's photo id.
 * version: how the hash was made (PICTURE_HASH_VERSION). The code checks the
 * exact length, so a new version needs no change here.
 */
export const PICTURE_HASH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS member_ban_picture_hashes (
  ban_id           INTEGER PRIMARY KEY REFERENCES member_bans(id) ON DELETE CASCADE,
  photo_updated_at TIMESTAMPTZ NOT NULL,
  hash             BYTEA CHECK (hash IS NULL OR octet_length(hash) BETWEEN 1 AND 4096),
  version          SMALLINT NOT NULL,
  hashed_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS member_picture_hashes (
  member_id TEXT PRIMARY KEY CHECK (member_id ~ '^[1-9][0-9]{0,19}$'),
  photo_id  TEXT NOT NULL CHECK (length(photo_id) BETWEEN 1 AND 100),
  hash      BYTEA CHECK (hash IS NULL OR octet_length(hash) BETWEEN 1 AND 4096),
  version   SMALLINT NOT NULL,
  hashed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS member_picture_state (
  name       TEXT PRIMARY KEY CHECK (name IN ('cursor')),
  value      TEXT NOT NULL CHECK (value ~ '^[0-9]{1,20}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
DO $do$
DECLARE
  old RECORD;
BEGIN${widenHitCheck('source', BAN_HIT_SOURCES)}${widenHitCheck('reason', BAN_HIT_REASONS)}
END
$do$;
`;
