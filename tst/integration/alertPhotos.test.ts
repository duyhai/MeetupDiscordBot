import {
  AttachmentBuilder,
  Client,
  EmbedBuilder,
  TextChannel,
} from 'discord.js';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import Configuration from '../../src/configuration.js';
import {
  BanHit,
  productionBanAlertDeps,
  reportBanHits,
} from '../../src/lib/bans/watch/alert.js';
import { PostgresBanRepository } from '../../src/lib/repositories/postgresBanRepository.js';
import { PostgresFeatureFlagRepository } from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { PostgresIdentityRepository } from '../../src/lib/repositories/postgresIdentityRepository.js';
import {
  BLUE,
  colourAt,
  near,
  plain,
  RED,
} from '../lib/alertPhotos/helpers.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// The production wiring on a real database: the stored flag, the ban's photo,
// the member's photo on file, and the claim. Only Discord is a fake.
// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const STAFF = '123456789012345678';

interface Sent {
  embeds: EmbedBuilder[];
  files?: AttachmentBuilder[];
}

(POSTGRES_AVAILABLE ? describe : describe.skip)('photos in a ban alert', () => {
  let schema: { drop(): Promise<void> };
  let pool: pg.Pool;
  let banId: number;
  let sent: Sent[];
  let refuseFiles: boolean;

  const channel = Object.create(TextChannel.prototype) as TextChannel;
  Object.assign(channel, {
    send: async (payload: Sent) => {
      sent.push(payload);
      if (refuseFiles && payload.files) {
        throw Object.assign(new Error('too large'), { status: 413 });
      }
    },
  });
  const client = {
    channels: { fetch: async () => channel },
  } as unknown as Client;

  const setFlag = async (key: 'ban-watch' | 'alert-photos', stage: string) => {
    await pool.query(
      `INSERT INTO feature_flags (key, stage, percent, changed_by)
       VALUES ($1, $2, 0, $3)
       ON CONFLICT (key) DO UPDATE SET stage = EXCLUDED.stage`,
      [key, stage, STAFF],
    );
  };
  const report = () => {
    const hit: BanHit = {
      source: 'roster',
      match: { banId, reason: 'meetup-id' },
      subject: { meetupId: '2002' },
    };
    return reportBanHits(productionBanAlertDeps(client), [hit]);
  };

  beforeAll(async () => {
    schema = await useIsolatedSchema('alertphotos');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    await PostgresFeatureFlagRepository.instance().then((r) =>
      r.get('ban-watch'),
    );
    await PostgresIdentityRepository.instance();
    await pool.query(
      `INSERT INTO meetup_identity (scope_id, meetup_member_id, photo_thumb)
       VALUES ($1, '2002', $2)`,
      [Configuration.meetup.groupId, await plain(BLUE)],
    );
  });

  beforeEach(async () => {
    sent = [];
    refuseFiles = false;
    const bans = await PostgresBanRepository.instance();
    await bans.deleteAllForTest();
    const outcome = await bans.record({
      memberId: '1001',
      memberName: 'Sample Person',
      bannedOn: null,
      notes: 'SECRET-NOTE',
      recordedBy: STAFF,
    });
    if (!outcome.ok) throw new Error('test ban was refused');
    banId = outcome.ban.id;
    await bans.addIdentity(banId, 'meetup', '2002', STAFF);
    await pool.query(
      `UPDATE member_bans SET photo = $2, photo_source = 'profile',
         photo_updated_at = now() WHERE id = $1`,
      [banId, await plain(RED)],
    );
    await setFlag('ban-watch', 'on');
    await setFlag('alert-photos', 'on');
  });

  afterAll(async () => {
    await pool?.end();
    await schema?.drop();
  });

  it('On: one message with both photos, and none on the next run', async () => {
    expect(await report()).toMatchObject({ posted: 1 });
    expect(await report()).toMatchObject({ posted: 0, suppressed: 1 });
    expect(sent).toHaveLength(1);
    const jpeg = sent[0].files?.[0].attachment as Buffer;
    expect(near(await colourAt(jpeg, 200, 250), RED)).toBe(true);
    expect(near(await colourAt(jpeg, 600, 250), BLUE)).toBe(true);
    expect(JSON.stringify(sent[0].embeds)).not.toMatch(/Sample|SECRET/);
  });

  it('Off: the text alone', async () => {
    await setFlag('alert-photos', 'off');
    expect(await report()).toMatchObject({ posted: 1 });
    expect(sent.map((payload) => Object.keys(payload))).toEqual([
      ['embeds', 'allowedMentions'],
    ]);
  });

  it('refused by Discord: the text alone, marked, and not posted again', async () => {
    refuseFiles = true;
    expect(await report()).toMatchObject({ posted: 1, failed: 0 });
    expect(sent.map((payload) => payload.files !== undefined)).toEqual([
      true,
      false,
    ]);
    expect(await report()).toMatchObject({ posted: 0, suppressed: 1 });
    expect(sent).toHaveLength(2);
  });
});
