import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BanWorld, DAY, Person, Post } from './banWatchWorld.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

if (!POSTGRES_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    'Skipping the ban watch simulation: set DATABASE_URL to a reachable Postgres to run it.',
  );
}

/**
 * The seeds, all different days in different made-up worlds. More of them:
 * BAN_SIM_SEEDS=500 (and BAN_SIM_FROM to start elsewhere).
 */
const FROM = Number(process.env.BAN_SIM_FROM ?? 1);
const SEEDS = Number(process.env.BAN_SIM_SEEDS ?? 40);
const PEOPLE = 8;
const WILD_DAYS = 9;
/** Days on which everything works and nobody moves: all is caught up. */
const CALM_DAYS = 6;

/** Numbers in [0, 1), the same ones for the same seed. */
function randomFrom(seed: number): () => number {
  let state = Math.imul(seed, 2654435761);
  return () => {
    state = Math.imul(state + 0x6d2b79f5, 1);
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Ban {
  id: number;
  meetupId: string;
  name: string;
  /** The identities added to it, by row id. */
  added: Map<number, { kind: 'meetup' | 'discord' | 'name'; value: string }>;
}

/** What a landed alert was about. */
interface Told {
  banId: number;
  person: Person;
  place: string;
  urgent: boolean;
  at: number;
  /** It landed, and the bot was told that it did not. */
  lost: boolean;
}

/** One made-up world, day by day. What it should never do ends in `wrong`. */
class Simulation {
  readonly wrong: string[] = [];

  readonly trace: string[] = [];

  private clock = 0;

  private calm = false;

  private verifying: Person | undefined;

  private readonly people: [Person, ...Person[]];

  private bans: Ban[] = [];

  private readonly told: Told[] = [];

  /** When someone was last away from a place, and when the bot saw that. */
  private readonly away = new Map<string, number>();

  private readonly seenAway = new Map<string, number>();

  /** Who was where on which day, and who verified. */
  private readonly history = new Set<string>();

  constructor(
    private readonly world: BanWorld,
    private readonly random: () => number,
  ) {
    // Two of them share a name.
    const add = (n: number): Person =>
      world.person(n, n <= 2 ? { name: 'Sample Shared' } : {});
    this.people = [
      add(1),
      ...Array.from({ length: PEOPLE - 1 }, (_, i) => add(i + 2)),
    ];
    world.person(900, { group: true });
    world.person(901, { pending: true });
    world.posting = () => {
      if (this.calm) return 'ok';
      if (this.chance(0.25)) return 'fail';
      return this.chance(0.03) ? 'lost' : 'ok';
    };
    // The world notes each post as it is made.
    const { posts } = world;
    posts.push = (...made: Post[]): number => {
      made.forEach((post) => this.judge(post));
      made.forEach((post) => {
        posts[posts.length] = post;
      });
      return posts.length;
    };
  }

  private chance(p: number): boolean {
    return this.random() < p;
  }

  private pick<T>(all: readonly [T, ...T[]]): T;

  private pick<T>(all: readonly T[]): T | undefined;

  private pick<T>(all: readonly T[]): T | undefined {
    return all[Math.floor(this.random() * all.length)];
  }

  private note(what: string): void {
    this.trace.push(`day ${this.world.day}: ${what}`);
  }

  private places(p: Person): string[] {
    return [
      ...(p.group ? ['group'] : []),
      ...(p.pending ? ['pending'] : []),
      ...(p.server ? ['server'] : []),
      ...(p.group ? [...p.rsvps].map((event) => `rsvp:${event}`) : []),
    ];
  }

  /** Writes down where everyone is now. */
  private look(): void {
    this.clock += 1;
    for (const p of this.people) {
      const here = this.places(p);
      here.forEach((place) =>
        this.history.add(`${this.world.day}|${p.meetupId}|${place}`),
      );
      for (const place of [
        'group',
        'pending',
        'server',
        ...['e1', 'e2', 'e3'].map((event) => `rsvp:${event}`),
      ]) {
        if (!here.includes(place)) {
          this.away.set(`${p.meetupId}|${place}`, this.clock);
        }
      }
    }
  }

  private noticed(p: Person, place: string): void {
    this.clock += 1;
    this.seenAway.set(`${p.meetupId}|${place}`, this.clock);
  }

  private values(ban: Ban, kind: string): string[] {
    return [...ban.added.values()]
      .filter((added) => added.kind === kind)
      .map((added) => added.value);
  }

  private byId(ban: Ban, p: Person, place: string): boolean {
    return (
      ([ban.meetupId, ...this.values(ban, 'meetup')].includes(p.meetupId) &&
        (place !== 'server' || p.linked || this.verifying === p)) ||
      (place === 'server' && this.values(ban, 'discord').includes(p.discordId))
    );
  }

  private byName(ban: Ban, p: Person): boolean {
    return [ban.name, ...this.values(ban, 'name')].includes(p.name);
  }

  /** Every alert as it is made: true, dated when it is not, not a repeat. */
  private judge(post: Post): void {
    if (post.title.startsWith('Ban watch')) return;
    this.clock += 1;
    const { line, banId } = post;
    this.note(`${post.landed ? 'POST' : 'post failed'} #${banId} ${line}`);
    const bad = (why: string) =>
      this.wrong.push(`${why}: ${this.trace.at(-1)}`);
    const person = this.people.find(
      (p) => line.includes(` ${p.meetupId} `) || line.includes(p.discordId),
    );
    const ban = this.bans.find((b) => b.id === banId);
    if (person === undefined || ban === undefined) {
      bad(ban === undefined ? 'a lifted ban' : 'about nobody');
      return;
    }
    const verify = line.includes('tried to verify');
    let place = 'server';
    if (line.includes('RSVP')) place = `rsvp:${post.event ?? ''}`;
    else if (line.includes('asked to join')) place = 'pending';
    else if (line.includes('in the Meetup group')) place = 'group';
    const urgent = post.title.startsWith('URGENT');
    if (urgent ? !this.byId(ban, person, place) : !this.byName(ban, person)) {
      bad('not on that ban');
    }
    const day = / on (\d+ \w+ \d+) \(UTC\)/.exec(line)?.[1];
    if (day !== undefined) {
      const today = new Date().toISOString().slice(0, 10);
      const ago = (Date.parse(today) - Date.parse(`${day} UTC`)) / DAY;
      const seen = `${this.world.day - ago}|${person.meetupId}|${verify ? 'verify' : place}`;
      if (!this.history.has(seen)) bad('the wrong day');
    } else if (
      verify ? this.verifying !== person : !this.places(person).includes(place)
    ) {
      bad('not there now');
    }
    if (!post.landed) return;
    const last = this.told
      .filter(
        (told) =>
          told.banId === banId &&
          told.person === person &&
          told.place === place &&
          (told.urgent || !urgent),
      )
      .at(-1);
    if (
      last !== undefined &&
      !last.lost &&
      (this.away.get(`${person.meetupId}|${place}`) ?? 0) < last.at
    ) {
      bad('a repeat');
    }
    this.told.push({
      banId,
      person,
      place,
      urgent,
      at: this.clock,
      lost: post.lost,
    });
  }

  private async act(): Promise<void> {
    const { world } = this;
    const p = this.pick(this.people);
    const ban = this.pick(this.bans);
    const acts: (() => Promise<void> | void)[] = [
      () => {
        this.note(`${p.meetupId} ${p.group ? 'leaves' : 'joins'} the group`);
        p.group = !p.group;
        p.pending = !p.group && this.chance(0.3);
        p.rsvps.clear();
      },
      () => {
        if (p.group) return;
        p.pending = !p.pending;
        this.note(`${p.meetupId} asks to join: ${p.pending}`);
      },
      () => {
        if (!p.group) return;
        const event = this.pick(['e1', 'e2', 'e3']);
        if (!p.rsvps.delete(event)) p.rsvps.add(event);
        this.note(`${p.meetupId} RSVPs ${[...p.rsvps].join(' ')}`);
      },
      async () => {
        if (p.server) return;
        this.note(`${p.meetupId} joins the server through the site`);
        this.noticed(p, 'server');
        await world.join(p);
      },
      () => {
        if (p.server) return;
        this.note(`${p.meetupId} joins the server by an invite`);
        p.server = true;
      },
      async () => {
        if (!p.server) return;
        this.note(`${p.meetupId} is kicked`);
        await world.kick(p);
        this.noticed(p, 'server');
      },
      async () => {
        if (!p.server) return;
        this.note(`${p.meetupId} verifies`);
        this.history.add(`${world.day}|${p.meetupId}|verify`);
        this.verifying = p;
        await world.verify(p);
        this.verifying = undefined;
      },
      async () => {
        if (this.bans.some((b) => b.meetupId === p.meetupId)) return;
        const name = this.chance(0.5) ? p.name : '';
        const id = await world.ban(p.meetupId, name);
        this.bans.push({ id, meetupId: p.meetupId, name, added: new Map() });
        this.note(`#${id} bans ${p.meetupId} ${name}`);
      },
      async () => {
        if (ban === undefined) return;
        const kind = this.pick(['meetup', 'discord', 'name'] as const);
        const value = {
          meetup: p.meetupId,
          discord: p.discordId,
          name: p.name,
        }[kind];
        if (
          [ban.meetupId, ban.name].includes(value) ||
          this.values(ban, kind).includes(value)
        ) {
          return;
        }
        ban.added.set(await world.list(ban.id, kind, value), { kind, value });
        this.note(`#${ban.id} lists ${value}`);
      },
      async () => {
        const added = this.pick([...(ban?.added ?? [])]);
        if (ban === undefined || added === undefined) return;
        await world.unlist(added[0]);
        ban.added.delete(added[0]);
        this.note(`#${ban.id} no longer lists ${added[1].value}`);
      },
      async () => {
        if (ban === undefined || this.chance(0.6)) return;
        await world.lift(ban.id);
        this.bans = this.bans.filter((b) => b !== ban);
        this.note(`#${ban.id} is lifted`);
      },
    ];
    this.look();
    await this.pick(acts)?.();
    this.look();
  }

  private readsFor(): void {
    const { reads } = this.world;
    const down = new Set(
      this.people.filter(() => this.chance(0.2)).map((p) => p.discordId),
    );
    const some = <T>(p: number, bad: T, good: T): T => {
      const fails = !this.calm && this.chance(p);
      return fails ? bad : good;
    };
    reads.roster = some(0.15, 'failed', some(0.05, 'empty', 'ok'));
    reads.rsvps = some(0.15, 'failed', 'ok');
    reads.pending = some(0.2, 'failed', 'ok');
    reads.byId = some(0.1, 'failed', some(0.1, 'silent', 'ok'));
    reads.discord = (id) => this.calm || !down.has(id);
    this.note(
      [
        `run: roster ${reads.roster}`,
        `rsvps ${reads.rsvps}`,
        `pending ${reads.pending}`,
        `by id ${reads.byId}`,
        `Discord fails ${this.calm ? 0 : down.size}`,
      ].join(', '),
    );
  }

  private async run(): Promise<void> {
    const { reads } = this.world;
    this.readsFor();
    this.look();
    await this.world.daily();
    for (const p of this.people) {
      const roster = reads.roster === 'ok';
      if (!p.group && roster && reads.byId === 'ok') this.noticed(p, 'group');
      if (!p.pending && ((p.group && roster) || reads.pending === 'ok')) {
        this.noticed(p, 'pending');
      }
      if (!p.server && reads.discord(p.discordId)) this.noticed(p, 'server');
    }
  }

  /**
   * In the server, with a link, and last alerted on a name: there, or in the
   * group or on a join request that the bot saw end since.
   */
  private knownByName(ban: Ban, p: Person, place: string): boolean {
    if (place !== 'server' || !p.linked) return false;
    const onName = (where: string, over: boolean): boolean => {
      const last = this.told
        .filter(
          (told) =>
            told.banId === ban.id && told.person === p && told.place === where,
        )
        .at(-1);
      const seen = this.seenAway.get(`${p.meetupId}|${where}`) ?? 0;
      return last !== undefined && !last.urgent && (!over || seen > last.at);
    };
    return (
      onName('server', false) ||
      (!p.group && (onName('group', true) || onName('pending', true)))
    );
  }

  /** Whoever is there and on a ban, and was not alerted since they came. */
  private missed(): void {
    for (const ban of this.bans) {
      for (const p of this.people) {
        for (const place of this.places(p)) {
          const urgent = this.byId(ban, p, place);
          const due =
            urgent ||
            (this.byName(ban, p) &&
              (place === 'group' || this.knownByName(ban, p, place)));
          const since = this.seenAway.get(`${p.meetupId}|${place}`) ?? 0;
          if (
            due &&
            !this.told.some(
              (told) =>
                told.banId === ban.id &&
                told.person === p &&
                told.place === place &&
                (told.urgent || !urgent) &&
                told.at > since,
            )
          ) {
            this.wrong.push(`missed: #${ban.id} ${p.meetupId} ${place}`);
          }
        }
      }
    }
  }

  async play(): Promise<void> {
    for (let day = 0; day < WILD_DAYS + CALM_DAYS; day += 1) {
      this.calm = day >= WILD_DAYS;
      const busy = day === 0 ? 40 : 7;
      for (let i = 0; i < (this.calm ? 0 : busy); i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await this.act();
      }
      // eslint-disable-next-line no-await-in-loop
      await this.run();
      // eslint-disable-next-line no-await-in-loop
      await this.world.sleep();
      this.look();
    }
    this.missed();
  }
}

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'the ban watch in made-up worlds',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;

    beforeAll(async () => {
      schema = await useIsolatedSchema('bansim');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 2,
      });
    });
    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    it(
      'misses nobody who is there, never says someone is there who is not, and repeats nothing',
      async () => {
        const failed: string[] = [];
        for (let seed = FROM; seed < FROM + SEEDS; seed += 1) {
          // eslint-disable-next-line no-await-in-loop
          const world = await BanWorld.create(pool);
          const sim = new Simulation(world, randomFrom(seed));
          // eslint-disable-next-line no-await-in-loop
          await sim.play();
          if (sim.wrong.length > 0) {
            failed.push(`seed ${seed}`, ...sim.wrong);
            // The first world in full, to follow what happened.
            if (failed.length === sim.wrong.length + 1) {
              failed.push(...sim.trace.map((line) => `    ${line}`));
            }
          }
        }
        expect(failed.join('\n')).toBe('');
      },
      SEEDS * 5000,
    );
  },
);
