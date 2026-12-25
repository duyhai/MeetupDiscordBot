import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { BanHitClaim } from '../../src/lib/bans/types.js';
import { BanWorld, DAY, Person } from './banWatchWorld.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

if (!POSTGRES_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    'Skipping ban watch integration tests: set DATABASE_URL to a reachable Postgres to run them.',
  );
}

const inServer = (p: Person) =>
  `Discord user ${p.discordId} is in the Discord server.`;
const verified = (p: Person) =>
  `Discord user ${p.discordId} tried to verify with a Meetup account`;
const inGroup = (p: Person) =>
  `Meetup member ${p.meetupId} is in the Meetup group.`;
const asked = (p: Person) =>
  `Meetup member ${p.meetupId} has asked to join the Meetup group.`;

/** `23 December 2026 (UTC)`, `days` ago. */
const dayAgo = (days: number): string =>
  `${new Date(Date.now() - days * DAY).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })} (UTC)`;

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'the ban watch over a real database',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let world: BanWorld;

    beforeAll(async () => {
      schema = await useIsolatedSchema('banwatch');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 2,
      });
    });
    beforeEach(async () => {
      world = await BanWorld.create(pool);
      // Never the only one in a list, so an empty read is a failed one.
      world.person(900, { group: true });
      world.person(901, { pending: true });
    });
    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    const failing = async (run: () => Promise<unknown>): Promise<void> => {
      world.posting = () => 'fail';
      await run();
      world.posting = () => 'ok';
      world.news();
    };

    describe('the first run after only members count', () => {
      /** What the runs before stored and never posted, by their looser rules. */
      async function waitingFromBefore() {
        const common = await world.ban('5001', 'Sample');
        const full = await world.ban('5002', 'Sample Apricot');
        const claims: BanHitClaim[] = [];
        let n = 0;
        const waits = async (
          reason: 'meetup-id' | 'name',
          over: Partial<Person>,
          banId?: number,
        ): Promise<Person> => {
          n += 1;
          const p = world.person(n, { name: 'Sample Apricot', ...over });
          claims.push({
            banId: banId ?? (await world.ban(p.meetupId)),
            source: 'roster',
            subjectKey: `m:${p.meetupId}`,
            reason,
          });
          return p;
        };
        const many = async (count: number, one: () => Promise<Person>) => {
          const all: Person[] = [];
          for (let i = 0; i < count; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            all.push(await one());
          }
          return all;
        };
        await many(40, () =>
          waits('name', { group: true, name: 'Sample' }, common),
        );
        const goneNames = await many(6, () =>
          waits('name', { status: 'REMOVED' }, full),
        );
        const goneIds = await many(6, () =>
          waits('meetup-id', { status: 'BLOCKED', name: 'Sample Walnut' }),
        );
        const unsaid = await waits('name', { group: true, status: null }, full);
        const hereName = await waits('name', { group: true }, full);
        const hereIds = await many(4, () =>
          waits('meetup-id', { group: true, name: 'Sample Walnut' }),
        );
        await world.repo.storeHits(claims);
        expect(await world.repo.unpostedHits(1000)).toHaveLength(58);
        return { goneNames, goneIds, unsaid, hereName, hereIds };
      }

      it('posts the members, drops the rest at once, and alerts for who comes back', async () => {
        const { goneNames, goneIds, unsaid, hereName, hereIds } =
          await waitingFromBefore();
        const [day] = await world.days(1);
        expect(day).toMatchObject({ dropped: 52, kept: 1, retried: 0 });
        const landed = world.news();
        expect(landed.slice(0, 4).sort()).toEqual(
          hereIds.map((p) => `URGENT: ${inGroup(p)}`).sort(),
        );
        expect(landed.slice(4)).toEqual([`Check: ${inGroup(hereName)}`]);
        // Only the one whose status Meetup did not say still waits.
        expect(
          (await world.repo.unpostedHits(1000)).map((hit) => hit.subjectKey),
        ).toEqual([`m:${unsaid.meetupId}`]);
        await world.days(3);
        expect(world.news()).toEqual([]);

        unsaid.status = 'ACTIVE';
        for (const p of [goneNames[0], goneIds[0]]) {
          p.status = 'ACTIVE';
          p.group = true;
        }
        await world.days(3);
        expect(world.news().sort()).toEqual(
          [
            `Check: ${inGroup(unsaid)}`,
            `Check: ${inGroup(goneNames[0])}`,
            `URGENT: ${inGroup(goneIds[0])}`,
          ].sort(),
        );
      });

      it.each(['failed', 'empty'] as const)(
        'on a day the group read is %s posts nothing and loses no one',
        async (how) => {
          const { hereName, hereIds } = await waitingFromBefore();
          world.reads.roster = how;
          const [day] = await world.days(1);
          // What the names say does not hang on who is in the group.
          expect(day).toMatchObject({ dropped: 40, kept: 18, retried: 0 });
          expect(world.news()).toEqual([]);
          world.reads.roster = 'ok';
          await world.days(2);
          expect(world.news().sort()).toEqual(
            [
              `Check: ${inGroup(hereName)}`,
              ...hereIds.map((p) => `URGENT: ${inGroup(p)}`),
            ].sort(),
          );
        },
      );
    });

    describe('a join request of a banned id, from day to day', () => {
      /** Someone else who is in the group, and one whom Meetup lists as asking. */
      async function asks(over: Partial<Person>) {
        world.person(8, { group: true });
        const p = world.person(1, over);
        await world.ban(p.meetupId);
        return p;
      }

      it.each(['ok', 'failed'] as const)(
        'is alerted once while the status is missing for a day (other read %s)',
        async (how) => {
          const p = await asks({ status: 'PENDING', pending: true });
          world.reads.pending = how;
          await world.daily();
          p.status = null;
          p.group = true; // still on the roster
          await world.days(1);
          p.status = 'PENDING';
          await world.days(2);
          expect(world.news()).toEqual([`URGENT: ${asked(p)}`]);
        },
      );

      it('that could not be posted goes out as one, also with the status missing', async () => {
        const p = await asks({ status: 'PENDING' });
        await failing(() => world.daily());
        p.status = null;
        p.group = true;
        await world.days(1);
        const news = world.news();
        expect(news).toHaveLength(1);
        expect(news[0]).toContain('had asked to join the Meetup group');
        p.status = 'PENDING';
        await world.days(2);
        expect(world.news()).toEqual([]);
      });

      it('goes out also when nobody has a status that day', async () => {
        const p = await asks({ status: 'PENDING' });
        await failing(() => world.daily());
        world.people.forEach((one) => {
          one.status = null;
          one.group = true;
        });
        await world.days(1);
        expect(world.news()).toEqual([
          expect.stringContaining(`${p.meetupId} had asked to join`),
        ]);
      });

      // Only the read of join requests says that they ask. A day without it
      // looks just like a request that is over, and taking it for one that is
      // not could hide the next request for good. So it is alerted once more.
      it.each(['failed', 'whole'] as const)(
        'is alerted once more after a day on which only the roster could be used (%s)',
        async (how) => {
          const p = await asks({ status: 'REMOVED', pending: true });
          await world.daily();
          await world.days(2);
          expect(world.news()).toEqual([`URGENT: ${asked(p)}`]);
          world.reads.pending = how;
          await world.days(3);
          expect(world.news()).toEqual([]);
          world.reads.pending = 'ok';
          await world.days(3);
          expect(world.news()).toEqual([`URGENT: ${asked(p)}`]);
        },
      );

      it.each(['failed', 'whole', 'ok'] as const)(
        'with the other read %s every day, each request is alerted, and once',
        async (how) => {
          const p = await asks({});
          world.reads.pending = how;
          const table: [status: string, alerts: number][] = [
            ['PENDING', 1],
            ['PENDING', 0],
            ['REMOVED', 0],
            ['REMOVED', 0],
            ['PENDING', 1],
            ['PENDING', 0],
            ['REMOVED', 0],
            ['PENDING', 1],
            ['REMOVED', 0],
            ['REMOVED', 0],
          ];
          const seen: [status: string, alerts: number][] = [];
          for (const [status] of table) {
            p.status = status;
            p.pending = status === 'PENDING';
            // eslint-disable-next-line no-await-in-loop
            await world.days(1);
            const news = world.news();
            expect(news.every((n) => n === `URGENT: ${asked(p)}`)).toBe(true);
            seen.push([status, news.length]);
          }
          expect(seen).toEqual(table);
        },
      );

      it.each(['failed', 'whole'] as const)(
        'that could not be posted is not dropped on a day of a %s read',
        async (how) => {
          const p = await asks({ status: 'PENDING', pending: true });
          await failing(() => world.daily());
          p.status = 'REMOVED';
          world.reads.pending = how;
          await world.days(3);
          expect(world.news()).toEqual([
            expect.stringContaining(`${p.meetupId} had asked to join`),
          ]);
        },
      );

      it('of someone who matches two bans is alerted once for each', async () => {
        const p = await asks({ status: 'PENDING', pending: true });
        await world.ban('5001', p.name);
        await world.daily();
        expect(world.news().sort()).toEqual([
          `Check: ${asked(p)}`,
          `URGENT: ${asked(p)}`,
        ]);
        p.status = 'REMOVED';
        await world.days(4);
        expect(world.news()).toEqual([]);
        // Over, and then a new one: both again.
        p.pending = false;
        await world.days(1);
        p.pending = true;
        p.status = 'PENDING';
        await world.days(2);
        expect(world.news().sort()).toEqual([
          `Check: ${asked(p)}`,
          `URGENT: ${asked(p)}`,
        ]);
      });

      it('that is over alerts again when they ask anew', async () => {
        const p = await asks({ status: 'REMOVED', pending: true });
        await world.daily();
        expect(world.news()).toEqual([`URGENT: ${asked(p)}`]);
        // Declined, seen by both reads; then they ask again.
        p.pending = false;
        await world.days(1);
        p.pending = true;
        await world.days(2);
        expect(world.news()).toEqual([`URGENT: ${asked(p)}`]);
      });

      it('and is alerted as a member once the roster says so', async () => {
        const p = await asks({ group: true, status: null, pending: true });
        await world.daily();
        expect(world.news()).toEqual([`URGENT: ${asked(p)}`]);
        p.pending = false;
        p.status = 'ACTIVE';
        await world.days(2);
        expect(world.news()).toEqual([`URGENT: ${inGroup(p)}`]);
      });
    });

    it('someone alerted, then removed, alerts again when back, by the roster alone', async () => {
      const p = world.person(1, { group: true });
      await world.ban(p.meetupId);
      await world.daily();
      expect(world.news()).toEqual([`URGENT: ${inGroup(p)}`]);
      world.reads.byId = 'failed';
      p.group = false;
      p.status = 'REMOVED';
      await world.days(2);
      expect(world.news()).toEqual([]);
      p.group = true;
      p.status = 'ACTIVE';
      await world.days(2);
      expect(world.news()).toEqual([`URGENT: ${inGroup(p)}`]);
    });

    describe('a stored account link', () => {
      it('of someone who left long ago alerts nobody, also when they are banned again', async () => {
        const gone = world.person(1, { linked: true });
        const banId = await world.ban(gone.meetupId);
        await world.daily();
        await world.days(2);
        await world.lift(banId);
        await world.ban(gone.meetupId);
        await world.days(2);
        expect(world.news()).toEqual([]);
        // An invite brings them back: found the same day, once.
        gone.server = true;
        await world.days(3);
        expect(world.news()).toEqual([`URGENT: ${inServer(gone)}`]);
      });

      it('of 25 people who left takes no place from the one who is there', async () => {
        for (let n = 1; n <= 25; n += 1) {
          const gone = world.person(n, { linked: true });
          // eslint-disable-next-line no-await-in-loop
          await world.ban(gone.meetupId);
        }
        const here = world.person(30, { linked: true, server: true });
        await world.ban(here.meetupId);
        await world.daily();
        await world.days(2);
        expect(world.news()).toEqual([`URGENT: ${inServer(here)}`]);
      });

      it('says nothing on a day Discord does not answer, and nothing is lost', async () => {
        const here = world.person(1, { linked: true, server: true });
        await world.ban(here.meetupId);
        world.reads.discord = () => false;
        await world.daily();
        await world.days(1);
        expect(world.news()).toEqual([]);
        world.reads.discord = () => true;
        await world.days(1);
        expect(world.news()).toEqual([`URGENT: ${inServer(here)}`]);
      });

      it('does not carry a held verify past its check: 14 of them, everybody gone', async () => {
        await failing(async () => {
          for (let n = 1; n <= 14; n += 1) {
            const p = world.person(n, { server: true });
            // eslint-disable-next-line no-await-in-loop
            await world.ban(p.meetupId);
            // eslint-disable-next-line no-await-in-loop
            await world.verify(p);
            // eslint-disable-next-line no-await-in-loop
            await world.kick(p);
          }
        });
        const [first] = await world.days(1);
        expect(first).toMatchObject({ retried: 0, dropped: 14 });
        await world.days(1);
        expect(world.news()).toEqual([]);
      });

      it('does not move the day of a held verify, however often its post failed', async () => {
        const p = world.person(1, { server: true });
        await world.ban(p.meetupId);
        world.reads.discord = () => false;
        await failing(async () => {
          await world.verify(p);
          await world.days(3);
        });
        await world.days(2);
        expect(world.news()).toEqual([
          `URGENT: ${verified(p)} on ${dayAgo(4)}.`,
        ]);
      });
    });

    describe('back in the server after an alert on a name', () => {
      /** Alerted on a name, then kicked; staff add the Meetup id. */
      async function nameThenId() {
        const p = world.person(1, { server: true, group: true });
        const banId = await world.ban('1001');
        const alias = await world.list(banId, 'name', p.name);
        await world.verify(p);
        p.group = false;
        await world.list(banId, 'meetup', p.meetupId);
        await world.kick(p);
        await world.daily();
        expect(world.news()).toEqual([`Check: ${verified(p)}.`]);
        return { p, banId, alias };
      }

      it('is alerted on the id the ban lists by now, also when it lists no name', async () => {
        const { p, alias } = await nameThenId();
        await world.unlist(alias);
        await world.days(2);
        p.server = true;
        await world.days(4);
        expect(world.news()).toEqual([`URGENT: ${inServer(p)}`]);
      });

      it('is URGENT on the first day when the ban kept the name', async () => {
        const { p } = await nameThenId();
        await world.days(1);
        p.server = true;
        await world.days(1);
        expect(world.news()).toEqual([`URGENT: ${inServer(p)}`]);
      });

      it('is URGENT, and only that, while they are still in the group', async () => {
        const p = world.person(1, { server: true, group: true });
        const banId = await world.ban('1001', p.name);
        await world.verify(p);
        await world.kick(p);
        await world.days(1);
        await world.list(banId, 'meetup', p.meetupId);
        await world.days(1);
        world.news();
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([`URGENT: ${inServer(p)}`]);
      });

      it('is matched on the linked Meetup account when the first alert was for a Discord id taken off since', async () => {
        const p = world.person(1, { server: true, linked: true });
        const banId = await world.ban('1001');
        const wrong = await world.list(banId, 'discord', p.discordId);
        await world.daily();
        await world.kick(p);
        await world.unlist(wrong);
        await world.list(banId, 'meetup', p.meetupId);
        await world.days(1);
        world.news();
        p.server = true;
        await world.days(2);
        expect(world.news()).toEqual([`URGENT: ${inServer(p)}`]);
      });

      it('with no id on the ban, the name counts only while it is still on it', async () => {
        const p = world.person(1, { server: true, group: true });
        const banId = await world.ban('1001', 'Sample Other');
        const alias = await world.list(banId, 'name', p.name);
        await world.verify(p);
        await world.kick(p);
        await world.daily();
        world.news();
        p.server = true;
        await world.days(1);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
        await world.kick(p);
        await world.unlist(alias);
        p.server = true;
        await world.days(2);
        expect(world.news()).toEqual([]);
      });
    });

    describe('known by name only, and no longer in the group', () => {
      /** Verified and alerted on the name, then removed from both places. */
      async function removed(over: Partial<Person> = {}) {
        const p = world.person(1, { server: true, group: true, ...over });
        const banId = await world.ban('1001', 'Sample Other');
        const alias = await world.list(banId, 'name', p.name);
        await world.verify(p);
        p.group = false;
        await world.kick(p);
        await world.days(1);
        expect(world.news()).toEqual([`Check: ${verified(p)}.`]);
        return { p, banId, alias };
      }

      it('back by an invite is alerted, each time and once', async () => {
        const { p } = await removed();
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
        await world.kick(p);
        await world.days(1);
        p.server = true;
        await world.days(2);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('back through the site is alerted by the next daily run', async () => {
        const { p } = await removed();
        await world.join(p);
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('is not alerted when the name was taken off the ban while they were away', async () => {
        const { p, alias } = await removed();
        await world.unlist(alias);
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([]);
      });

      it('is alerted on the id, and only on that, when the ban lists it by now', async () => {
        const { p, banId } = await removed();
        await world.list(banId, 'meetup', p.meetupId);
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([`URGENT: ${inServer(p)}`]);
      });

      it('a post that failed at the verify is made up for', async () => {
        const p = world.person(1, { server: true, group: true });
        await world.ban('1001', p.name);
        await failing(() => world.verify(p));
        p.group = false;
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('and with its day when Discord does not answer', async () => {
        const p = world.person(1, { server: true, group: true });
        await world.ban('1001', p.name);
        await failing(() => world.verify(p));
        p.group = false;
        world.reads.discord = () => false;
        await world.days(1);
        expect(world.news()).toEqual([
          `Check: ${verified(p)} on ${dayAgo(1)}.`,
        ]);
      });

      it('a held alert is not posted once that name is off the ban, which has another', async () => {
        const p = world.person(1, { server: true, group: true });
        const banId = await world.ban('1001', 'Sample Other');
        const alias = await world.list(banId, 'name', p.name);
        await failing(() => world.verify(p));
        p.group = false;
        await world.unlist(alias);
        world.reads.discord = () => false;
        const [first] = await world.days(1);
        expect(first).toMatchObject({ retried: 0, dropped: 1 });
        world.reads.discord = () => true;
        await world.days(2);
        expect(world.news()).toEqual([]);
      });

      it('a name shown today counts, not the one stored with the link', async () => {
        const { p } = await removed();
        p.name = 'Sample Renamed';
        p.group = true;
        p.server = true;
        await world.days(2);
        expect(world.news()).toEqual([]);
        // Outside the group only the stored one is left to go by.
        p.group = false;
        await world.days(2);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('a held alert goes by the name on a join request before the stored one', async () => {
        const p = world.person(1, { server: true });
        await world.ban('1001', p.name);
        await failing(() => world.verify(p));
        p.name = 'Sample Renamed';
        p.pending = true;
        world.reads.discord = () => false;
        const [first] = await world.days(1);
        expect(first).toMatchObject({ retried: 0, dropped: 1 });
        expect(world.news()).toEqual([]);
      });

      it('a name on a join request counts for someone found in the server', async () => {
        const { p } = await removed();
        p.name = 'Sample Renamed';
        p.pending = true;
        p.server = true;
        await world.days(2);
        expect(world.news()).toEqual([]);
      });

      it.each(['failed', 'empty'] as const)(
        'the stored name is not used on a day the group read is %s',
        async (how) => {
          const { p } = await removed();
          p.name = 'Sample Renamed';
          p.group = true;
          p.server = true;
          // The held one is another person's, renamed as well.
          const q = world.person(2, { server: true, group: true });
          await world.ban('1002', q.name);
          await failing(() => world.verify(q));
          q.name = 'Sample Changed';
          world.reads.roster = how;
          const [day] = await world.days(1);
          expect(day).toMatchObject({ retried: 0, dropped: 0 });
          world.reads.roster = 'ok';
          await world.days(2);
          expect(world.news()).toEqual([]);
        },
      );

      it('is alerted a day later when the group could not be read', async () => {
        const { p } = await removed();
        p.server = true;
        world.reads.roster = 'failed';
        await world.days(1);
        expect(world.news()).toEqual([]);
        world.reads.roster = 'ok';
        await world.days(2);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('someone the group shows without a name goes by the stored one', async () => {
        const { p } = await removed();
        p.name = '';
        p.group = true;
        p.server = true;
        await world.days(2);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('a join request without a name says nothing: the stored one counts', async () => {
        const p = world.person(1, { server: true });
        await world.ban('1001', p.name);
        await failing(() => world.verify(p));
        p.name = '';
        p.pending = true;
        world.reads.discord = () => false;
        await world.days(1);
        expect(world.news()).toEqual([
          `Check: ${verified(p)} on ${dayAgo(1)}.`,
        ]);
      });

      it('an account linked to another person since is judged by that person', async () => {
        const { p } = await removed();
        p.linked = false;
        const other = world.person(2, {
          discordId: p.discordId,
          linked: true,
          server: true,
        });
        await world.days(2);
        expect(world.news()).toEqual([]);
        // Unless they are called the same.
        other.name = p.name;
        await world.days(2);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('a held alert waits when that Discord account is linked to another Meetup account by now', async () => {
        const p = world.person(1, { server: true });
        await world.ban('1001', p.name);
        await failing(() => world.verify(p));
        p.linked = false;
        world.person(2, {
          discordId: p.discordId,
          name: p.name,
          linked: true,
        });
        world.reads.discord = () => false;
        const [first] = await world.days(1);
        expect(first).toMatchObject({ retried: 0, dropped: 0 });
        expect(world.news()).toEqual([]);
      });

      it('a Meetup account linked to another Discord account since names nobody else', async () => {
        const { p } = await removed();
        p.linked = false;
        world.person(2, {
          meetupId: p.meetupId,
          name: p.name,
          linked: true,
          server: true,
        });
        await world.days(2);
        expect(world.news()).toEqual([]);
        // Nor who holds the first Discord account now, linked or not.
        const holder = world.person(3, {
          discordId: p.discordId,
          server: true,
        });
        await world.days(2);
        holder.linked = true;
        await world.days(2);
        expect(world.news()).toEqual([]);
      });
    });

    describe('alerted on a name in the group or on a join request, then removed', () => {
      /** Linked before the watch began; alerted once, by the daily run. */
      async function firstAlert(over: Partial<Person>) {
        const p = world.person(1, { linked: true, server: true, ...over });
        const banId = await world.ban('1001', 'Sample Other');
        const alias = await world.list(banId, 'name', p.name);
        await world.daily();
        expect(world.news()).toEqual([
          `Check: ${p.group ? inGroup(p) : asked(p)}`,
        ]);
        return { p, banId, alias };
      }

      /** Out of the group, the join requests and the server. */
      async function remove(p: Person) {
        p.group = false;
        p.pending = false;
        await world.kick(p);
        await world.days(2);
        expect(world.news()).toEqual([]);
      }

      it('is alerted when back in the server by an invite, each time and once', async () => {
        const { p } = await firstAlert({ group: true });
        await remove(p);
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
        await remove(p);
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('or through the site, or when only the group was left', async () => {
        const { p } = await firstAlert({ group: true });
        await remove(p);
        await world.join(p);
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);

        const stays = world.person(2, {
          group: true,
          server: true,
          linked: true,
        });
        await world.ban('1002', stays.name);
        await world.days(1);
        expect(world.news()).toEqual([`Check: ${inGroup(stays)}`]);
        stays.group = false;
        await world.days(4);
        expect(world.news()).toEqual([`Check: ${inServer(stays)}`]);
      });

      it('also after an alert about a join request that is gone', async () => {
        const { p } = await firstAlert({ pending: true });
        await remove(p);
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('also when the first alert never landed', async () => {
        const p = world.person(1, { linked: true, group: true });
        await world.ban('1001', p.name);
        await failing(() => world.daily());
        p.group = false;
        await world.days(1);
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('nobody who simply stays is alerted for the server as well', async () => {
        await firstAlert({ group: true });
        await world.days(3);
        expect(world.news()).toEqual([]);
        // Nor whose request was accepted: they are alerted for the group.
        const asking = world.person(2, {
          pending: true,
          server: true,
          linked: true,
        });
        await world.ban('1002', asking.name);
        await world.days(1);
        asking.pending = false;
        asking.group = true;
        await world.days(4);
        expect(world.news()).toEqual([
          `Check: ${asked(asking)}`,
          `Check: ${inGroup(asking)}`,
        ]);
      });

      it('nor who is only missing from the group list, until Meetup says they left', async () => {
        const { p } = await firstAlert({ group: true });
        p.group = false;
        world.reads.byId = 'silent';
        await world.days(3);
        expect(world.news()).toEqual([]);
        world.reads.byId = 'ok';
        await world.days(2);
        expect(world.news()).toEqual([`Check: ${inServer(p)}`]);
      });

      it('nor who was alerted on an id that was a mistake', async () => {
        const p = world.person(1, { group: true, server: true, linked: true });
        const banId = await world.ban('1001', p.name);
        const id = await world.list(banId, 'meetup', p.meetupId);
        await world.daily();
        await world.unlist(id);
        world.news();
        await remove(p);
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([]);
      });

      it('nor anyone on a day the group cannot be read', async () => {
        const p = world.person(1, {
          pending: true,
          server: true,
          linked: true,
        });
        await world.ban('1001', p.name);
        await world.daily();
        p.pending = false;
        p.group = true;
        world.reads.roster = 'failed';
        await world.days(2);
        expect(world.news()).toEqual([`Check: ${asked(p)}`]);
      });

      it('nor when the name is off the ban, or without a link', async () => {
        const { p, alias, banId } = await firstAlert({ group: true });
        await remove(p);
        await world.unlist(alias);
        p.server = true;
        await world.days(2);
        expect(world.news()).toEqual([]);
        await world.list(banId, 'name', p.name);
        p.linked = false;
        await world.days(2);
        expect(world.news()).toEqual([]);
      });

      it('is URGENT, and only that, once the id is on the ban', async () => {
        const { p, banId } = await firstAlert({ group: true });
        await world.list(banId, 'meetup', p.meetupId);
        await remove(p);
        p.server = true;
        await world.days(3);
        expect(world.news()).toEqual([`URGENT: ${inServer(p)}`]);
      });
    });

    describe('a held id alert whose id was taken off the ban', () => {
      /** The ban is named like person 1 and lists their id by mistake. */
      async function mistaken(over: Partial<Person>) {
        const p = world.person(1, over);
        const banId = await world.ban('1001', p.name);
        const id = await world.list(banId, 'meetup', p.meetupId);
        return { p, id };
      }

      it('gives way to a name match in the group and on a join request', async () => {
        const { p, id } = await mistaken({ group: true });
        await failing(() => world.daily());
        await world.unlist(id);
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${inGroup(p)}`]);
        p.group = false;
        p.pending = true;
        await failing(async () => {
          const again = await world.list(
            (await world.repo.watchList())[0].banId,
            'meetup',
            p.meetupId,
          );
          await world.days(1);
          await world.unlist(again);
        });
        await world.days(3);
        expect(world.news()).toEqual([`Check: ${asked(p)}`]);
      });

      it('gives way to a name match at a live verify', async () => {
        const { p, id } = await mistaken({ server: true });
        await failing(() => world.verify(p));
        await world.unlist(id);
        await world.verify(p);
        expect(world.news()).toEqual([`Check: ${verified(p)}.`]);
        await world.days(2);
        expect(world.news()).toEqual([]);
      });
    });

    describe('a held name alert', () => {
      it('is not posted once that name is off the ban, whatever other name it has', async () => {
        const p = world.person(1, { server: true, group: true });
        const banId = await world.ban('1001', 'Sample Other');
        const alias = await world.list(banId, 'name', p.name);
        await failing(async () => {
          await world.verify(p);
          await world.daily();
        });
        await world.unlist(alias);
        // In the group, at the verify, and in the server.
        const [first] = await world.days(1);
        expect(first).toMatchObject({ retried: 0, dropped: 3 });
        world.reads.discord = () => false;
        world.reads.roster = 'failed';
        await world.days(2);
        expect(world.news()).toEqual([]);
      });

      it('waits while nobody can say what the person is called, and goes out when that is known', async () => {
        const p = world.person(1, { group: true });
        await world.ban('1001', p.name);
        await failing(() => world.daily());
        world.reads.roster = 'failed';
        const [unread] = await world.days(1);
        expect(unread).toMatchObject({ retried: 0, dropped: 0 });
        expect(world.news()).toEqual([]);
        world.reads.roster = 'ok';
        await world.days(2);
        expect(world.news()).toEqual([`Check: ${inGroup(p)}`]);
      });

      it('is URGENT once the id is on the ban, also when Discord does not answer', async () => {
        const p = world.person(1, { server: true });
        const banId = await world.ban('1001', p.name);
        await failing(() => world.verify(p));
        await world.list(banId, 'meetup', p.meetupId);
        world.reads.discord = () => false;
        await world.days(2);
        expect(world.news()).toEqual([
          `URGENT: ${verified(p)} on ${dayAgo(1)}.`,
        ]);
      });

      it('for a verify is posted with its day when Discord does not answer and the name still matches', async () => {
        const p = world.person(1, { group: true, server: true });
        await world.ban('1001', p.name);
        await failing(() => world.verify(p));
        world.reads.discord = () => false;
        await world.days(1);
        expect(world.news()).toEqual([
          `Check: ${inGroup(p)}`,
          `Check: ${verified(p)} on ${dayAgo(1)}.`,
        ]);
      });
    });

    describe('while a daily run is under way', () => {
      /** Alerted yesterday, on the ban by Discord id as well. */
      async function alerted() {
        const p = world.person(1, { server: true, group: true });
        const banId = await world.ban(p.meetupId);
        await world.list(banId, 'discord', p.discordId);
        await world.verify(p);
        await world.daily();
        await world.sleep();
        world.news();
        return { p, banId };
      }

      it('someone kicked right after they were looked up is not alerted again', async () => {
        const { p } = await alerted();
        world.during.server = () => world.kick(p);
        await world.daily();
        expect(world.news()).toEqual([]);
        // The next return is one.
        p.server = true;
        await world.days(2);
        expect(world.news()).toEqual([`URGENT: ${inServer(p)}`]);
      });

      it('nor someone kicked before the lookup, when that then fails', async () => {
        const { p } = await alerted();
        world.reads.discord = () => false;
        world.during.rsvps = () => world.kick(p);
        await world.daily();
        expect(world.news()).toEqual([]);
      });

      it('someone who joins between the lookup and its answer being kept is alerted once', async () => {
        const { p } = await alerted();
        p.server = false; // while the bot was down
        world.during.server = () => world.join(p);
        await world.daily();
        await world.days(2);
        expect(world.news()).toEqual([`URGENT: ${inServer(p)}`]);
      });

      it('a ban lifted, or an id taken off it, alerts no more', async () => {
        const p = world.person(1, { group: true, server: true, linked: true });
        const banId = await world.ban(p.meetupId);
        world.during.rsvps = () => world.lift(banId);
        await world.daily();
        expect(world.news()).toEqual([]);

        const q = world.person(2, { group: true });
        const other = await world.ban('1001');
        const id = await world.list(other, 'meetup', q.meetupId);
        world.during.rsvps = () => world.unlist(id);
        await world.daily();
        await world.days(1);
        expect(world.news()).toEqual([]);
      });

      it('a held alert of a ban lifted meanwhile is not posted', async () => {
        const p = world.person(1, { group: true });
        const banId = await world.ban(p.meetupId);
        await failing(() => world.daily());
        world.reads.roster = 'failed';
        world.during.pending = () => world.lift(banId);
        await world.days(1);
        expect(world.news()).toEqual([]);
      });
    });

    it('nobody waits behind the second RSVP of somebody else', async () => {
      for (let n = 1; n <= 4; n += 1) {
        const p = world.person(n, { group: true });
        p.rsvps = new Set(['e1', 'e2', 'e3']);
        // eslint-disable-next-line no-await-in-loop
        await world.ban(p.meetupId);
      }
      const here = world.person(5, { linked: true, server: true });
      const asking = world.person(6, { pending: true });
      await world.ban(here.meetupId);
      await world.ban(asking.meetupId);
      await world.daily();
      const first = world.news();
      // Four in the group and their first RSVPs, then these two: the cap.
      expect(first).toHaveLength(11);
      expect(first).toContain(`URGENT: ${inServer(here)}`);
      expect(first).toContain(`URGENT: ${asked(asking)}`);
      expect(first.at(-1)).toMatch(/^Ban watch: 8 more/);
      await world.days(2);
      expect(world.news().filter((n) => n.startsWith('URGENT'))).toHaveLength(
        8,
      );
    });

    it('nor behind it when their alert is one held from an earlier run', async () => {
      const p = world.person(5, { server: true });
      await world.ban(p.meetupId);
      await failing(() => world.verify(p));
      world.reads.discord = () => false;
      for (let n = 1; n <= 4; n += 1) {
        const guest = world.person(n, { group: true });
        guest.rsvps = new Set(['e1', 'e2', 'e3']);
        // eslint-disable-next-line no-await-in-loop
        await world.ban(guest.meetupId);
      }
      await world.days(1);
      expect(world.news()).toContain(`URGENT: ${verified(p)} on ${dayAgo(1)}.`);
    });

    it('the first RSVP comes early for every ban a person is on', async () => {
      const p = world.person(1, { group: true });
      p.rsvps = new Set(['e1', 'e2']);
      await world.ban(p.meetupId);
      const second = await world.ban('1002');
      await world.list(second, 'meetup', p.meetupId);
      const here = world.person(2, { linked: true, server: true });
      await world.ban(here.meetupId);
      await world.daily();
      const order = world.posts.map(({ line, event }) => {
        if (line === inServer(here)) return 'server';
        return event ?? 'group';
      });
      expect(order).toEqual([
        'group',
        'group',
        'e1',
        'e1',
        'server',
        'e2',
        'e2',
      ]);
    });

    it('a join request first read on a day without a roster is alerted once', async () => {
      const p = world.person(1, { group: true });
      await world.ban(p.meetupId);
      await world.daily();
      p.group = false;
      p.pending = true;
      world.reads.roster = 'failed';
      await world.days(1);
      world.reads.roster = 'ok';
      await world.days(3);
      expect(world.news()).toEqual([
        `URGENT: ${inGroup(p)}`,
        `URGENT: ${asked(p)}`,
      ]);
    });

    it('a join request that was accepted is over: asking again after leaving alerts again', async () => {
      const p = world.person(1, { pending: true });
      await world.ban(p.meetupId);
      await world.daily();
      p.pending = false;
      p.group = true;
      world.reads.pending = 'failed';
      await world.days(1);
      p.group = false;
      p.pending = true;
      world.reads.pending = 'ok';
      await world.days(2);
      expect(world.news()).toEqual([
        `URGENT: ${asked(p)}`,
        `URGENT: ${inGroup(p)}`,
        `URGENT: ${asked(p)}`,
      ]);
    });
  },
);
