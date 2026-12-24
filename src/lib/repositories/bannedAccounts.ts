/**
 * Who counts as banned, in the one place every check asks (co-hosting,
 * event requests, suspensions, the no-show workspace): the member a ban is
 * for, and each other Meetup account a leader wrote on it. Only accounts
 * that were written down. A name on a ban, or a likely match by name, never
 * counts; the ban watch reports those for a person to check.
 *
 * Both take the Meetup ids to look for as $1 and answer with those of them
 * that are banned, as member_id.
 */

/** The main accounts alone: for a database without member_ban_identities. */
export const ACTIVE_BANNED_MAIN_SQL = `SELECT member_id FROM member_bans
  WHERE lifted_at IS NULL AND member_id = ANY($1::text[])`;

export const ACTIVE_BANNED_SQL = `${ACTIVE_BANNED_MAIN_SQL}
  UNION
  SELECT i.value FROM member_ban_identities i
    JOIN member_bans b ON b.id = i.ban_id
   WHERE b.lifted_at IS NULL AND i.kind = 'meetup' AND i.value = ANY($1::text[])
  ORDER BY member_id`;
