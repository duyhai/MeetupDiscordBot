import { PICTURE_HASH_BYTES } from '../bans/pictures/types.js';
import { BAN_HIT_REASONS, BAN_HIT_SOURCES } from '../bans/types.js';

const quoted = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

/**
 * Widens one CHECK of member_ban_hits when the stored one does not know every
 * value the code can write. Guarded on the catalog, so an up-to-date table is
 * only read.
 */
function widenHitCheck(column: string, values: readonly string[]): string {
  const name = `member_ban_hits_${column}_check`;
  return `
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[${quoted(values)}]) AS v(value)
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_constraint c
        WHERE c.conrelid = to_regclass(quote_ident(current_schema()) || '.member_ban_hits')
          AND c.conname = '${name}'
          AND position(quote_literal(v.value) IN pg_get_constraintdef(c.oid)) > 0)
  ) THEN
    ALTER TABLE member_ban_hits DROP CONSTRAINT IF EXISTS ${name};
    ALTER TABLE member_ban_hits
      ADD CONSTRAINT ${name} CHECK (${column} IN (${quoted(values)}));
  END IF;`;
}

/**
 * The reused-picture check's tables. Additive and idempotent; runs right
 * after BAN_SCHEMA_SQL in the same transaction, under the same schema lock.
 * Hashes only: no picture is stored here. A null hash is a picture that was
 * looked at and has nothing to compare (or does not decode), kept so it is
 * not fetched again every day.
 *
 * member_ban_picture_hashes: one row per ban photo, tied to that version of
 * the photo, deleted in the same statement that lifts the ban.
 * member_picture_hashes: one row per member, tied to Meetup's photo id.
 */
export const PICTURE_HASH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS member_ban_picture_hashes (
  ban_id           INTEGER PRIMARY KEY REFERENCES member_bans(id) ON DELETE CASCADE,
  photo_updated_at TIMESTAMPTZ NOT NULL,
  hash             BYTEA CHECK (hash IS NULL OR octet_length(hash) = ${PICTURE_HASH_BYTES}),
  hashed_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS member_picture_hashes (
  member_id TEXT PRIMARY KEY CHECK (member_id ~ '^[1-9][0-9]{0,19}$'),
  photo_id  TEXT NOT NULL CHECK (length(photo_id) BETWEEN 1 AND 100),
  hash      BYTEA CHECK (hash IS NULL OR octet_length(hash) = ${PICTURE_HASH_BYTES}),
  hashed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS member_picture_state (
  name       TEXT PRIMARY KEY CHECK (name IN ('cursor')),
  value      TEXT NOT NULL CHECK (value ~ '^[0-9]{1,20}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
DO $do$
BEGIN${widenHitCheck('source', BAN_HIT_SOURCES)}${widenHitCheck('reason', BAN_HIT_REASONS)}
END
$do$;
`;
