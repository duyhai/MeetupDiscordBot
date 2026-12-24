import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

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
