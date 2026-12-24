import pg from 'pg';

import {
  BanPictureHash,
  BanPhotoVersion,
  isPictureHash,
  PICTURE_HASH_VERSION,
  StoredPictureHash,
} from '../bans/pictures/types.js';
import { BAN_PHOTO_MAX_BYTES } from '../bans/types.js';
import { dashboardPool } from './dashboardPool.js';
import { PostgresBanRepository } from './postgresBanRepository.js';

const MEMBER_ID = /^[1-9][0-9]{0,19}$/;

function assertHash(hash: Buffer | null): void {
  if (hash !== null && !isPictureHash(hash)) {
    throw new RangeError('bad picture hash');
  }
}

function assertMemberId(memberId: string): void {
  if (typeof memberId !== 'string' || !MEMBER_ID.test(memberId)) {
    throw new RangeError('bad member id');
  }
}

/**
 * The reused-picture check's hashes, on the dashboard pool. The tables are
 * made with the ban tables (ensureBanSchema).
 */
export class PostgresPictureHashRepository {
  constructor(private readonly pool: pg.Pool) {}

  static async instance(): Promise<PostgresPictureHashRepository> {
    // The ban repository ensures the schema once per process.
    await PostgresBanRepository.instance();
    return new PostgresPictureHashRepository(await dashboardPool());
  }

  /**
   * Drops the hash of every ban that is lifted, or whose photo changed or is
   * gone, and every hash, members' too, that was made another way. Returns
   * how many ban hashes went.
   */
  async purgeBanHashes(): Promise<number> {
    await this.pool.query(
      `DELETE FROM member_picture_hashes WHERE version <> ${PICTURE_HASH_VERSION}`,
    );
    const result = await this.pool.query(
      `DELETE FROM member_ban_picture_hashes h
        USING member_bans b
        WHERE b.id = h.ban_id
          AND (h.version <> ${PICTURE_HASH_VERSION}
               OR b.lifted_at IS NOT NULL OR b.photo IS NULL
               OR b.photo_updated_at IS DISTINCT FROM h.photo_updated_at)`,
    );
    return result.rowCount ?? 0;
  }

  /** Active bans whose photo has not been hashed yet. The version is opaque text. */
  async bansToHash(limit: number): Promise<BanPhotoVersion[]> {
    const result = await this.pool.query<{ id: number; version: string }>(
      `SELECT b.id, b.photo_updated_at::text AS version
         FROM member_bans b
         LEFT JOIN member_ban_picture_hashes h
           ON h.ban_id = b.id AND h.photo_updated_at = b.photo_updated_at
          AND h.version = ${PICTURE_HASH_VERSION}
        WHERE b.lifted_at IS NULL AND b.photo IS NOT NULL AND h.ban_id IS NULL
        ORDER BY b.id LIMIT $1`,
      [limit],
    );
    return result.rows.map((r) => ({ banId: r.id, version: r.version }));
  }

  /** That version of the photo, or undefined when it is gone or the ban lifted. */
  async banPhoto(ban: BanPhotoVersion): Promise<Buffer | undefined> {
    const result = await this.pool.query<{ photo: Buffer | null }>(
      `SELECT photo FROM member_bans
        WHERE id = $1 AND lifted_at IS NULL AND photo_updated_at = $2::timestamptz
          AND octet_length(photo) <= ${BAN_PHOTO_MAX_BYTES}`,
      [ban.banId, ban.version],
    );
    return result.rows[0]?.photo ?? undefined;
  }

  /**
   * Stores a ban photo's hash, only while the ban is active and the photo is
   * still that version. FOR SHARE waits for a lift in progress, so a hash is
   * never written after the lift that would have deleted it.
   */
  async putBanHash(
    ban: BanPhotoVersion,
    hash: Buffer | null,
  ): Promise<boolean> {
    assertHash(hash);
    const result = await this.pool.query(
      `WITH ban AS (
         SELECT id, photo_updated_at FROM member_bans
          WHERE id = $1 AND lifted_at IS NULL AND photo IS NOT NULL
            AND photo_updated_at = $2::timestamptz
          FOR SHARE
       )
       INSERT INTO member_ban_picture_hashes (ban_id, photo_updated_at, hash, version)
       SELECT id, photo_updated_at, $3::bytea, ${PICTURE_HASH_VERSION} FROM ban
       ON CONFLICT (ban_id) DO UPDATE
         SET photo_updated_at = EXCLUDED.photo_updated_at,
             hash = EXCLUDED.hash, version = EXCLUDED.version,
             hashed_at = now()`,
      [ban.banId, ban.version, hash],
    );
    return result.rowCount === 1;
  }

  /** The hash of every active ban's current photo, with the ban's own Meetup ids. */
  async banHashes(): Promise<BanPictureHash[]> {
    const result = await this.pool.query<{
      ban_id: number;
      version: string;
      hash: Buffer;
      meetup_ids: string[];
    }>(
      `SELECT h.ban_id, b.photo_updated_at::text AS version, h.hash,
              array_append(ARRAY(
                SELECT i.value FROM member_ban_identities i
                 WHERE i.ban_id = b.id AND i.kind = 'meetup'), b.member_id) AS meetup_ids
         FROM member_ban_picture_hashes h
         JOIN member_bans b
           ON b.id = h.ban_id AND b.photo_updated_at = h.photo_updated_at
        WHERE b.lifted_at IS NULL AND h.hash IS NOT NULL
          AND h.version = ${PICTURE_HASH_VERSION}
        ORDER BY h.ban_id`,
    );
    return result.rows.map((r) => ({
      banId: r.ban_id,
      version: r.version,
      hash: r.hash,
      meetupIds: r.meetup_ids,
    }));
  }

  /**
   * Whether the ban is still active with that version of its photo, and is
   * not known by this Meetup id: asked right before an alert is sent.
   */
  async photoStands(ban: BanPhotoVersion, memberId: string): Promise<boolean> {
    assertMemberId(memberId);
    const result = await this.pool.query(
      `SELECT 1 FROM member_bans b
        WHERE b.id = $1 AND b.lifted_at IS NULL
          AND b.photo_updated_at = $2::timestamptz AND b.member_id <> $3
          AND NOT EXISTS (
            SELECT 1 FROM member_ban_identities i
             WHERE i.ban_id = b.id AND i.kind = 'meetup' AND i.value = $3)`,
      [ban.banId, ban.version, memberId],
    );
    return result.rowCount === 1;
  }

  /** Every member's stored hash, by Meetup id. */
  async memberHashes(): Promise<Map<string, StoredPictureHash>> {
    const result = await this.pool.query<{
      member_id: string;
      photo_id: string;
      hash: Buffer | null;
    }>(
      `SELECT member_id, photo_id, hash FROM member_picture_hashes
        WHERE version = ${PICTURE_HASH_VERSION}`,
    );
    return new Map(
      result.rows.map((r) => [
        r.member_id,
        { photoId: r.photo_id, hash: r.hash },
      ]),
    );
  }

  async putMemberHash(
    memberId: string,
    photoId: string,
    hash: Buffer | null,
  ): Promise<void> {
    assertMemberId(memberId);
    assertHash(hash);
    await this.pool.query(
      `INSERT INTO member_picture_hashes (member_id, photo_id, hash, version)
       VALUES ($1, $2, $3, ${PICTURE_HASH_VERSION})
       ON CONFLICT (member_id) DO UPDATE
         SET photo_id = EXCLUDED.photo_id, hash = EXCLUDED.hash,
             version = EXCLUDED.version, hashed_at = now()`,
      [memberId, photoId, hash],
    );
  }

  async deleteMemberHashes(memberIds: readonly string[]): Promise<number> {
    if (memberIds.length === 0) return 0;
    const result = await this.pool.query(
      'DELETE FROM member_picture_hashes WHERE member_id = ANY($1::text[])',
      [memberIds],
    );
    return result.rowCount ?? 0;
  }

  /** Forgets every member's hash, and how far the downloads got. */
  async clearMemberHashes(): Promise<void> {
    await this.pool.query(
      `WITH place AS (DELETE FROM member_picture_state WHERE name = 'cursor')
       DELETE FROM member_picture_hashes`,
    );
  }

  /** Forgets everything the check stored; all of it can be made again. */
  async clearHashes(): Promise<void> {
    await this.clearMemberHashes();
    await this.pool.query('DELETE FROM member_ban_picture_hashes');
  }

  /** The Meetup id the downloads last got to, if any. */
  async cursor(): Promise<string | undefined> {
    const result = await this.pool.query<{ value: string }>(
      `SELECT value FROM member_picture_state WHERE name = 'cursor'`,
    );
    return result.rows[0]?.value;
  }

  async setCursor(memberId: string): Promise<void> {
    assertMemberId(memberId);
    await this.pool.query(
      `INSERT INTO member_picture_state (name, value) VALUES ('cursor', $1)
       ON CONFLICT (name) DO UPDATE
         SET value = EXCLUDED.value, updated_at = now()`,
      [memberId],
    );
  }
}
