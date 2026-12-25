import net from 'node:net';
import { inspect } from 'node:util';

import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import Configuration from '../../src/configuration.js';
import { WorkspaceDeadlineError } from '../../src/util/deadline.js';
import type { FlagStage } from '../../src/lib/features/flags.js';
import { countsAsAttended } from '../../src/lib/helpers/countedEvents.js';
import {
  knownPeoplePage,
  listKnownPeople,
  saveKnownPeople,
} from '../../src/lib/photoBackfill/service.js';
import { photoPrint } from '../../src/lib/photoBackfill/seenPhotos.js';
import {
  KNOWN_PEOPLE_RULES,
  KnownPeopleRules,
} from '../../src/lib/photoBackfill/types.js';
import { PostgresBanRepository } from '../../src/lib/repositories/postgresBanRepository.js';
import {
  PostgresCheckinRepository,
  correctCheckinMark,
} from '../../src/lib/repositories/postgresCheckinRepository.js';
import { PostgresFeatureFlagRepository } from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import {
  PhotoBackfillStorageError,
  LIMITS,
  PostgresPhotoBackfillRepository,
  ensurePhotoBackfillSchema,
} from '../../src/lib/repositories/postgresPhotoBackfillRepository.js';
import { MAX_THUMB_BYTES } from '../../src/lib/repositories/postgresIdentityRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

// Invented people and events.
const NOW = new Date('2026-12-12T02:30:00Z');
const LEADER = '700000000000000001';
const LEADER_MEETUP = '5001';
const LEADER_2 = '700000000000000002';
const LEADER_2_MEETUP = '5002';
const UNLINKED = '700000000000000003';
const SECOND_ACCOUNT = '700000000000000004';
const HOST = '4242';
const COHOST = '4243';
const ANA = '1001';
const KAI = '1002';
const LEE = '1003';
const DOOR = '900';
const APP = `photo-backfill-test-${process.pid}`;
/** What the test holds to keep another transaction waiting at its commit. */
const GATE = 990_001;

/** Begins like a PNG, so it counts as a picture; `drawn` tells them apart. */
const picture = (drawn: string) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(drawn),
  ]);

const daysAgo = (days: number) =>
  new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresPhotoBackfillRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresPhotoBackfillRepository;
    let checkin: PostgresCheckinRepository;
    let bans: PostgresBanRepository;

    const event = (
      id: string,
      over: {
        title?: string;
        at?: Date;
        status?: string;
        hosts?: string[];
        deleted?: boolean;
      } = {},
    ) =>
      pool.query(
        `INSERT INTO meetup_events (event_id, title, date_time, status, host_ids, listed_at, deleted_at)
         VALUES ($1, $2, $3, $4, $5, now(), $6)`,
        [
          id,
          over.title ?? 'Sample picnic',
          over.at ?? daysAgo(30),
          over.status ?? 'PAST',
          over.hosts ?? [],
          over.deleted ? NOW : null,
        ],
      );
    const rsvp = (eventId: string, memberId: string, status = 'YES') =>
      pool.query(
        `INSERT INTO meetup_event_rsvps (event_id, member_id, status, fetched_at)
         VALUES ($1, $2, $3, now())`,
        [eventId, memberId, status],
      );
    const identity = (
      memberId: string,
      name: string | null = `Sample ${memberId}`,
      photo: Buffer | null = picture(`drawn ${memberId}`),
      scope = Configuration.meetup.groupId,
    ) =>
      pool.query(
        `INSERT INTO meetup_identity (scope_id, meetup_member_id, name, photo_id, photo_thumb)
         VALUES ($1, $2, $3, $4, $5)`,
        [scope, memberId, name, photo && `p${memberId}`, photo],
      );
    /** A reading of the group's events; once a full one ended, all are here. */
    const snapshotRun = (kind: 'full' | 'incremental', finished: boolean) =>
      pool.query(
        `INSERT INTO meetup_snapshot_runs (trigger, kind, finished_at)
         VALUES ('job', $1, $2)`,
        [kind, finished ? NOW : null],
      );
    /** Someone who belongs on the list. */
    const regular = async (...ids: string[]) => {
      await event('100');
      for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        await rsvp('100', id);
        // eslint-disable-next-line no-await-in-loop
        await identity(id);
      }
    };
    const ban = async (memberId: string, lifted = false) => {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO member_bans (member_id, recorded_by, lifted_at, lifted_by, lift_reason)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [
          memberId,
          LEADER,
          lifted ? NOW : null,
          lifted ? LEADER : null,
          lifted ? 'made up' : null,
        ],
      );
      return rows[0].id;
    };
    const recordBan = (memberId: string) =>
      bans.record({
        memberId,
        memberName: '',
        bannedOn: null,
        notes: '',
        recordedBy: LEADER,
      });
    const link = (discordId: string, meetupId: string) =>
      pool.query(
        `INSERT INTO members (discord_user_id, meetup_id, onboard_method)
         VALUES ($1, $2, 'manual')`,
        [discordId, meetupId],
      );
    const everyone = async (ids: readonly string[]) => new Set(ids);
    const list = (over: { rules?: KnownPeopleRules; gone?: string[] } = {}) =>
      listKnownPeople({
        store: new PostgresPhotoBackfillRepository(pool, over.rules),
        membersInGroup: async (ids) =>
          new Set(ids.filter((id) => !over.gone?.includes(id))),
        now: NOW,
      });
    const onList = async (over: Parameters<typeof list>[0] = {}) =>
      (await list(over)).people.map((p) => p.memberId);
    const reasons = async (over: Parameters<typeof list>[0] = {}) =>
      Object.fromEntries(
        (await list(over)).leftOut.map((p) => [p.memberId, p.reasons]),
      );
    /** Every photo was shown to the leader as it is now, unless told. */
    const save = async (
      memberIds: string[],
      over: {
        by?: string;
        gone?: string[];
        seen?: Map<string, string>;
        leftOut?: string[];
      } = {},
    ) =>
      saveKnownPeople({
        store: repo,
        membersInGroup: async (ids) =>
          new Set(ids.filter((id) => !over.gone?.includes(id))),
        leaderDiscordId: over.by ?? LEADER,
        memberIds,
        leftOut: over.leftOut ?? [],
        seenPhotos: over.seen ?? (await repo.photoPrints(memberIds)),
        now: NOW,
      });
    /** Saves and gives the batch id; anything but a save fails the test. */
    const saved = async (...memberIds: string[]) => {
      const outcome = await save(memberIds);
      if (outcome.kind !== 'saved') {
        throw new Error(`not saved: ${JSON.stringify(outcome)}`);
      }
      return outcome.batchId;
    };
    const undo = (batchId: number, by = LEADER_2) =>
      repo.undoSave({ batchId, leaderDiscordId: by, now: NOW });
    const undoOne = (batchId: number, memberId: string, by = LEADER_2) =>
      repo.undoPerson({ batchId, memberId, leaderDiscordId: by, now: NOW });
    const hostMark = (
      memberId: string,
      answer: Parameters<PostgresCheckinRepository['mark']>[0]['answer'],
      over: {
        eventId?: string;
        at?: Date;
        by?: string;
        queued?: boolean;
        sent?: { client: string; seq: number };
        seen?: 'here' | 'matched' | 'not-sure' | 'no-show' | null;
      } = {},
    ) =>
      checkin.mark({
        eventId: over.eventId ?? DOOR,
        memberId,
        answer,
        markedBy: over.by ?? HOST,
        at: over.at ?? NOW,
        queued: over.queued,
        sent: over.sent,
        seen: over.seen,
      });
    const noShowSwitches = async (stage: FlagStage) => {
      const flags = await PostgresFeatureFlagRepository.instance();
      for (const key of ['check-in', 'no-shows-both-sources'] as const) {
        // eslint-disable-next-line no-await-in-loop
        const { version } = await flags.get(key);
        // eslint-disable-next-line no-await-in-loop
        await flags.set(key, { stage, percent: 0 }, version, LEADER);
      }
    };
    /** Our no-show marks count, as if turned on long before the events. */
    const noShowsCount = async () => {
      await noShowSwitches('on');
      await pool.query('ALTER TABLE feature_flag_events DISABLE TRIGGER USER');
      await pool.query('UPDATE feature_flag_events SET at = $1', [
        daysAgo(700),
      ]);
      await pool.query('ALTER TABLE feature_flag_events ENABLE TRIGGER USER');
    };
    const checks = async () =>
      (
        await pool.query(
          `SELECT meetup_member_id AS member, source, checked_by, event_id, batch_id
             FROM member_photo_checks ORDER BY meetup_member_id`,
        )
      ).rows as unknown[];
    const log = async () =>
      (
        await pool.query(
          `SELECT batch_id, member_id, change, by_discord, by_meetup, at
             FROM photo_check_log ORDER BY id`,
        )
      ).rows as unknown[];
    const countOf = async (table: string) =>
      (await pool.query(`SELECT 1 FROM ${table}`)).rowCount;
    const byHost = (member: string, eventId = DOOR) => ({
      member,
      source: 'host',
      checked_by: HOST,
      event_id: eventId,
      batch_id: null,
    });

    beforeAll(async () => {
      schema = await useIsolatedSchema('photo_backfill');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 8,
        application_name: APP,
      });
      // The schema is empty: instance() has to make everything it reads.
      await PostgresPhotoBackfillRepository.instance();
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE photo_check_left_out, photo_check_log, photo_check_batches, member_photo_checks,
                  event_checkin_marks, event_checkin_log, event_checkin_state,
                  event_checkin_notes, event_checkin_doubts, meetup_events, meetup_event_rsvps,
                  meetup_identity, members, member_bans, member_ban_identities,
                  meetup_snapshot_runs, suspension_records RESTART IDENTITY CASCADE`,
      );
      await pool.query(
        `INSERT INTO members (discord_user_id, meetup_id, onboard_method)
         VALUES ($1, $2, 'manual'), ($3, $4, 'manual'), ($5, NULL, 'manual')`,
        [LEADER, LEADER_MEETUP, LEADER_2, LEADER_2_MEETUP, UNLINKED],
      );
      await snapshotRun('full', true);
      repo = new PostgresPhotoBackfillRepository(pool);
      checkin = new PostgresCheckinRepository(pool);
      bans = new PostgresBanRepository(pool);
    });

    afterEach(async () => {
      const flags = await PostgresFeatureFlagRepository.instance();
      if ((await flags.get('no-shows-both-sources')).stage !== 'off') {
        await noShowSwitches('off');
      }
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    describe('the tables', () => {
      it('can be made again, twice at once, and keep what they hold', async () => {
        await regular(ANA);
        await hostMark(KAI, 'matched');
        await saved(ANA);
        const before = [await checks(), await log()];
        await Promise.all([
          ensurePhotoBackfillSchema(pool),
          ensurePhotoBackfillSchema(pool),
        ]);
        expect([await checks(), await log()]).toEqual(before);
      });

      it('two processes can start together on an empty database', async () => {
        const fresh = await useIsolatedSchema('photo_backfill_fresh');
        const pools = [0, 1].map(
          () => new pg.Pool({ connectionString: process.env.DATABASE_URL }),
        );
        try {
          await Promise.all(pools.map((p) => ensurePhotoBackfillSchema(p)));
          const { rows } = await pools[0].query(
            'SELECT count(*)::int AS n FROM photo_check_batches',
          );
          expect(rows).toEqual([{ n: 0 }]);
        } finally {
          await Promise.all(pools.map((p) => p.end()));
          await fresh.drop();
        }
      });

      it('refuse a Discord id where a Meetup id belongs', async () => {
        await expect(
          pool.query(
            `INSERT INTO photo_check_batches (saved_by_discord, saved_by_meetup, saved_at, people)
             VALUES ($1, $1, now(), 1)`,
            [LEADER],
          ),
        ).rejects.toMatchObject({ code: '23514' });
      });
    });

    describe('who is on the list', () => {
      it('people who came, most events first, with their count and last event', async () => {
        await regular(ANA, KAI);
        await event('101', { at: daysAgo(5) });
        await rsvp('101', KAI, 'ATTENDED');
        const { people, leftOut } = await list();
        expect(people).toEqual([
          {
            memberId: KAI,
            name: 'Sample 1002',
            events: 2,
            lastEvent: daysAgo(5),
          },
          {
            memberId: ANA,
            name: 'Sample 1001',
            events: 1,
            lastEvent: daysAgo(30),
          },
        ]);
        expect(leftOut).toEqual([]);
      });

      it('an event counts by the attended rule, and only once it is over', async () => {
        await identity(ANA);
        await event('200', { status: 'ACTIVE' });
        await event('201', { deleted: true });
        await event('202', { at: daysAgo(-2) });
        await event('203', { status: 'CANCELLED' });
        await event('204');
        await Promise.all(
          ['200', '201', '202', '203'].map((id) => rsvp(id, ANA)),
        );
        await rsvp('204', ANA, 'WAITLIST');
        expect(await onList()).toEqual([]);
      });

      it('an event where a host marked them as a no-show does not count, until that is taken back', async () => {
        await noShowsCount();
        await regular(ANA);
        await event('101', { at: daysAgo(5), hosts: [KAI] });
        await rsvp('101', ANA);
        await identity(KAI);
        await hostMark(ANA, 'no-show', { eventId: '101' });
        await hostMark(KAI, 'no-show', { eventId: '101' });
        expect((await list()).people).toEqual([
          {
            memberId: ANA,
            name: 'Sample 1001',
            events: 1,
            lastEvent: daysAgo(30),
          },
        ]);
        await hostMark(ANA, 'no-show', { eventId: '100' });
        expect(await onList()).toEqual([]);
        expect(await save([ANA])).toMatchObject({
          people: [{ memberId: ANA, reasons: ['no-recent-event'] }],
        });
        await hostMark(ANA, null, { eventId: '100' });
        expect(await onList()).toEqual([ANA]);
      });

      it('titles are read as the shared attended rule reads them', async () => {
        const titles = [
          'Sample picnic',
          'CANCELLED: Sample picnic',
          'Sample picnic (canceled)',
          'Sample cancellation workshop',
          '[Open House] Sample',
        ];
        for (const [i, title] of titles.entries()) {
          const id = String(3001 + i);
          // eslint-disable-next-line no-await-in-loop
          await event(String(301 + i), { title });
          // eslint-disable-next-line no-await-in-loop
          await rsvp(String(301 + i), id);
          // eslint-disable-next-line no-await-in-loop
          await identity(id);
        }
        expect((await onList()).sort()).toEqual(
          titles
            .map((title, i) => ({ title, id: String(3001 + i) }))
            .filter(countsAsAttended)
            .map(({ id }) => id),
        );
      });

      it('the 12 months run back from now', async () => {
        await event('400', { at: new Date('2025-12-12T02:30:00Z') });
        await event('401', { at: new Date('2025-12-12T02:29:00Z') });
        await rsvp('400', ANA);
        await rsvp('401', KAI);
        await identity(ANA);
        await identity(KAI);
        expect(await onList()).toEqual([ANA]);
        const longer = { ...KNOWN_PEOPLE_RULES, activeMonths: 13 };
        expect(await onList({ rules: longer })).toEqual([ANA, KAI]);
      });

      it('hosts count without an RSVP, Open Houses too, and once an event', async () => {
        await identity(ANA);
        await identity(KAI);
        await event('500', { title: '[Open House] Sample', hosts: [ANA] });
        await event('501', { hosts: [KAI] });
        await rsvp('501', KAI);
        const { people } = await list();
        expect(people.map((p) => [p.memberId, p.events])).toEqual([
          [ANA, 1],
          [KAI, 1],
        ]);
      });

      it('hosting a cancelled, deleted or future event does not count', async () => {
        await identity(ANA);
        await event('510', { title: 'Cancelled: Sample', hosts: [ANA] });
        await event('511', { deleted: true, hosts: [ANA] });
        await event('512', {
          at: daysAgo(-3),
          status: 'ACTIVE',
          hosts: [ANA],
        });
        expect(await list()).toEqual({ people: [], leftOut: [] });
      });

      it('a person with no stored name is on it, without one', async () => {
        await event('100');
        await rsvp('100', ANA);
        await identity(ANA, null);
        expect((await list()).people[0]).toMatchObject({
          memberId: ANA,
          name: null,
        });
      });

      it('needs as many events as the rule says', async () => {
        await regular(ANA, KAI);
        await event('101');
        await rsvp('101', KAI);
        const rules = { ...KNOWN_PEOPLE_RULES, activeMinEvents: 2 };
        expect(await onList({ rules })).toEqual([KAI]);
      });
    });

    describe('who is left off, and why', () => {
      it('left the group', async () => {
        await regular(ANA, KAI);
        expect(await onList({ gone: [ANA] })).toEqual([KAI]);
        expect(await reasons({ gone: [ANA] })).toEqual({
          [ANA]: ['left-group'],
        });
      });

      it('already photo-checked, by a host or by an earlier save', async () => {
        await regular(ANA, KAI, LEE);
        await hostMark(ANA, 'matched');
        await saved(KAI);
        expect(await onList()).toEqual([LEE]);
        expect(await reasons()).toEqual({
          [ANA]: ['already-checked'],
          [KAI]: ['already-checked'],
        });
      });

      it('banned now, under this account or another one on the ban; a lifted ban is over', async () => {
        await regular(ANA, KAI, LEE);
        const id = await ban(ANA);
        await ban(LEE, true);
        await pool.query(
          `INSERT INTO member_ban_identities (ban_id, kind, value, added_by)
           VALUES ($1, 'meetup', $2, $3)`,
          [id, KAI, LEADER],
        );
        expect(await onList()).toEqual([LEE]);
        expect(await reasons()).toEqual({
          [ANA]: ['banned'],
          [KAI]: ['banned'],
        });
      });

      it('banned by the Discord account linked to them, in the list and the save', async () => {
        await regular(ANA, KAI);
        await link(SECOND_ACCOUNT, ANA);
        // The ban itself is on another Meetup account.
        const id = await ban('9999');
        await bans.addIdentity(id, 'discord', SECOND_ACCOUNT, LEADER);
        expect(await onList()).toEqual([KAI]);
        expect(await reasons()).toEqual({ [ANA]: ['banned'] });
        expect(await save([ANA, KAI])).toEqual({
          kind: 'dropped-off',
          people: [{ memberId: ANA, reasons: ['banned'], notSureAt: null }],
        });
        expect(await checks()).toEqual([]);
        // Lifted, it says nothing about them any more.
        await bans.lift(id, LEADER, 'made up');
        expect(await onList()).toEqual([ANA, KAI]);
      });

      it('means what the ban watch is certain of: an id, never a likeness', async () => {
        await regular(ANA, KAI);
        // The banned member's own linked account names nobody else, and a
        // name on a ban is only a likeness.
        await link(SECOND_ACCOUNT, '9999');
        const id = await ban('9999');
        await bans.addIdentity(id, 'name', 'Sample 1001', LEADER);
        expect(await onList()).toEqual([ANA, KAI]);
      });

      it('no usable photo on file for this group', async () => {
        await event('100');
        for (const id of [ANA, KAI, LEE, '1004', '1005']) {
          // eslint-disable-next-line no-await-in-loop
          await rsvp('100', id);
        }
        await identity(ANA, 'Sample 1001', null);
        await identity(KAI, 'Sample 1002', Buffer.alloc(0));
        await identity(LEE, 'Sample 1003', Buffer.alloc(MAX_THUMB_BYTES + 1));
        await identity('1004', 'Sample 1004', Buffer.from('drawn'), 'other');
        expect(await onList()).toEqual([]);
        expect(await reasons()).toEqual(
          Object.fromEntries(
            [ANA, KAI, LEE, '1004', '1005'].map((id) => [id, ['no-photo']]),
          ),
        );
        const rules = { ...KNOWN_PEOPLE_RULES, leaveOffNoPhoto: false };
        expect(await onList({ rules })).toHaveLength(5);
      });

      it('a host was not sure, with the date, until the host takes it back', async () => {
        await regular(ANA);
        await hostMark(ANA, 'not-sure', { at: daysAgo(3) });
        expect((await list()).leftOut).toEqual([
          { memberId: ANA, reasons: ['not-sure'], notSureAt: daysAgo(3) },
        ]);
        const rules = { ...KNOWN_PEOPLE_RULES, leaveOffNotSure: false };
        expect(await onList({ rules })).toEqual([ANA]);
        await hostMark(ANA, null);
        expect(await onList()).toEqual([ANA]);
      });

      it('a later match settles an earlier doubt, not the other way round', async () => {
        await regular(ANA, KAI);
        await hostMark(ANA, 'not-sure', { eventId: '901', at: daysAgo(9) });
        await hostMark(ANA, 'matched', { eventId: '902', at: daysAgo(2) });
        await hostMark(KAI, 'matched', { eventId: '901', at: daysAgo(9) });
        await hostMark(KAI, 'not-sure', { eventId: '902', at: daysAgo(2) });
        expect(await reasons()).toEqual({
          [ANA]: ['already-checked'],
          [KAI]: ['already-checked', 'not-sure'],
        });
      });

      describe('the doubt stays', () => {
        const doubted = { [ANA]: ['not-sure'] };

        it.each(['no-show', 'here'] as const)(
          'when the mark is changed to %s, by a co-host or the same host',
          async (answer) => {
            await regular(ANA);
            await hostMark(ANA, 'not-sure', { at: daysAgo(3) });
            await hostMark(ANA, answer, { at: daysAgo(2), by: COHOST });
            expect(await reasons()).toEqual(doubted);
            await hostMark(ANA, 'not-sure', { at: daysAgo(1) });
            await hostMark(ANA, answer);
            expect((await list()).leftOut).toEqual([
              { memberId: ANA, reasons: ['not-sure'], notSureAt: daysAgo(1) },
            ]);
          },
        );

        it('when a co-host takes the mark away; the host who had it can', async () => {
          await regular(ANA);
          await hostMark(ANA, 'not-sure');
          await hostMark(ANA, null, { by: COHOST });
          expect(await reasons()).toEqual(doubted);
          await hostMark(ANA, 'not-sure');
          await hostMark(ANA, null);
          expect(await onList()).toEqual([ANA]);
        });

        it("when a host takes back their own, and a co-host's or another event's is left", async () => {
          await regular(ANA);
          await hostMark(ANA, 'not-sure');
          await hostMark(ANA, 'not-sure', { by: COHOST });
          await hostMark(ANA, null);
          expect(await reasons()).toEqual(doubted);
          await hostMark(ANA, 'not-sure', { by: COHOST });
          await hostMark(ANA, null, { by: COHOST });
          expect(await onList()).toEqual([ANA]);
          await hostMark(ANA, 'not-sure', { eventId: '901' });
          await hostMark(ANA, 'not-sure');
          await hostMark(ANA, null);
          expect(await reasons()).toEqual(doubted);
        });

        it('until a later match, and comes back when that match is taken away', async () => {
          await regular(ANA);
          await hostMark(ANA, 'not-sure', { eventId: '901', at: daysAgo(9) });
          await hostMark(ANA, 'here', { eventId: '901', at: daysAgo(8) });
          await hostMark(ANA, 'matched', { eventId: '902', at: daysAgo(2) });
          expect(await reasons()).toEqual({ [ANA]: ['already-checked'] });
          await hostMark(ANA, null, { eventId: '902' });
          expect(await reasons()).toEqual(doubted);
        });

        it('when the version before this one stored the mark, and no doubt', async () => {
          await regular(ANA);
          await pool.query(
            `INSERT INTO event_checkin_marks (event_id, member_id, answer, marked_by, marked_at)
             VALUES ($1, $2, 'not-sure', $3, $4)`,
            [DOOR, ANA, HOST, daysAgo(1)],
          );
          expect(await reasons()).toEqual(doubted);
          await hostMark(ANA, 'no-show', { by: COHOST });
          expect(await reasons()).toEqual(doubted);
        });
      });

      it('suspended people stay on, unless the rule changes', async () => {
        await regular(ANA, KAI);
        // ANA's last day is today on the Pacific clock (11 December).
        await pool.query(
          `INSERT INTO suspension_records (member_id, suspended_at, duration_days)
           VALUES ($1, '2026-12-02T00:00:00Z', 10), ($2, '2026-12-01T00:00:00Z', 10)`,
          [ANA, KAI],
        );
        // A voided one never counts.
        await pool.query(
          `INSERT INTO suspension_records (member_id, suspended_at, duration_days, voided_at)
           VALUES ($1, '2026-12-03T00:00:00Z', 90, now())`,
          [KAI],
        );
        expect(await onList()).toEqual([ANA, KAI]);
        const rules = { ...KNOWN_PEOPLE_RULES, leaveOffSuspended: true };
        expect(await onList({ rules })).toEqual([KAI]);
        expect(await reasons({ rules })).toEqual({ [ANA]: ['suspended'] });
      });
    });

    describe('saving', () => {
      it("stores the leader's Meetup id, the batch and a log line each", async () => {
        await regular(ANA, KAI);
        expect(await save([ANA, KAI])).toEqual({
          kind: 'saved',
          batchId: 1,
          marked: [ANA, KAI],
          alreadyChecked: [],
        });
        expect(await checks()).toEqual(
          [ANA, KAI].map((member) => ({
            member,
            source: 'backfill',
            checked_by: LEADER_MEETUP,
            event_id: null,
            batch_id: 1,
          })),
        );
        const { rows } = await pool.query('SELECT * FROM photo_check_batches');
        expect(rows).toEqual([
          {
            id: 1,
            saved_by_discord: LEADER,
            saved_by_meetup: LEADER_MEETUP,
            saved_at: NOW,
            people: 2,
            undone_at: null,
            undone_by_discord: null,
            undone_by_meetup: null,
          },
        ]);
        expect(await log()).toEqual(
          [ANA, KAI].map((member) => ({
            batch_id: 1,
            member_id: member,
            change: 'marked',
            by_discord: LEADER,
            by_meetup: LEADER_MEETUP,
            at: NOW,
          })),
        );
        // Check-in takes it at once.
        expect(await checkin.photoChecked([ANA, KAI])).toEqual(
          new Set([ANA, KAI]),
        );
      });

      it('a leader with no linked Meetup account saves nothing', async () => {
        await regular(ANA);
        expect(await save([ANA], { by: UNLINKED })).toEqual({
          kind: 'not-linked',
        });
        expect(await save([ANA], { by: '700000000000000009' })).toEqual({
          kind: 'not-linked',
        });
        expect(await checks()).toEqual([]);
        expect(await countOf('photo_check_batches')).toBe(0);
      });

      it('never stores a Discord id as checked_by, and takes no Meetup id as the leader', async () => {
        await regular(ANA);
        await expect(save([ANA], { by: LEADER_MEETUP })).rejects.toThrow(
          RangeError,
        );
        // A broken link that holds the Discord id itself.
        await pool.query(
          'UPDATE members SET meetup_id = discord_user_id WHERE discord_user_id = $1',
          [LEADER],
        );
        await expect(save([ANA])).rejects.toThrow('not a Meetup member id');
        expect(await checks()).toEqual([]);
      });

      it('a second save skips people already checked and keeps their first record', async () => {
        await regular(ANA, KAI, LEE);
        await saved(ANA);
        await hostMark(KAI, 'matched');
        const before = await checks();
        expect(await save([ANA, KAI, LEE], { by: LEADER_2 })).toEqual({
          kind: 'saved',
          batchId: 2,
          marked: [LEE],
          alreadyChecked: [ANA, KAI],
        });
        expect((await checks()).slice(0, 2)).toEqual(before);
        expect(await save([ANA, KAI, LEE])).toEqual({
          kind: 'nothing-new',
          alreadyChecked: [ANA, KAI, LEE],
        });
        expect(await countOf('photo_check_batches')).toBe(2);
      });

      it('saves nobody when anyone has dropped off since, and says who and why', async () => {
        const ids = [ANA, KAI, LEE, '1004', '1005', '1006', '1007'];
        await regular(...ids);
        await ban(KAI);
        await hostMark(LEE, 'not-sure', { at: daysAgo(1) });
        await pool.query(
          `UPDATE meetup_identity SET photo_thumb = NULL WHERE meetup_member_id = '1004'`,
        );
        await pool.query(
          `DELETE FROM meetup_event_rsvps WHERE member_id = '1005'`,
        );
        await hostMark('1007', 'matched');
        expect(
          await save([...ids, '9999', 'junk'], { gone: ['1006', '9999'] }),
        ).toEqual({
          kind: 'dropped-off',
          people: [
            { memberId: KAI, reasons: ['banned'], notSureAt: null },
            { memberId: LEE, reasons: ['not-sure'], notSureAt: daysAgo(1) },
            { memberId: '1004', reasons: ['no-photo'], notSureAt: null },
            { memberId: '1005', reasons: ['no-recent-event'], notSureAt: null },
            { memberId: '1006', reasons: ['left-group'], notSureAt: null },
            { memberId: '9999', reasons: ['not-on-our-list'], notSureAt: null },
            { memberId: 'junk', reasons: ['not-on-our-list'], notSureAt: null },
          ],
        });
        expect(await checks()).toEqual([byHost('1007')]);
        expect(await countOf('photo_check_batches')).toBe(0);
        expect(await log()).toEqual([]);
      });

      it('an empty save is refused', async () => {
        await expect(save([])).rejects.toThrow(RangeError);
      });
    });

    describe('undo', () => {
      it('of a whole save takes back that save only, and the log keeps both lines', async () => {
        await regular(ANA, KAI, LEE);
        const first = await saved(ANA, KAI);
        const second = await saved(LEE);
        expect(await undo(first)).toEqual({
          kind: 'undone',
          removed: [ANA, KAI],
          keptAsHostCheck: [],
        });
        expect(await checks()).toMatchObject([
          { member: LEE, batch_id: second },
        ]);
        expect(await onList()).toEqual([ANA, KAI]);
        const undone = {
          batch_id: first,
          change: 'undone',
          by_discord: LEADER_2,
          by_meetup: LEADER_2_MEETUP,
          at: NOW,
        };
        expect((await log()).slice(3)).toEqual([
          { ...undone, member_id: ANA },
          { ...undone, member_id: KAI },
        ]);
        expect((await log())[0]).toMatchObject({
          member_id: ANA,
          change: 'marked',
          by_meetup: LEADER_MEETUP,
        });
        const { rows } = await pool.query(
          `SELECT undone_at, undone_by_discord, undone_by_meetup
             FROM photo_check_batches ORDER BY id`,
        );
        expect(rows).toEqual([
          {
            undone_at: NOW,
            undone_by_discord: LEADER_2,
            undone_by_meetup: LEADER_2_MEETUP,
          },
          { undone_at: null, undone_by_discord: null, undone_by_meetup: null },
        ]);
      });

      it('twice does nothing, even when the person was marked again since', async () => {
        await regular(ANA);
        const first = await saved(ANA);
        await undo(first);
        await saved(ANA);
        const before = [await checks(), await log()];
        expect(await undo(first)).toEqual({ kind: 'already-undone' });
        expect(await undoOne(first, ANA)).toEqual({ kind: 'already-undone' });
        expect([await checks(), await log()]).toEqual(before);
      });

      it('of one person leaves the rest of the save', async () => {
        await regular(ANA, KAI);
        const batch = await saved(ANA, KAI);
        expect(await undoOne(batch, ANA)).toEqual({
          kind: 'undone',
          removed: [ANA],
          keptAsHostCheck: [],
        });
        expect(await undoOne(batch, ANA)).toEqual({ kind: 'already-undone' });
        expect(await checks()).toMatchObject([{ member: KAI }]);
        // The rest of the save can still be undone.
        expect(await undo(batch)).toMatchObject({ removed: [KAI] });
        expect(await log()).toHaveLength(4);
      });

      it('of a save or person that does not exist says so', async () => {
        await regular(ANA, KAI);
        const batch = await saved(ANA);
        expect(await undo(99)).toEqual({ kind: 'not-found' });
        expect(await undoOne(99, ANA)).toEqual({ kind: 'not-found' });
        expect(await undoOne(batch, KAI)).toEqual({ kind: 'not-found' });
        await expect(undo(1.5)).rejects.toThrow(RangeError);
      });

      it('works for a leader with no linked account, who is logged by Discord id', async () => {
        await regular(ANA);
        const batch = await saved(ANA);
        expect(await undo(batch, UNLINKED)).toMatchObject({ kind: 'undone' });
        expect((await log())[1]).toMatchObject({
          by_discord: UNLINKED,
          by_meetup: null,
        });
        await expect(undo(batch, LEADER_MEETUP)).rejects.toThrow(RangeError);
      });
    });

    describe('who a leader left out', () => {
      const EVERYONE = [ANA, KAI, LEE];
      const leftOut = async (by = LEADER, now = NOW) =>
        [
          ...(await repo.leftOutBy({
            leaderDiscordId: by,
            memberIds: EVERYONE,
            now,
          })),
        ].sort();

      it('is remembered with the save, for that leader only', async () => {
        await regular(...EVERYONE);
        await save([ANA], { leftOut: [KAI, LEE] });
        expect(await leftOut()).toEqual([KAI, LEE]);
        expect(await leftOut(LEADER_2)).toEqual([]);
        // It counts against nobody: another leader can mark them.
        expect(await save([KAI], { by: LEADER_2 })).toMatchObject({
          kind: 'saved',
          marked: [KAI],
        });
        // Exactly this is stored.
        const { rows } = await pool.query(
          'SELECT * FROM photo_check_left_out ORDER BY member_id',
        );
        expect(rows).toEqual(
          [KAI, LEE].map((member_id) => ({
            leader_discord: LEADER,
            member_id,
            left_out_at: NOW,
          })),
        );
      });

      it('is not remembered when nothing was saved', async () => {
        await regular(...EVERYONE);
        expect(
          await save([ANA], { leftOut: [KAI], gone: [ANA] }),
        ).toMatchObject({ kind: 'dropped-off' });
        await saved(LEE);
        expect(await save([LEE], { leftOut: [KAI] })).toMatchObject({
          kind: 'nothing-new',
        });
        expect(await save([ANA], { leftOut: [KAI], by: UNLINKED })).toEqual({
          kind: 'not-linked',
        });
        expect(await leftOut()).toEqual([]);
        expect(await leftOut(UNLINKED)).toEqual([]);
      });

      it('is written with the save or not at all', async () => {
        await regular(...EVERYONE);
        await pool.query(
          `ALTER TABLE photo_check_left_out
             ADD CONSTRAINT made_up CHECK (member_id <> '${KAI}')`,
        );
        try {
          await expect(save([ANA], { leftOut: [KAI] })).rejects.toThrow(
            PhotoBackfillStorageError,
          );
        } finally {
          await pool.query(
            'ALTER TABLE photo_check_left_out DROP CONSTRAINT made_up',
          );
        }
        expect(await checks()).toEqual([]);
        expect(await log()).toEqual([]);
      });

      it('ends when the leader ticks and saves them; an undo of that save does not bring it back', async () => {
        await regular(...EVERYONE);
        await save([ANA], { leftOut: [KAI, LEE] });
        const second = await saved(KAI);
        expect(await leftOut()).toEqual([LEE]);
        await undo(second, LEADER);
        expect(await leftOut()).toEqual([LEE]);
      });

      it('starts for whoever takes back one person', async () => {
        await regular(...EVERYONE);
        const batch = await saved(ANA, KAI);
        await undoOne(batch, KAI, LEADER_2);
        expect(await leftOut(LEADER_2)).toEqual([KAI]);
        expect(await leftOut()).toEqual([]);
      });

      it('does not start when the person stays photo-checked by a host', async () => {
        await regular(ANA);
        const batch = await saved(ANA);
        await hostMark(ANA, 'matched');
        expect(await undoOne(batch, ANA)).toMatchObject({
          keptAsHostCheck: [ANA],
        });
        expect(await leftOut(LEADER_2)).toEqual([]);
      });

      it('a new photo changes nothing', async () => {
        await regular(...EVERYONE);
        await save([ANA], { leftOut: [KAI] });
        await pool.query(
          'UPDATE meetup_identity SET photo_thumb = $2 WHERE meetup_member_id = $1',
          [KAI, picture('another')],
        );
        expect(await leftOut()).toEqual([KAI]);
      });

      it('lasts 12 months from the last time they were left out', async () => {
        await regular(...EVERYONE);
        await pool.query(
          `INSERT INTO photo_check_left_out (leader_discord, member_id, left_out_at)
           VALUES ($1, $2, $3)`,
          [LEADER, KAI, daysAgo(400)],
        );
        expect(await leftOut()).toEqual([]);
        await save([ANA], { leftOut: [KAI] });
        expect(await leftOut(LEADER, daysAgo(-360))).toEqual([KAI]);
        expect(await leftOut(LEADER, daysAgo(-370))).toEqual([]);
      });

      it('is deleted, for every leader, once they left the group or it is too old', async () => {
        await regular(...EVERYONE);
        await save([ANA], { leftOut: [KAI, LEE] });
        await pool.query(
          `INSERT INTO photo_check_left_out (leader_discord, member_id, left_out_at)
           VALUES ($1, $2, $3), ($1, $4, $5)`,
          [LEADER_2, KAI, NOW, ANA, daysAgo(400)],
        );
        await repo.forgetLeftOut({
          goneIds: [KAI],
          cameWithPhoto: EVERYONE,
          eventsRead: await repo.eventsRead(),
          now: NOW,
        });
        const { rows } = await pool.query(
          'SELECT leader_discord, member_id FROM photo_check_left_out',
        );
        expect(rows).toEqual([{ leader_discord: LEADER, member_id: LEE }]);
      });

      describe('when the list is opened', () => {
        const NOEL = '1004';
        const ZOE = '1005';
        const open = async (
          gone: string[] = [],
          whileMeetupAnswers: () => Promise<unknown> = async () => undefined,
        ) => {
          const { goneIds, cameWithPhoto, eventsRead } = await knownPeoplePage({
            store: repo,
            membersInGroup: async (ids) => {
              await whileMeetupAnswers();
              return new Set(ids.filter((id) => !gone.includes(id)));
            },
            skip: 0,
            now: NOW,
          });
          await repo.forgetLeftOut({
            goneIds,
            cameWithPhoto,
            eventsRead,
            now: NOW,
          });
        };
        const kept = async () =>
          (
            await pool.query<{ member_id: string }>(
              'SELECT member_id FROM photo_check_left_out ORDER BY member_id',
            )
          ).rows.map((row) => row.member_id);

        it('is deleted for who has no photo or no recent event, and kept for who may come back on it', async () => {
          await regular(...EVERYONE, NOEL, ZOE, '1006');
          await save(['1006'], { leftOut: [...EVERYONE, NOEL, ZOE] });
          await open();
          expect(await kept()).toEqual([...EVERYONE, NOEL, ZOE]);
          await pool.query(
            'UPDATE meetup_identity SET photo_id = NULL, photo_thumb = NULL WHERE meetup_member_id = $1',
            [ANA],
          );
          await pool.query(
            'DELETE FROM meetup_event_rsvps WHERE member_id = $1',
            [KAI],
          );
          // Off the list as well, until an undo, a match or a lifted ban.
          await save([LEE], { by: LEADER_2 });
          await hostMark(NOEL, 'not-sure');
          await ban(ZOE);
          await open();
          expect(await kept()).toEqual([LEE, NOEL, ZOE]);
        });

        it('is kept through a no-show at their only event, and stands when a host corrects it', async () => {
          await noShowsCount();
          await regular(...EVERYONE);
          await save([ANA], { leftOut: [KAI, LEE] });
          await hostMark(KAI, 'no-show', { eventId: '100' });
          expect(await onList()).toEqual([LEE]);
          await open();
          expect(await kept()).toEqual([KAI, LEE]);
          // Corrected while the list is being made.
          await open([], () => hostMark(KAI, 'here', { eventId: '100' }));
          expect(await onList()).toEqual([KAI, LEE]);
          expect(await leftOut()).toEqual([KAI, LEE]);
        });

        it('a no-show 12 months ago keeps it no longer', async () => {
          await regular(...EVERYONE);
          await save([ANA], { leftOut: [KAI, LEE] });
          await pool.query(
            'DELETE FROM meetup_event_rsvps WHERE member_id = $1',
            [KAI],
          );
          await hostMark(KAI, 'no-show', { at: daysAgo(370) });
          await open();
          expect(await kept()).toEqual([LEE]);
        });

        it('is kept while only our copy of the photo is missing, and stands when it is back', async () => {
          await regular(...EVERYONE);
          await save([ANA], { leftOut: [KAI, LEE] });
          const stored = (photo: Buffer | null) =>
            pool.query(
              'UPDATE meetup_identity SET photo_thumb = $2 WHERE meetup_member_id = $1',
              [KAI, photo],
            );
          await stored(null);
          expect(await onList()).toEqual([LEE]);
          await open();
          await stored(picture('back'));
          await open();
          expect(await onList()).toEqual([KAI, LEE]);
          expect(await leftOut()).toEqual([KAI, LEE]);
        });

        it('is kept for someone our records of the group do not hold', async () => {
          await regular(...EVERYONE);
          await save([ANA], { leftOut: [KAI] });
          await pool.query(
            'DELETE FROM meetup_identity WHERE meetup_member_id = $1',
            [KAI],
          );
          await open();
          expect(await kept()).toEqual([KAI]);
        });

        it('"no recent event" deletes nothing while the events are still being read', async () => {
          await regular(...EVERYONE);
          await save([ANA], { leftOut: [KAI, LEE] });
          await pool.query(
            'DELETE FROM meetup_event_rsvps WHERE member_id = $1',
            [KAI],
          );
          // A later run is under way.
          await snapshotRun('incremental', false);
          await open([LEE]);
          // Who left is another matter: Meetup itself said so.
          expect(await kept()).toEqual([KAI]);
          // The first full reading has not ended.
          await pool.query('TRUNCATE meetup_snapshot_runs');
          await snapshotRun('full', false);
          await open();
          expect(await kept()).toEqual([KAI]);
          await pool.query(
            'UPDATE meetup_snapshot_runs SET finished_at = now()',
          );
          await open();
          expect(await kept()).toEqual([]);
        });

        it.each([
          ['the first full reading', 'full', false],
          ['a daily reading', 'incremental', true],
        ] as const)(
          'is kept when %s ends while Meetup is being asked, for it may have found them',
          async (_which, kind, earlier) => {
            await regular(...EVERYONE);
            await save([ANA], { leftOut: [KAI, LEE] });
            await pool.query(
              'DELETE FROM meetup_event_rsvps WHERE member_id = $1',
              [KAI],
            );
            await pool.query('TRUNCATE meetup_snapshot_runs');
            if (earlier) {
              await snapshotRun('full', true);
            }
            await snapshotRun(kind, false);
            await open([], async () => {
              await rsvp('100', KAI);
              await pool.query(
                'UPDATE meetup_snapshot_runs SET finished_at = now() WHERE finished_at IS NULL',
              );
            });
            expect(await kept()).toEqual([KAI, LEE]);
            expect(await leftOut()).toEqual([KAI, LEE]);
          },
        );

        it('is kept when a whole reading starts and ends while Meetup is being asked', async () => {
          await regular(...EVERYONE);
          await save([ANA], { leftOut: [KAI, LEE] });
          await pool.query(
            'DELETE FROM meetup_event_rsvps WHERE member_id = $1',
            [KAI],
          );
          await open([], async () => {
            await rsvp('100', KAI);
            await snapshotRun('incremental', true);
          });
          expect(await kept()).toEqual([KAI, LEE]);
        });

        it('does not wait for a save that is writing one of the rows', async () => {
          await regular(...EVERYONE, NOEL);
          await save([ANA], { leftOut: [KAI, LEE] });
          const writing = await pool.connect();
          try {
            await writing.query('BEGIN');
            await writing.query(
              'UPDATE photo_check_left_out SET left_out_at = left_out_at WHERE member_id = $1',
              [KAI],
            );
            const opened = open([KAI, LEE]).then(() => 'opened');
            opened.catch(() => undefined);
            const late = new Promise((resolve) => {
              setTimeout(resolve, 5000, 'waited').unref();
            });
            expect(await Promise.race([opened, late])).toBe('opened');
            // The row being written is passed over, the other one is gone.
            expect(await kept()).toEqual([KAI]);
          } finally {
            await writing.query('ROLLBACK');
            writing.release();
          }
          await open([KAI, LEE]);
          expect(await kept()).toEqual([]);
        }, 15_000);

        it('nothing is deleted while our records name nobody, or for a save made since', async () => {
          await regular(...EVERYONE);
          await save([ANA], { leftOut: [KAI] });
          await pool.query('UPDATE meetup_events SET deleted_at = now()');
          await open();
          expect(await kept()).toEqual([KAI]);
          await repo.forgetLeftOut({
            goneIds: [],
            cameWithPhoto: [LEE],
            eventsRead: await repo.eventsRead(),
            now: new Date(NOW.getTime() - 1),
          });
          expect(await kept()).toEqual([KAI]);
        });
      });
    });

    describe('what the leader was shown', () => {
      const photo = (memberId: string, bytes: Buffer) =>
        pool.query(
          'UPDATE meetup_identity SET photo_thumb = $2 WHERE meetup_member_id = $1',
          [memberId, bytes],
        );

      it('the print is the one of the bytes that are served', async () => {
        await regular(ANA);
        expect(await repo.photoPrints([ANA, KAI])).toEqual(
          new Map([[ANA, photoPrint(picture(`drawn ${ANA}`))]]),
        );
      });

      it('bytes that are no picture, or too many, have no print', async () => {
        await regular(ANA, KAI);
        await photo(ANA, Buffer.from('<svg>'));
        await photo(
          KAI,
          Buffer.concat([picture(''), Buffer.alloc(MAX_THUMB_BYTES)]),
        );
        expect(await repo.photoPrints([ANA, KAI])).toEqual(new Map());
      });

      it('nobody is marked whose photo was not shown', async () => {
        await regular(ANA, KAI);
        const seen = await repo.photoPrints([KAI]);
        expect(await save([ANA, KAI], { seen })).toEqual({
          kind: 'dropped-off',
          people: [
            { memberId: ANA, reasons: ['photo-not-seen'], notSureAt: null },
          ],
        });
        expect(await checks()).toEqual([]);
      });

      it('nobody is marked whose photo changed after it was shown', async () => {
        await regular(ANA, KAI);
        const seen = await repo.photoPrints([ANA, KAI]);
        await photo(ANA, picture('someone else'));
        expect(await save([ANA, KAI], { seen })).toEqual({
          kind: 'dropped-off',
          people: [
            { memberId: ANA, reasons: ['photo-changed'], notSureAt: null },
          ],
        });
        expect(await checks()).toEqual([]);
        // Shown again, they can be saved.
        expect(await save([ANA, KAI])).toMatchObject({ kind: 'saved' });
      });

      it('at most one page of people in a save', async () => {
        const ids = Array.from({ length: 51 }, (_, i) => String(3000 + i));
        await expect(save(ids)).rejects.toThrow(RangeError);
        expect(await countOf('photo_check_batches')).toBe(0);
      });
    });

    describe('the saves, read back', () => {
      it('newest first, with how many each still marks and who undid it', async () => {
        await regular(ANA, KAI, LEE);
        const first = await saved(ANA, KAI);
        const second = await saved(LEE);
        await undoOne(first, KAI);
        await undo(second);
        const row = {
          savedByDiscord: LEADER,
          savedAt: NOW,
          undone: null,
        };
        expect(await repo.savedBatches({ offset: 0, limit: 10 })).toEqual([
          {
            ...row,
            id: second,
            people: 1,
            stillMarked: 0,
            undone: { at: NOW, byDiscord: LEADER_2 },
          },
          { ...row, id: first, people: 2, stillMarked: 1 },
        ]);
        expect(
          (await repo.savedBatches({ offset: 1, limit: 1 })).map((b) => b.id),
        ).toEqual([first]);
      });

      it('says what became of each person', async () => {
        const [marked, undone, matched, doubted, again] = [
          ANA,
          KAI,
          LEE,
          '1004',
          '1005',
        ];
        await regular(marked, undone, matched, doubted, again);
        const batch = await saved(marked, undone, matched, doubted, again);
        await undoOne(batch, undone);
        await hostMark(matched, 'matched');
        await undoOne(batch, matched);
        await hostMark(doubted, 'not-sure');
        await undoOne(batch, again);
        await saved(again);
        const took = { at: NOW, byDiscord: LEADER_2 };
        const found = await repo.savedBatch(batch);
        expect(found?.batch).toMatchObject({ id: batch, stillMarked: 1 });
        expect(
          found?.people.map((p) => [p.memberId, p.state, p.undone]),
        ).toEqual([
          [marked, 'marked', null],
          [undone, 'undone', took],
          [matched, 'host-check', took],
          [doubted, 'not-sure', null],
          [again, 'other-save', took],
        ]);
        expect(found?.people[0].name).toBe(`Sample ${ANA}`);
      });

      it('holds back the name of someone banned since', async () => {
        await regular(ANA, KAI);
        const batch = await saved(ANA, KAI);
        await ban(ANA);
        const people = (await repo.savedBatch(batch))?.people;
        expect(people?.map((p) => [p.name, p.nameHidden])).toEqual([
          [null, true],
          [`Sample ${KAI}`, false],
        ]);
      });

      it('there is no save 7, and no save that is not a number', async () => {
        expect(await repo.savedBatch(7)).toBeUndefined();
        expect(await repo.savedBatch(NaN)).toBeUndefined();
        expect(await repo.savedBatch(2 ** 31)).toBeUndefined();
      });
    });

    it('gives the facts about exactly the people asked for', async () => {
      await regular(ANA, KAI);
      await hostMark(KAI, 'matched');
      expect(
        (await repo.peopleById([KAI, ANA], NOW)).map((p) => [
          p.memberId,
          p.photoChecked,
        ]),
      ).toEqual([
        [ANA, false],
        [KAI, true],
      ]);
    });

    describe("a host's own check", () => {
      it('is never removed by an undo', async () => {
        await regular(ANA, KAI);
        await hostMark(ANA, 'matched');
        const outcome = await save([ANA, KAI]);
        expect(outcome).toMatchObject({ marked: [KAI], alreadyChecked: [ANA] });
        await undo(1);
        expect(await checks()).toEqual([byHost(ANA)]);
      });

      it('made while the person was already marked from the list stands after the undo', async () => {
        await regular(ANA, KAI);
        const batch = await saved(ANA, KAI);
        await hostMark(ANA, 'matched', { eventId: '901', at: daysAgo(1) });
        await hostMark(ANA, 'matched', { eventId: '902' });
        await hostMark(KAI, 'here', { eventId: '901' });
        expect(await undo(batch)).toEqual({
          kind: 'undone',
          removed: [KAI],
          keptAsHostCheck: [ANA],
        });
        // The first host who compared the photo.
        expect(await checks()).toEqual([byHost(ANA, '901')]);
        // It is the host's again: their own undo takes it away.
        await hostMark(ANA, null, { eventId: '901' });
        expect(await checks()).toEqual([]);
      });
    });

    describe('a host who is not sure after the save', () => {
      it('wins: the person is not photo-checked any more, and is off the list', async () => {
        await regular(ANA, KAI);
        await saved(ANA, KAI);
        await hostMark(ANA, 'not-sure');
        expect(await checkin.photoChecked([ANA, KAI])).toEqual(new Set([KAI]));
        expect(await reasons()).toMatchObject({ [ANA]: ['not-sure'] });
        expect(await save([ANA])).toMatchObject({ kind: 'dropped-off' });
      });

      it('wins when it repeats the answer stored before the save: not sure, save, not sure again', async () => {
        await regular(ANA, KAI);
        await hostMark(ANA, 'not-sure');
        // The list leaves out someone a host was not sure about, so the row
        // is put there by hand: whatever let it in, the doubt must win.
        const batch = await saved(KAI);
        await pool.query(
          `INSERT INTO member_photo_checks
             (meetup_member_id, checked_at, source, checked_by, batch_id)
           VALUES ($1, $2, 'backfill', $3, $4)`,
          [ANA, NOW, LEADER_MEETUP, batch],
        );
        expect(await checkin.photoChecked([ANA])).toEqual(new Set([ANA]));
        const again = await hostMark(ANA, 'not-sure');
        expect(again?.answer).toBe('not-sure');
        expect(await checkin.photoChecked([ANA, KAI])).toEqual(new Set([KAI]));
      });

      it('wins though the answer was made before the save and only arrived after it', async () => {
        await regular(ANA);
        await saved(ANA);
        await checkin.mark({
          eventId: DOOR,
          memberId: ANA,
          answer: 'not-sure',
          markedBy: HOST,
          at: daysAgo(1),
          queued: true,
          sent: { client: 'phone', seq: 1 },
        });
        expect(await checks()).toEqual([]);
      });

      // At the door: a leader saves, a co-host taps Here, and the first
      // host's page still asks about the photo.
      it.each([
        [
          'the page showed another answer',
          { seen: null },
          'CheckinUnseenError',
        ],
        [
          'it waited on a phone and a newer mark is stored',
          { at: daysAgo(1), queued: true, sent: { client: 'phone', seq: 1 } },
          'CheckinStaleError',
        ],
      ] as const)(
        'wins though the mark is refused because %s',
        async (_why, over, name) => {
          await regular(ANA, KAI);
          await saved(ANA, KAI);
          await hostMark(ANA, 'here', { by: COHOST });
          await expect(hostMark(ANA, 'not-sure', over)).rejects.toMatchObject({
            name,
          });
          // The co-host's Here stands; leadership's mark does not.
          expect(await checkin.marksOf(DOOR)).toMatchObject([
            { memberId: ANA, answer: 'here', markedBy: COHOST },
          ]);
          expect(await checkin.photoChecked([ANA, KAI])).toEqual(
            new Set([KAI]),
          );
          expect(await reasons()).toMatchObject({ [ANA]: ['not-sure'] });
          expect(await save([ANA])).toMatchObject({ kind: 'dropped-off' });
        },
      );

      it('wins though the mark is refused or a repeat, and the check-in log tells the two apart', async () => {
        await regular(ANA, KAI);
        await saved(ANA, KAI);
        const phone = (seq: number) => ({
          at: daysAgo(1),
          queued: true,
          sent: { client: 'phone', seq },
        });
        await hostMark(ANA, 'here', { by: COHOST });
        for (let copy = 0; copy < 2; copy += 1) {
          // The second one is the same mark, sent again.
          // eslint-disable-next-line no-await-in-loop
          await expect(
            hostMark(ANA, 'not-sure', phone(1)),
          ).rejects.toMatchObject({
            name: copy === 0 ? 'CheckinStaleError' : 'CheckinUnseenError',
          });
        }
        await hostMark(KAI, 'not-sure', { by: COHOST });
        await hostMark(KAI, 'not-sure', phone(2));
        const logged = await pool.query(
          `SELECT member_id, old_answer AS old, new_answer AS new, actor, refused
             FROM event_checkin_log ORDER BY id`,
        );
        expect(
          logged.rows.map((row: Record<string, unknown>) =>
            Object.values(row).join(' '),
          ),
        ).toEqual([
          `${ANA}  here ${COHOST} false`,
          `${ANA} here here ${HOST} true`,
          `${KAI}  not-sure ${COHOST} false`,
          `${KAI} not-sure not-sure ${HOST} false`,
        ]);
        expect(await checks()).toEqual([]);
        const doubts = await pool.query(
          'SELECT member_id, host_id FROM event_checkin_doubts ORDER BY member_id, host_id',
        );
        expect(doubts.rows).toEqual([
          { member_id: ANA, host_id: HOST },
          { member_id: KAI, host_id: HOST },
          { member_id: KAI, host_id: COHOST },
        ]);
      });

      it('wins though nobody can tell when it was made', async () => {
        await regular(ANA);
        await saved(ANA);
        const doubt = { eventId: DOOR, memberId: ANA, host: HOST, at: NOW };
        await checkin.doubt(doubt);
        expect(await checks()).toEqual([]);
        expect(await reasons()).toEqual({ [ANA]: ['not-sure'] });
        expect(await checkin.marksOf(DOOR)).toEqual([]);
        await expect(
          checkin.doubt({ ...doubt, memberId: 'x' }),
        ).rejects.toThrow('not a check-in doubt');
      });

      it('wins when it arrives after a later Here of the same phone', async () => {
        await regular(ANA);
        await saved(ANA);
        const phone = (seq: number) => ({
          queued: true,
          sent: { client: 'phone', seq },
        });
        await hostMark(ANA, 'here', phone(2));
        expect(await hostMark(ANA, 'not-sure', phone(1))).toMatchObject({
          answer: 'here',
        });
        expect(await checks()).toEqual([]);
        expect(await reasons()).toEqual({ [ANA]: ['not-sure'] });
      });

      it('does not come back when it arrives after the same phone took it back, or matched them', async () => {
        await regular(ANA, KAI);
        const phone = (seq: number) => ({
          queued: true,
          sent: { client: 'phone', seq },
        });
        await hostMark(ANA, null, phone(2));
        await hostMark(ANA, 'not-sure', phone(1));
        await hostMark(KAI, 'matched', phone(2));
        await hostMark(KAI, 'not-sure', phone(1));
        expect(await onList()).toEqual([ANA]);
        expect(await checks()).toEqual([byHost(KAI)]);
      });

      it('nor does it touch an earlier save, or store a doubt, once the same phone matched them', async () => {
        await regular(ANA);
        const batch = await saved(ANA);
        const phone = (seq: number) => ({
          queued: true,
          sent: { client: 'phone', seq },
        });
        await hostMark(ANA, 'matched', phone(2));
        await hostMark(ANA, 'not-sure', phone(1));
        expect(await checks()).toMatchObject([
          { member: ANA, source: 'backfill', batch_id: batch },
        ]);
        expect(await countOf('event_checkin_doubts')).toBe(0);
      });

      it('leaves nothing for an undo of that save to give back', async () => {
        await regular(ANA, KAI);
        const batch = await saved(ANA, KAI);
        await hostMark(ANA, 'matched', { eventId: '901', at: daysAgo(3) });
        await hostMark(ANA, 'not-sure', { eventId: '902', at: daysAgo(1) });
        expect(await undoOne(batch, ANA)).toEqual({ kind: 'already-undone' });
        expect(await undo(batch)).toEqual({
          kind: 'undone',
          removed: [KAI],
          keptAsHostCheck: [],
        });
        expect(await checks()).toEqual([]);
      });

      it("no other answer touches the save, and another host's own check stays as it was", async () => {
        await regular(ANA, KAI);
        const batch = await saved(ANA);
        await hostMark(KAI, 'matched', { eventId: '901' });
        for (const answer of ['here', 'no-show', 'matched', null] as const) {
          // eslint-disable-next-line no-await-in-loop
          await hostMark(ANA, answer);
        }
        await hostMark(KAI, 'not-sure', { eventId: '902' });
        expect(await checks()).toEqual([
          {
            member: ANA,
            source: 'backfill',
            checked_by: LEADER_MEETUP,
            event_id: null,
            batch_id: batch,
          },
          byHost(KAI, '901'),
        ]);
      });
    });

    // Leadership changes marks in two ways: late, on the check-in page, and
    // with a decision about a no-show. Neither says anything about a photo.
    describe('a mark that leadership corrects', () => {
      const late = (
        memberId: string,
        answer: 'here' | 'no-show' | null,
        seen: 'here' | 'matched' | 'not-sure' | 'no-show',
        by = LEADER_MEETUP,
      ) =>
        checkin.mark({
          eventId: DOOR,
          memberId,
          answer,
          seen,
          markedBy: by,
          at: NOW,
          late: true,
        });
      /** As a decision about a no-show does it, and as it is taken back. */
      const decide = async (
        from: 'matched' | 'not-sure' | 'no-show',
        to: 'matched' | 'not-sure' | 'no-show',
      ) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await correctCheckinMark(client, {
            eventId: DOOR,
            memberId: ANA,
            from,
            to,
            by: LEADER,
            at: NOW.toISOString(),
          });
          await client.query('COMMIT');
        } finally {
          client.release();
        }
      };
      const doubtOf = (at: Date) => [
        { memberId: ANA, reasons: ['not-sure'], notSureAt: at },
      ];

      it.each(['here', 'no-show', null] as const)(
        'late, from "not sure" to %s: the doubt stays, with its own date',
        async (answer) => {
          await regular(ANA);
          await hostMark(ANA, 'not-sure', { at: daysAgo(9) });
          await late(ANA, answer, 'not-sure');
          expect((await list()).leftOut).toEqual(doubtOf(daysAgo(9)));
          expect(await save([ANA])).toMatchObject({ kind: 'dropped-off' });
        },
      );

      it('late: a leader who was the host with the doubt does not take it back by removing the mark', async () => {
        await regular(ANA);
        await hostMark(ANA, 'not-sure', { at: daysAgo(9) });
        await late(ANA, null, 'not-sure', HOST);
        expect((await list()).leftOut).toEqual(doubtOf(daysAgo(9)));
      });

      it('late, from a match: the check goes, and an earlier doubt counts again', async () => {
        await regular(ANA, KAI);
        await hostMark(ANA, 'not-sure', { eventId: '901', at: daysAgo(9) });
        await hostMark(ANA, 'matched', { at: daysAgo(8) });
        await hostMark(KAI, 'matched', { at: daysAgo(8) });
        await late(ANA, 'here', 'matched');
        await late(KAI, 'here', 'matched');
        expect(await checks()).toEqual([]);
        expect((await list()).leftOut).toEqual(doubtOf(daysAgo(9)));
        expect(await onList()).toEqual([KAI]);
      });

      it("late: leadership's own photo mark of the person stays, whatever the mark was", async () => {
        await regular(ANA, KAI, LEE);
        const batch = await saved(ANA, KAI, LEE);
        await hostMark(ANA, 'matched', { at: daysAgo(1) });
        await hostMark(KAI, 'here', { at: daysAgo(1) });
        await hostMark(LEE, 'no-show', { at: daysAgo(1) });
        await late(ANA, 'no-show', 'matched');
        await late(KAI, 'no-show', 'here');
        await late(LEE, null, 'no-show');
        expect(await checks()).toMatchObject(
          [ANA, KAI, LEE].map((member) => ({
            member,
            source: 'backfill',
            batch_id: batch,
          })),
        );
        // The match was taken back, so an undo gives no host's check.
        expect(await undo(batch)).toMatchObject({
          removed: [ANA, KAI, LEE],
          keptAsHostCheck: [],
        });
      });

      it('a decision keeps a doubt that an earlier version stored as a mark only', async () => {
        await regular(ANA);
        await pool.query(
          `INSERT INTO event_checkin_marks (event_id, member_id, answer, marked_by, marked_at)
           VALUES ($1, $2, 'not-sure', $3, $4)`,
          [DOOR, ANA, HOST, daysAgo(9)],
        );
        await decide('not-sure', 'no-show');
        expect((await list()).leftOut).toEqual(doubtOf(daysAgo(9)));
      });

      it('a decision taken back makes a doubt no newer: a later match still settles it', async () => {
        await regular(ANA);
        await hostMark(ANA, 'not-sure', { at: daysAgo(9) });
        await hostMark(ANA, 'matched', { eventId: '901', at: daysAgo(8) });
        const settled = { [ANA]: ['already-checked'] };
        await decide('not-sure', 'no-show');
        expect(await reasons()).toEqual(settled);
        await decide('no-show', 'not-sure');
        expect(await reasons()).toEqual(settled);
        // Nor when the mark that came back is changed again.
        await hostMark(ANA, 'here', { by: COHOST });
        expect(await reasons()).toEqual(settled);
      });

      it('a decision taken back makes a match no newer: a later doubt still counts', async () => {
        await regular(ANA);
        await saved(ANA);
        await hostMark(ANA, 'matched', { at: daysAgo(9) });
        await hostMark(ANA, 'not-sure', { eventId: '901', at: daysAgo(8) });
        expect(await checks()).toEqual([]);
        await decide('matched', 'no-show');
        await decide('no-show', 'matched');
        expect(await checks()).toEqual([]);
        expect((await list()).leftOut).toEqual(doubtOf(daysAgo(8)));
      });

      it('a match that came back is given to its host by an undo with the date it was made', async () => {
        await regular(ANA);
        const batch = await saved(ANA);
        await hostMark(ANA, 'matched', { at: daysAgo(9) });
        await decide('matched', 'no-show');
        await decide('no-show', 'matched');
        expect(await undo(batch)).toMatchObject({ keptAsHostCheck: [ANA] });
        const { rows } = await pool.query(
          'SELECT checked_at, checked_by FROM member_photo_checks',
        );
        expect(rows).toEqual([{ checked_at: daysAgo(9), checked_by: HOST }]);
      });
    });

    it('a storage error says its code and nothing about who', async () => {
      await regular(ANA);
      await undo(await saved(ANA));
      // Any refusal by Postgres whose detail names the row.
      await pool.query(
        'CREATE UNIQUE INDEX once_only ON photo_check_log (member_id) WHERE id > 2',
      );
      try {
        const failed = async (run: Promise<unknown>) => {
          const error: unknown = await run.catch((e: unknown) => e);
          expect(error).toBeInstanceOf(PhotoBackfillStorageError);
          expect(error).toMatchObject({ code: '23505' });
          expect(inspect(error, { depth: 9, showHidden: true })).not.toContain(
            ANA,
          );
        };
        const batch = await saved(ANA);
        await failed(undo(batch));
        await failed(undoOne(batch, ANA));
        await pool.query('DELETE FROM member_photo_checks');
        await failed(save([ANA]));
      } finally {
        await pool.query('DROP INDEX once_only');
      }
    });

    it.each([
      ['activePeople', 'meetup_events', () => repo.activePeople(NOW)],
      ['peopleById', 'meetup_events', () => repo.peopleById([ANA], NOW)],
      ['photoPrints', 'meetup_identity', () => repo.photoPrints([ANA])],
      [
        'savedBatches',
        'photo_check_batches',
        () => repo.savedBatches({ offset: 0, limit: 1 }),
      ],
      ['savedBatch', 'photo_check_batches', () => repo.savedBatch(1)],
    ] as [string, string, () => Promise<unknown>][])(
      'when %s cannot read, the error is its code and nothing else',
      async (_what, table, read) => {
        await pool.query(`ALTER TABLE ${table} RENAME TO moved_away`);
        try {
          const error: unknown = await read().catch((e: unknown) => e);
          expect(error).toBeInstanceOf(PhotoBackfillStorageError);
          expect(error).toMatchObject({
            code: '42P01',
            message: 'photo check storage failed (42P01)',
          });
          expect(inspect(error, { depth: 9, showHidden: true })).not.toContain(
            table,
          );
        } finally {
          await pool.query(`ALTER TABLE moved_away RENAME TO ${table}`);
        }
      },
    );

    describe('at the same moment', () => {
      /** Runs `during` while every write to `table` waits at its commit. */
      const heldAtCommit = async <T>(
        table: string,
        held: () => Promise<T>,
        during: () => Promise<void>,
      ): Promise<T> => {
        const gate = await pool.connect();
        try {
          await gate.query(
            `CREATE OR REPLACE FUNCTION wait_at_gate() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${GATE}); RETURN NULL; END $$`,
          );
          await gate.query(
            `CREATE CONSTRAINT TRIGGER gate AFTER INSERT ON ${table}
               DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wait_at_gate()`,
          );
          await gate.query('SELECT pg_advisory_lock($1)', [GATE]);
          const first = held();
          first.catch(() => undefined);
          try {
            await waiting(1);
            await during();
          } finally {
            await gate.query('SELECT pg_advisory_unlock($1)', [GATE]);
          }
          return await first;
        } finally {
          await gate.query(`DROP TRIGGER IF EXISTS gate ON ${table}`);
          gate.release();
        }
      };
      /** Until `n` of this file's connections wait on a lock. */
      const waiting = async (n: number) => {
        await expect
          .poll(
            async () =>
              (
                await pool.query(
                  `SELECT 1 FROM pg_stat_activity
                    WHERE application_name = $1 AND wait_event_type = 'Lock'`,
                  [APP],
                )
              ).rowCount,
            { timeout: 8000, interval: 25 },
          )
          .toBe(n);
      };

      it("an undo waits for a host's match and leaves it standing", async () => {
        await regular(ANA);
        const batch = await saved(ANA);
        let undone: ReturnType<typeof undo> | undefined;
        await heldAtCommit(
          'event_checkin_marks',
          () => hostMark(ANA, 'matched'),
          async () => {
            undone = undo(batch);
            undone.catch(() => undefined);
            await waiting(2);
          },
        );
        expect(await undone).toMatchObject({ keptAsHostCheck: [ANA] });
        expect(await checks()).toEqual([byHost(ANA)]);
      });

      it("a save waits for a host's match and leaves it alone", async () => {
        await regular(ANA, KAI);
        let outcome: ReturnType<typeof save> | undefined;
        await heldAtCommit(
          'event_checkin_marks',
          () => hostMark(ANA, 'matched'),
          async () => {
            outcome = save([ANA, KAI]);
            outcome.catch(() => undefined);
            await waiting(2);
          },
        );
        expect(await outcome).toMatchObject({
          marked: [KAI],
          alreadyChecked: [ANA],
        });
        expect((await checks())[0]).toEqual(byHost(ANA));
      });

      it('a save waits for a "not sure" and is refused by it', async () => {
        await regular(ANA);
        let outcome: ReturnType<typeof save> | undefined;
        await heldAtCommit(
          'event_checkin_marks',
          () => hostMark(ANA, 'not-sure'),
          async () => {
            outcome = save([ANA]);
            outcome.catch(() => undefined);
            await waiting(2);
          },
        );
        expect(await outcome).toMatchObject({
          kind: 'dropped-off',
          people: [{ memberId: ANA, reasons: ['not-sure'] }],
        });
        expect(await checks()).toEqual([]);
      });

      it.each([
        ['a ban', 'member_bans', () => recordBan(ANA)],
        [
          'another account added to a ban',
          'member_ban_identities',
          async () =>
            bans.addIdentity(
              (await bans.listPage({ state: 'active', offset: 0, limit: 1 }))[0]
                .id,
              'meetup',
              ANA,
              LEADER,
            ),
        ],
      ] as [string, string, () => Promise<unknown>][])(
        'a save waits for %s and is refused by it',
        async (_what, table, write) => {
          await regular(ANA);
          await ban('9999');
          let outcome: ReturnType<typeof save> | undefined;
          await heldAtCommit(table, write, async () => {
            outcome = save([ANA]);
            outcome.catch(() => undefined);
            await waiting(2);
          });
          expect(await outcome).toMatchObject({
            kind: 'dropped-off',
            people: [{ memberId: ANA, reasons: ['banned'] }],
          });
          expect(await checks()).toEqual([]);
        },
      );

      it('a ban sent while a save is finishing waits for it and is recorded', async () => {
        await regular(ANA);
        // Room for a slow machine: the save's own limits run meanwhile.
        repo = new PostgresPhotoBackfillRepository(pool, KNOWN_PEOPLE_RULES, {
          ...LIMITS,
          waitMs: 20_000,
          holdMs: 20_000,
          workMs: 25_000,
        });
        let banned: ReturnType<typeof recordBan> | undefined;
        const outcome = await heldAtCommit(
          'photo_check_log',
          () => save([ANA]),
          async () => {
            banned = recordBan(ANA);
            banned.catch(() => undefined);
            await waiting(2);
          },
        );
        expect(outcome).toMatchObject({ kind: 'saved' });
        expect(await banned).toMatchObject({ ok: true });
      }, 30_000);

      it('six saves at once behind a stuck ban write take one connection, and marks go through', async () => {
        await regular(ANA);
        const small = new pg.Pool({
          connectionString: process.env.DATABASE_URL,
          max: 3,
          application_name: APP,
        });
        const stuck = await pool.connect();
        const seen = await repo.photoPrints([ANA]);
        repo = new PostgresPhotoBackfillRepository(small);
        checkin = new PostgresCheckinRepository(small);
        try {
          await stuck.query('BEGIN');
          await stuck.query('LOCK TABLE member_bans IN ROW EXCLUSIVE MODE');
          const saves = Array.from({ length: 6 }, () => save([ANA], { seen }));
          const ended = Promise.allSettled(saves);
          await waiting(1);
          expect(small.waitingCount).toBe(0);
          expect(small.totalCount - small.idleCount).toBe(1);
          const started = Date.now();
          await Promise.all([
            hostMark(KAI, 'here'),
            hostMark(LEE, 'here', { by: COHOST }),
          ]);
          expect(Date.now() - started).toBeLessThan(5000);
          await stuck.query('ROLLBACK');
          await ended;
          // The way is free again.
          expect((await save([ANA], { seen })).kind).toMatch(
            /^(saved|nothing-new)$/,
          );
          expect(await checks()).toHaveLength(1);
        } finally {
          await stuck.query('ROLLBACK');
          stuck.release();
          await small.end();
        }
      }, 30_000);

      it('a save gives up soon behind a stuck ban write, so later bans get through', async () => {
        await regular(ANA);
        const stuck = await pool.connect();
        try {
          await stuck.query('BEGIN');
          await stuck.query('LOCK TABLE member_bans IN ROW EXCLUSIVE MODE');
          const outcome = save([ANA]);
          outcome.catch(() => undefined);
          await waiting(1);
          // Behind the waiting save, not behind the stuck write.
          const started = Date.now();
          expect(await recordBan(KAI)).toMatchObject({ ok: true });
          expect(Date.now() - started).toBeLessThan(5000);
          await expect(outcome).rejects.toMatchObject({ code: '55P03' });
          expect(await checks()).toEqual([]);
        } finally {
          await stuck.query('ROLLBACK');
          stuck.release();
        }
      });

      it('a slow save gives up after 5 seconds in all, so a ban is not held up longer', async () => {
        await regular(ANA);
        await pool.query(
          `CREATE OR REPLACE FUNCTION wait_a_while() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN PERFORM pg_sleep(4); RETURN NULL; END $$`,
        );
        // Each step alone is under the limit.
        await pool.query(
          `CREATE TRIGGER slow AFTER INSERT ON photo_check_batches
             FOR EACH ROW EXECUTE FUNCTION wait_a_while();
           CREATE TRIGGER slow AFTER INSERT ON photo_check_log
             FOR EACH ROW EXECUTE FUNCTION wait_a_while()`,
        );
        try {
          const outcome = save([ANA]);
          outcome.catch(() => undefined);
          await expect
            .poll(
              async () =>
                (
                  await pool.query(
                    `SELECT 1 FROM pg_stat_activity
                      WHERE application_name = $1 AND wait_event = 'PgSleep'`,
                    [APP],
                  )
                ).rowCount,
              { timeout: 4000, interval: 25 },
            )
            .toBe(1);
          const started = Date.now();
          expect(await recordBan(ANA)).toMatchObject({ ok: true });
          expect(Date.now() - started).toBeLessThan(6000);
          await expect(outcome).rejects.toMatchObject({ code: '57014' });
          expect(await checks()).toEqual([]);
          expect(await log()).toEqual([]);
        } finally {
          await pool.query(
            `DROP TRIGGER IF EXISTS slow ON photo_check_batches;
             DROP TRIGGER IF EXISTS slow ON photo_check_log`,
          );
        }
      }, 20_000);

      it("a save that finds the database slow gives up soon, so a host's mark is not held up", async () => {
        await regular(ANA);
        const slow = await pool.connect();
        try {
          await slow.query('BEGIN');
          await slow.query('LOCK TABLE meetup_events IN ACCESS EXCLUSIVE MODE');
          const outcome = save([ANA], { seen: new Map([[ANA, 'x']]) });
          outcome.catch(() => undefined);
          await waiting(1);
          const started = Date.now();
          expect(await hostMark(KAI, 'here')).toMatchObject({ answer: 'here' });
          expect(Date.now() - started).toBeLessThan(5000);
          await expect(outcome).rejects.toMatchObject({ code: '55P03' });
          expect(await checks()).toEqual([]);
        } finally {
          await slow.query('ROLLBACK');
          slow.release();
        }
      }, 20_000);

      it('a save or undo gives up soon behind a stuck mark, so other marks get through', async () => {
        await regular(ANA);
        const batch = await saved(ANA);
        const stuck = await pool.connect();
        try {
          await stuck.query('BEGIN');
          await stuck.query(
            'LOCK TABLE event_checkin_marks IN ROW EXCLUSIVE MODE',
          );
          for (const run of [() => save([ANA]), () => undo(batch)]) {
            const outcome = run();
            outcome.catch(() => undefined);
            // eslint-disable-next-line no-await-in-loop
            await waiting(1);
            const started = Date.now();
            // eslint-disable-next-line no-await-in-loop
            await hostMark(KAI, 'here');
            expect(Date.now() - started).toBeLessThan(5000);
            // eslint-disable-next-line no-await-in-loop
            await expect(outcome).rejects.toMatchObject({ code: '55P03' });
          }
          expect(await checks()).toHaveLength(1);
        } finally {
          await stuck.query('ROLLBACK');
          stuck.release();
        }
      }, 20_000);

      it("a host's match sent during a save or an undo is kept", async () => {
        await regular(ANA);
        let match: ReturnType<typeof hostMark> | undefined;
        const during = async () => {
          match = hostMark(ANA, 'matched');
          match.catch(() => undefined);
          await waiting(2);
        };
        const outcome = await heldAtCommit(
          'photo_check_log',
          () => save([ANA]),
          during,
        );
        expect(outcome).toMatchObject({ marked: [ANA] });
        expect((await match)?.answer).toBe('matched');
        expect(await undo(1)).toMatchObject({ keptAsHostCheck: [ANA] });

        // Again, with the undo first and the match behind it.
        await hostMark(ANA, null);
        const batch = await saved(ANA);
        const undone = await heldAtCommit(
          'photo_check_log',
          () => undo(batch),
          during,
        );
        expect(undone).toMatchObject({ removed: [ANA] });
        await match;
        expect(await checks()).toEqual([byHost(ANA)]);
      });

      it('two leaders marking the same people: the first keeps them, nobody is marked twice', async () => {
        await regular(ANA, KAI, LEE);
        const first = save([ANA, KAI]);
        // As from another process, which has its own turn.
        repo = new PostgresPhotoBackfillRepository(pool);
        const outcomes = await Promise.all([
          first,
          save([KAI, ANA, LEE], { by: LEADER_2 }),
        ]);
        const marked = outcomes.flatMap((o) => {
          return o.kind === 'saved' ? o.marked : [];
        });
        expect(marked.sort()).toEqual([ANA, KAI, LEE]);
        expect(await log()).toHaveLength(3);
      });

      it('two undos of one save: one does it, the other finds it done', async () => {
        await regular(ANA);
        const batch = await saved(ANA);
        const first = undo(batch);
        // As from another process, which has its own turn.
        repo = new PostgresPhotoBackfillRepository(pool);
        const outcomes = await Promise.all([first, undo(batch, LEADER)]);
        expect(outcomes.map((o) => o.kind).sort()).toEqual([
          'already-undone',
          'undone',
        ]);
        expect(await log()).toHaveLength(2);
      });
    });

    describe('when the connection of a save goes silent', () => {
      let through: pg.Pool;
      let proxy: net.Server;
      let sockets: net.Socket[];
      /**
       * The connection that sends these words next hears nothing more, and
       * Postgres hears nothing after them; not even them, unless `arrives`.
       */
      let silence: { from: string; arrives: boolean } | undefined;

      beforeEach(async () => {
        silence = { from: 'LOCK TABLE event_checkin_marks', arrives: true };
        sockets = [];
        const target = new URL(process.env.DATABASE_URL ?? '');
        proxy = net.createServer((app) => {
          const db = net.connect(Number(target.port), target.hostname);
          sockets.push(app, db);
          let silent = false;
          app.on('error', () => undefined);
          db.on('error', () => undefined);
          app.on('data', (bytes) => {
            if (silence && bytes.includes(silence.from)) {
              // Postgres does not even learn that the connection is closed.
              silent = true;
              if (silence.arrives) {
                db.write(bytes);
              }
              silence = undefined;
            } else if (!silent) {
              db.write(bytes);
            }
          });
          db.on('data', (bytes) => {
            if (!silent) {
              app.write(bytes);
            }
          });
          app.on('close', () => {
            if (!silent) {
              db.destroy();
            }
          });
        });
        await new Promise<void>((resolve) => {
          proxy.listen(0, '127.0.0.1', resolve);
        });
        const address = new URL(target);
        address.hostname = '127.0.0.1';
        address.port = String((proxy.address() as net.AddressInfo).port);
        through = new pg.Pool({ connectionString: address.href, max: 3 });
        through.on('error', () => undefined);
      });

      afterEach(async () => {
        sockets.forEach((socket) => socket.destroy());
        await through.end();
        await new Promise((resolve) => {
          proxy.close(resolve);
        });
      });

      it('it is given up on, and the save behind it has its turn', async () => {
        await regular(ANA, KAI);
        const seen = await repo.photoPrints([ANA, KAI]);
        repo = new PostgresPhotoBackfillRepository(
          through,
          KNOWN_PEOPLE_RULES,
          { ...LIMITS, holdMs: 2500, workMs: 4000 },
        );
        const [first, second] = await Promise.allSettled([
          save([ANA], { seen }),
          save([KAI], { seen }),
        ]);
        expect(first).toMatchObject({
          status: 'rejected',
          reason: expect.any(WorkspaceDeadlineError) as unknown,
        });
        expect(second).toMatchObject({
          status: 'fulfilled',
          value: { kind: 'saved', marked: [KAI] },
        });
        expect(await checks()).toMatchObject([{ member: KAI }]);
        expect(through.waitingCount).toBe(0);
      }, 20_000);

      describe('at the very end', () => {
        const quick = (over: Partial<typeof LIMITS> = {}) =>
          new PostgresPhotoBackfillRepository(through, KNOWN_PEOPLE_RULES, {
            ...LIMITS,
            holdMs: 1500,
            workMs: 2500,
            ...over,
          });

        it('a save or undo that Postgres did store is answered as stored', async () => {
          await regular(ANA, KAI);
          const seen = await repo.photoPrints([ANA, KAI]);
          repo = quick();
          silence = { from: 'COMMIT', arrives: true };
          const outcome = await save([ANA, KAI], { seen });
          expect(outcome).toMatchObject({ kind: 'saved', marked: [ANA, KAI] });
          expect(silence).toBeUndefined();
          expect(await checks()).toHaveLength(2);
          const batch = outcome.kind === 'saved' ? outcome.batchId : 0;
          silence = { from: 'COMMIT', arrives: true };
          expect(await undoOne(batch, ANA)).toMatchObject({ removed: [ANA] });
          silence = { from: 'COMMIT', arrives: true };
          expect(await undo(batch)).toMatchObject({ removed: [KAI] });
          expect(silence).toBeUndefined();
          expect(await checks()).toEqual([]);
          expect(await log()).toHaveLength(4);
        }, 30_000);

        it('one whose end never arrived fails, and nothing is stored', async () => {
          await regular(ANA);
          const seen = await repo.photoPrints([ANA]);
          repo = quick();
          silence = { from: 'COMMIT', arrives: false };
          await expect(save([ANA], { seen })).rejects.toThrow(
            WorkspaceDeadlineError,
          );
          expect(await checks()).toEqual([]);
          expect(await log()).toEqual([]);
        }, 20_000);

        it('one that Postgres is slow to store is waited for, but not for ever', async () => {
          await regular(ANA, KAI);
          const seen = await repo.photoPrints([ANA, KAI]);
          await pool.query(`
            CREATE FUNCTION slow_end() RETURNS trigger LANGUAGE plpgsql AS
              $$ BEGIN PERFORM pg_sleep(3); RETURN NULL; END $$;
            CREATE CONSTRAINT TRIGGER slow_end AFTER INSERT ON photo_check_batches
              DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_end()`);
          try {
            silence = undefined;
            const limits = { holdMs: 10_000, workMs: 1000 };
            repo = quick(limits);
            expect(await save([ANA], { seen })).toMatchObject({
              kind: 'saved',
              marked: [ANA],
            });
            repo = quick({ ...limits, askMs: 500 });
            await expect(save([KAI], { seen })).rejects.toThrow(
              WorkspaceDeadlineError,
            );
            await expect.poll(checks, { timeout: 8000 }).toHaveLength(2);
          } finally {
            await pool.query('DROP FUNCTION slow_end CASCADE');
          }
        }, 30_000);
      });

      it('the next save still waits in Postgres until that one is over there', async () => {
        await regular(ANA);
        const seen = await repo.photoPrints([ANA]);
        const quick = new PostgresPhotoBackfillRepository(
          through,
          KNOWN_PEOPLE_RULES,
          { ...LIMITS, holdMs: 4000, workMs: 1000 },
        );
        const roomy = repo;
        repo = quick;
        await expect(save([ANA], { seen })).rejects.toThrow(
          WorkspaceDeadlineError,
        );
        repo = roomy;
        const next = save([ANA], { seen });
        next.catch(() => undefined);
        const locks = async () =>
          (
            await pool.query(
              `SELECT l.granted FROM pg_locks l
                WHERE l.locktype = 'advisory' AND l.classid = 52082
                  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
                ORDER BY l.granted`,
            )
          ).rows.map((row: { granted: boolean }) => row.granted);
        await expect
          .poll(locks, { timeout: 2500, interval: 25 })
          .toEqual([false, true]);
        // Postgres ends the silent one by itself, with nothing saved.
        expect(await next).toMatchObject({ kind: 'saved', marked: [ANA] });
        expect(await checks()).toHaveLength(1);
        expect(await log()).toHaveLength(1);
      }, 20_000);
    });

    it('the reader given to a save is asked before any lock is taken', async () => {
      await regular(ANA);
      const outcome = await saveKnownPeople({
        store: repo,
        membersInGroup: async (ids) => {
          // A host can still mark while Meetup is slow.
          await hostMark(KAI, 'here');
          return everyone(ids);
        },
        leaderDiscordId: LEADER,
        memberIds: [ANA],
        leftOut: [],
        seenPhotos: await repo.photoPrints([ANA]),
        now: NOW,
      });
      expect(outcome).toMatchObject({ kind: 'saved' });
    });
  },
);
