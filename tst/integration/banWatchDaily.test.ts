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
        await waits('name', { group: true }, full);
        const hereIds = await many(4, () =>
          waits('meetup-id', { group: true, name: 'Sample Walnut' }),
        );
        await world.repo.storeHits(claims);
        expect(await world.repo.unpostedHits(1000)).toHaveLength(58);
        return { goneNames, goneIds, unsaid, hereIds };
      }

      it('posts the banned ids, drops the rest at once, and alerts for who comes back', async () => {
        const { goneNames, goneIds, unsaid, hereIds } =
          await waitingFromBefore();
        const [day] = await world.days(1);
        // Every name is dropped, also of who is there or has no status.
        expect(day).toMatchObject({ dropped: 54, kept: 0, retried: 0 });
        expect(world.news().sort()).toEqual(
          hereIds.map((p) => `URGENT: ${inGroup(p)}`).sort(),
        );
        expect(await world.repo.unpostedHits(1000)).toEqual([]);
        await world.days(3);
        expect(world.news()).toEqual([]);

        unsaid.status = 'ACTIVE';
        for (const p of [goneNames[0], goneIds[0]]) {
          p.status = 'ACTIVE';
          p.group = true;
        }
        await world.days(3);
        expect(world.news()).toEqual([`URGENT: ${inGroup(goneIds[0])}`]);
      });

      it.each(['failed', 'empty'] as const)(
        'on a day the group read is %s posts nothing, drops the names and loses no banned id',
        async (how) => {
          const { hereIds } = await waitingFromBefore();
          world.reads.roster = how;
          const [day] = await world.days(1);
          // A name is no reason, whoever is in the group.
          expect(day).toMatchObject({ dropped: 48, kept: 10, retried: 0 });
          expect(world.news()).toEqual([]);
          world.reads.roster = 'ok';
          await world.days(2);
          expect(world.news().sort()).toEqual(
            hereIds.map((p) => `URGENT: ${inGroup(p)}`).sort(),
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
        await world.list(await world.ban('5001'), 'meetup', p.meetupId);
        await world.daily();
        expect(world.news()).toEqual([
          `URGENT: ${asked(p)}`,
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
        expect(world.news()).toEqual([
          `URGENT: ${asked(p)}`,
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

    describe('back in the server after an alert that an earlier version sent for a name', () => {
      /** Alerted on a name, then kicked; staff add the Meetup id. */
      async function nameThenId() {
        const p = world.person(1, { server: true, group: true });
        const banId = await world.ban('1001');
        const alias = await world.list(banId, 'name', p.name);
        await world.oldNameHit(p, banId, 'verify', true);
        p.group = false;
        await world.list(banId, 'meetup', p.meetupId);
        await world.kick(p);
        await world.daily();
        expect(world.news()).toEqual([]);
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
        await world.oldNameHit(p, banId, 'verify', true);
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
    });

    describe('someone whose id is on the ban', () => {
      it('and who was removed is alerted when back in the server, each time and once', async () => {
        const p = world.person(1, { server: true });
        await world.ban(p.meetupId, p.name);
        await world.verify(p);
        expect(world.news()).toEqual([`URGENT: ${verified(p)}.`]);
        for (const back of ['invite', 'site']) {
          // eslint-disable-next-line no-await-in-loop
          await world.kick(p);
          // eslint-disable-next-line no-await-in-loop
          await world.days(2);
          expect(world.news()).toEqual([]);
          // eslint-disable-next-line no-await-in-loop
          if (back === 'site') await world.join(p);
          p.server = true;
          // eslint-disable-next-line no-await-in-loop
          await world.days(3);
          expect(world.news()).toHaveLength(1);
        }
      });

      it.each([true, false])(
        'a post that failed at the verify is made up for, once (Discord answers: %s)',
        async (answers) => {
          const p = world.person(1, { server: true });
          await world.ban(p.meetupId, p.name);
          await failing(() => world.verify(p));
          world.reads.discord = () => answers;
          await world.days(3);
          const news = world.news();
          expect(news).toHaveLength(1);
          expect(news[0]).toMatch(/^URGENT: /);
          if (!answers) expect(news[0]).toContain(dayAgo(1));
        },
      );

      it.each(['group', 'pending'] as const)(
        'and is taken off it: what waited about the %s is dropped, whatever their name',
        async (place) => {
          const p = world.person(1, { [place]: true });
          const banId = await world.ban('1001', p.name);
          const id = await world.list(banId, 'meetup', p.meetupId);
          await failing(() => world.daily());
          expect(await world.repo.unpostedHits(10)).toHaveLength(1);
          await world.unlist(id);
          const [day] = await world.days(1);
          expect(day).toMatchObject({ dropped: 1, retried: 0, kept: 0 });
          await world.days(2);
          expect(world.news()).toEqual([]);
        },
      );
    });

    describe('someone with the very name of a ban, and no id on it', () => {
      const SOURCES = [
        'roster',
        'pending',
        'verify',
        'link',
        'server-join',
      ] as const;

      /** Everywhere, by every way in, day after day. */
      async function everywhere(p: Person) {
        p.server = true;
        await world.verify(p);
        await world.days(1);
        p.group = true;
        p.rsvps.add('e1');
        await world.days(1);
        p.group = false;
        await world.kick(p);
        await world.days(1);
        p.pending = true;
        await world.join(p);
        await world.days(1);
        await world.kick(p);
        p.server = true;
        await world.days(2);
      }

      it('is never alerted: verified, joined, in the group, asking, with an RSVP', async () => {
        const p = world.person(1);
        await world.ban('1001', p.name);
        await everywhere(p);
        expect(world.news()).toEqual([]);
        const rows = await pool.query('SELECT 1 FROM member_ban_hits');
        expect(rows.rowCount).toBe(0);
      });

      it.each(
        SOURCES.flatMap((s) => [[s, true] as const, [s, false] as const]),
      )(
        'nor when an earlier version stored that for a %s (alerted: %s)',
        async (source, alerted) => {
          const p = world.person(1);
          const banId = await world.ban('1001', p.name);
          await world.oldNameHit(p, banId, source, alerted);
          await everywhere(p);
          expect(world.news()).toEqual([]);
          expect(await world.repo.unpostedHits(10)).toEqual([]);
        },
      );

      it.each<[string, () => void]>([
        ['the roster is not read', () => (world.reads.roster = 'failed')],
        ['the roster is empty', () => (world.reads.roster = 'empty')],
        [
          'nobody has a status',
          () => {
            world.people.forEach((one) => {
              one.status = null;
            });
          },
        ],
        ['the requests are not read', () => (world.reads.pending = 'failed')],
        ['the requests hold everyone', () => (world.reads.pending = 'whole')],
        ['Discord is down', () => (world.reads.discord = () => false)],
      ])(
        'and what waited is dropped at once on a day %s',
        async (_what, breakIt) => {
          for (const [i, source] of SOURCES.entries()) {
            const p = world.person(i + 1, {
              group: source === 'roster',
              pending: source === 'pending',
              server: true,
            });
            // eslint-disable-next-line no-await-in-loop
            const banId = await world.ban(String(1001 + i), p.name);
            // eslint-disable-next-line no-await-in-loop
            await world.oldNameHit(p, banId, source, false);
          }
          expect(await world.repo.unpostedHits(10)).toHaveLength(5);
          breakIt();
          const [day] = await world.days(1);
          expect(day).toMatchObject({ dropped: 5, retried: 0, kept: 0 });
          expect(await world.repo.unpostedHits(10)).toEqual([]);
          await world.days(2);
          expect(world.news()).toEqual([]);
        },
      );

      it.each([true, false])(
        'is URGENT, once, when the id is put on the ban (old one alerted: %s)',
        async (alerted) => {
          const p = world.person(1, { group: true });
          const banId = await world.ban('1001', p.name);
          await world.oldNameHit(p, banId, 'roster', alerted);
          await world.days(1);
          await world.list(banId, 'meetup', p.meetupId);
          await world.days(3);
          expect(world.news()).toEqual([`URGENT: ${inGroup(p)}`]);
        },
      );

      it('a waiting one is URGENT once the id is on the ban, also when Discord does not answer', async () => {
        const p = world.person(1, { server: true });
        const banId = await world.ban('1001', p.name);
        await world.oldNameHit(p, banId, 'verify', false);
        await world.list(banId, 'meetup', p.meetupId);
        world.reads.discord = () => false;
        await world.days(2);
        expect(world.news()).toEqual([
          `URGENT: ${verified(p)} on ${dayAgo(1)}.`,
        ]);
      });

      it('is not alerted for an id that was taken off the ban, held or not', async () => {
        const p = world.person(1, { group: true, server: true });
        const banId = await world.ban('1001', p.name);
        const id = await world.list(banId, 'meetup', p.meetupId);
        await failing(async () => {
          await world.verify(p);
          await world.daily();
        });
        await world.unlist(id);
        const [day] = await world.days(1);
        expect(day).toMatchObject({ retried: 0, kept: 0 });
        await world.verify(p);
        await world.days(2);
        expect(world.news()).toEqual([]);
        expect(await world.repo.unpostedHits(10)).toEqual([]);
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
