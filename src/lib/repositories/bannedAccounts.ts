import type pg from 'pg';

import type { AccountIds } from '../hosts/accountIds.js';

/**
 * Who counts as banned: the one rule, asked by the host sign-in, linking,
 * event requests, co-hosting, suspensions and their import, and the no-show
 * workspace.
 *
 * An account counts when an active ban records it, as its main Meetup id or
 * as another Meetup or Discord account written on it, or records the account
 * it is linked to (the members table: one Discord and one Meetup account of
 * the same person). Only accounts that were written down or linked: a name on
 * a ban, or a likely match by name or picture, never counts; the ban watch
 * reports those for a person to check. A lifted ban counts for nobody.
 *
 * It rejects when the answer cannot be read. A caller must then refuse or say
 * so, never take it for "not banned".
 */

/** As the tables store one: digits only, no leading zero in a Meetup id. */
const MEETUP_ID = /^[1-9][0-9]{0,19}$/;
const DISCORD_ID = /^[0-9]{17,20}$/;

/**
 * Which tables exist where an unqualified name resolves. The suspension
 * commands also work on a database whose dashboard never ran: with no table
 * there is nothing recorded in it.
 */
export const BAN_TABLES_PRESENT_SQL = `SELECT to_regclass('member_bans') IS NOT NULL AS bans,
  to_regclass('member_ban_identities') IS NOT NULL AS accounts,
  to_regclass('members') IS NOT NULL AS links`;

interface TablesPresent {
  bans: boolean;
  accounts: boolean;
  links: boolean;
}

/** $1: Meetup ids, $2: Discord ids. Answers with those that count as banned. */
export const bannedAccountsSql = ({
  accounts,
  links,
}: Omit<TablesPresent, 'bans'>): string => `WITH held AS (
  SELECT 'meetup' AS kind, member_id AS value FROM member_bans
   WHERE lifted_at IS NULL${
     accounts
       ? `
  UNION ALL
  SELECT i.kind, i.value FROM member_ban_identities i
    JOIN member_bans b ON b.id = i.ban_id
   WHERE b.lifted_at IS NULL AND i.kind IN ('meetup', 'discord')`
       : ''
   }
), asked AS (
  SELECT 'meetup' AS kind, id AS value FROM unnest($1::text[]) id
  UNION
  SELECT 'discord', id FROM unnest($2::text[]) id
), known AS (
  SELECT kind, value, kind AS as_kind, value AS as_value FROM asked${
    links
      ? `
  UNION ALL
  SELECT a.kind, a.value, 'discord', m.discord_user_id FROM asked a
    JOIN members m ON a.kind = 'meetup' AND m.meetup_id = a.value
  UNION ALL
  SELECT a.kind, a.value, 'meetup', m.meetup_id FROM asked a
    JOIN members m ON a.kind = 'discord' AND m.discord_user_id = a.value`
      : ''
  }
)
SELECT DISTINCT k.kind, k.value FROM known k
  JOIN held h ON h.kind = k.as_kind AND h.value = k.as_value
 ORDER BY k.kind, k.value`;

/** Those of these accounts that count as banned. No query when no id is valid. */
export async function bannedAmong(
  db: Pick<pg.Pool | pg.PoolClient, 'query'>,
  { meetupIds, discordIds }: AccountIds,
): Promise<AccountIds> {
  const meetup = [...new Set(meetupIds)].filter((id) => MEETUP_ID.test(id));
  const discord = [...new Set(discordIds)].filter((id) => DISCORD_ID.test(id));
  if (meetup.length === 0 && discord.length === 0) {
    return { meetupIds: [], discordIds: [] };
  }
  const present = (await db.query<TablesPresent>(BAN_TABLES_PRESENT_SQL))
    .rows[0];
  if (!present.bans) {
    return { meetupIds: [], discordIds: [] };
  }
  const { rows } = await db.query<{
    kind: 'meetup' | 'discord';
    value: string;
  }>(bannedAccountsSql(present), [meetup, discord]);
  const of = (kind: 'meetup' | 'discord') =>
    rows.filter((r) => r.kind === kind).map((r) => r.value);
  return { meetupIds: of('meetup'), discordIds: of('discord') };
}

/** The Meetup id an account on a ban also stands for; undefined: none. */
export async function meetupIdOfAccount(
  db: Pick<pg.Pool | pg.PoolClient, 'query'>,
  kind: 'meetup' | 'discord',
  value: string,
): Promise<string | undefined> {
  if (kind === 'meetup') {
    return value;
  }
  const present = await db.query<TablesPresent>(BAN_TABLES_PRESENT_SQL);
  if (!present.rows[0].links) {
    return undefined;
  }
  const { rows } = await db.query<{ meetup_id: string | null }>(
    'SELECT meetup_id FROM members WHERE discord_user_id = $1',
    [value],
  );
  return rows[0]?.meetup_id ?? undefined;
}
