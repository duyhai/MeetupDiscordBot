import { Client, DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';
import pg from 'pg';

import {
  BanHitClaim,
  BanHitSource,
  BanIdentityKind,
  isDiscordSource,
} from '../../src/lib/bans/types.js';
import {
  BanAlertDeps,
  productionBanAlertDeps,
  reportBanHits,
  storeBanHits,
} from '../../src/lib/bans/watch/alert.js';
import {
  BanWatchDailyDeps,
  BanWatchDailyResult,
  defaultBanWatchDailyDeps,
  runBanWatchDaily,
} from '../../src/lib/bans/watch/daily.js';
import {
  BanLiveDeps,
  BanLiveSource,
  checkBanLive,
  noteServerLeave,
} from '../../src/lib/bans/watch/live.js';
import { MeetupGroupMember } from '../../src/lib/client/meetup/types.js';
import { LogEntry } from '../../src/lib/helpers/discordLogger.js';
import { PostgresBanRepository } from '../../src/lib/repositories/postgresBanRepository.js';

export const STAFF = '123456789012345678';
export const DAY = 24 * 60 * 60_000;

/** A made-up person: where they are now, and whether an account is linked. */
export interface Person {
  meetupId: string;
  discordId: string;
  name: string;
  group: boolean;
  pending: boolean;
  server: boolean;
  linked: boolean;
  rsvps: Set<string>;
  /**
   * What the roster says of them, when not just ACTIVE: 'REMOVED' and the
   * like keep someone on it who is not in the group, null says nothing.
   */
  status?: string | null;
}

/** One try at an alert. */
export interface Post {
  day: number;
  title: string;
  /** The first line: who, and what was seen. */
  line: string;
  banId: number;
  /** The event, for an RSVP. */
  event?: string;
  landed: boolean;
  /** It landed, and the bot was told that it did not. */
  lost: boolean;
}

type Step = 'rsvps' | 'server' | 'pending' | 'store';

/** Names no two of which are close to each other for the watch. */
const NAMES = [
  'Sample Apricot',
  'Sample Walnut',
  'Sample Magnolia',
  'Sample Thistle',
  'Sample Bluebell',
  'Sample Juniper',
  'Sample Cedar',
  'Sample Foxglove',
];

const discordId = (n: number): string =>
  String(222222222222222000n + BigInt(n));

const unknownMember = (): DiscordAPIError =>
  new DiscordAPIError(
    { code: RESTJSONErrorCodes.UnknownMember, message: 'Unknown Member' },
    RESTJSONErrorCodes.UnknownMember,
    404,
    'GET',
    '/guilds/x/members/y',
    {},
  );

/**
 * Made-up people around the real ban watch: its daily run, its live checks
 * and its tables are the production ones, on a throwaway Postgres. Only
 * Meetup, Discord and the alerts channel are stand-ins. A day passes by
 * moving the stored times back.
 */
export class BanWorld {
  day = 0;

  readonly people: Person[] = [];

  readonly posts: Post[] = [];

  /** Whether the next post lands; `lost`: it lands and its reply does not. */
  posting: () => 'ok' | 'fail' | 'lost' = () => 'ok';

  /** What answers, for each read. */
  reads = {
    roster: 'ok' as 'ok' | 'failed' | 'empty',
    rsvps: 'ok' as 'ok' | 'failed',
    /** `whole`: the filter is ignored, everyone on the roster is in it. */
    pending: 'ok' as 'ok' | 'failed' | 'whole',
    byId: 'ok' as 'ok' | 'failed' | 'silent',
    discord: ((): boolean => true) as (id: string) => boolean,
  };

  /** Runs once, right after that step of the daily run (`store`: before). */
  readonly during: Partial<Record<Step, () => Promise<void>>> = {};

  private readonly client: Client;

  private constructor(
    readonly repo: PostgresBanRepository,
    private readonly pool: pg.Pool,
  ) {
    this.client = {
      guilds: {
        fetch: async () => ({
          members: {
            fetch: async ({ user }: { user: string }) => {
              if (!this.reads.discord(user)) {
                throw new Error('discord down');
              }
              if (!this.people.some((p) => p.discordId === user && p.server)) {
                throw unknownMember();
              }
              return {};
            },
          },
        }),
      },
    } as unknown as Client;
  }

  static async create(pool: pg.Pool): Promise<BanWorld> {
    const repo = await PostgresBanRepository.instance();
    await repo.deleteAllForTest();
    await pool.query('DELETE FROM member_ban_watch_state');
    return new BanWorld(repo, pool);
  }

  person(n: number, over: Partial<Person> = {}): Person {
    const person: Person = {
      meetupId: String(2000 + n),
      discordId: discordId(n),
      name: NAMES[n - 1] ?? `Filler ${n}`,
      group: false,
      pending: false,
      server: false,
      linked: false,
      rsvps: new Set(),
      ...over,
    };
    this.people.push(person);
    return person;
  }

  async ban(meetupId: string, name = ''): Promise<number> {
    const outcome = await this.repo.record({
      memberId: meetupId,
      memberName: name,
      bannedOn: null,
      notes: '',
      recordedBy: STAFF,
    });
    if (!outcome.ok) throw new Error('test ban was refused');
    return outcome.ban.id;
  }

  async lift(banId: number): Promise<void> {
    await this.repo.lift(banId, STAFF, 'test lift');
  }

  /** Adds an identity to a ban; its row id, to take it off again. */
  async list(
    banId: number,
    kind: BanIdentityKind,
    value: string,
  ): Promise<number> {
    const outcome = await this.repo.addIdentity(banId, kind, value, STAFF);
    if (!outcome.ok) throw new Error('test identity was refused');
    return outcome.identity.id;
  }

  async unlist(identityId: number): Promise<void> {
    const { rows } = await this.pool.query<{ ban_id: number }>(
      'SELECT ban_id FROM member_ban_identities WHERE id = $1',
      [identityId],
    );
    const removed = await this.repo.removeIdentity(rows[0].ban_id, identityId);
    if (removed === undefined) throw new Error('test identity was not removed');
  }

  private async step(step: Step): Promise<void> {
    const run = this.during[step];
    delete this.during[step];
    await run?.();
  }

  private readonly post = async (entry: LogEntry): Promise<boolean> => {
    const how = this.posting();
    this.posts.push({
      day: this.day,
      title: entry.title,
      line: entry.description?.split('\n')[0] ?? '',
      banId: Number(entry.fields?.[0].value.slice(1) ?? 0),
      event: entry.fields?.find(({ name }) => name === 'Event')?.value,
      landed: how !== 'fail',
      lost: how === 'lost',
    });
    return how === 'ok';
  };

  private alertDeps(): BanAlertDeps {
    return {
      ...productionBanAlertDeps(this.client),
      enabled: async () => true,
      post: this.post,
    };
  }

  private dailyDeps(): BanWatchDailyDeps {
    const real = defaultBanWatchDailyDeps(this.client);
    const alerts = this.alertDeps();
    const asMember = (p: Person): MeetupGroupMember => ({
      id: p.meetupId,
      name: p.name,
      username: null,
      memberPhoto: null,
    });
    return {
      ...real,
      enabled: alerts.enabled,
      store: async (...args) => {
        await this.step('store');
        const [hits, ...rest] = args;
        await storeBanHits(
          {
            enabled: alerts.enabled,
            storeHits: (claims) => this.repo.storeHits(claims),
          },
          hits,
          ...rest,
        );
      },
      report: (hits, signal, run) =>
        reportBanHits(alerts, hits, undefined, signal, run),
      upcomingRsvpsOf: async (ids) => {
        const known = this.people.filter((p) => ids.includes(p.meetupId));
        const failed = this.reads.rsvps === 'failed';
        await this.step('rsvps');
        return {
          rsvps: failed
            ? []
            : known
                .filter((p) => p.group)
                .flatMap((p) =>
                  [...p.rsvps].map((eventId) => ({
                    eventId,
                    memberId: p.meetupId,
                  })),
                ),
          read: failed ? [] : ids,
          failed: failed ? ids : [],
        };
      },
      goneFromGroup: async (ids) => {
        if (this.reads.byId === 'failed') throw new Error('meetup said no');
        return this.reads.byId === 'silent'
          ? []
          : ids.filter(
              (id) => !this.people.some((p) => p.meetupId === id && p.group),
            );
      },
      inServer: async (ids, signal) => {
        const answer = await real.inServer(ids, signal);
        await this.step('server');
        return answer;
      },
      linkedAccounts: async () =>
        this.people
          .filter((p) => p.linked)
          .map((p) => ({
            discordId: p.discordId,
            meetupId: p.meetupId,
          })),
      fetchPending: async () => {
        const whole = this.reads.pending === 'whole';
        const waiting = this.people
          .filter((p) => p.pending || (whole && (p.group || p.status)))
          .map(asMember);
        await this.step('pending');
        return this.reads.pending === 'failed' ? undefined : waiting;
      },
    };
  }

  /** One daily run. */
  async daily(): Promise<BanWatchDailyResult> {
    const { roster } = this.reads;
    const members = this.people
      .filter((p) => (p.group || p.status) && roster === 'ok')
      .map((p) => ({
        id: p.meetupId,
        name: p.name,
        username: null,
        memberPhoto: null,
        status: p.status === undefined ? 'ACTIVE' : p.status,
      }));
    return runBanWatchDaily(
      this.dailyDeps(),
      roster === 'failed' ? undefined : members,
    );
  }

  private liveDeps(): BanLiveDeps {
    return {
      enabled: async () => true,
      watchList: () => this.repo.watchList(),
      report: (hits) => reportBanHits(this.alertDeps(), hits),
      leftServer: (id) => this.repo.markLeft('server', [id]),
    };
  }

  private async check(source: BanLiveSource, person: Person): Promise<void> {
    await checkBanLive(this.liveDeps(), source, {
      discordId: person.discordId,
      ...(source === 'server-join'
        ? {}
        : { meetupId: person.meetupId, name: person.name }),
    });
  }

  async verify(person: Person): Promise<void> {
    await this.check('verify', person);
    person.linked = true;
  }

  /**
   * A match on a name alone, as an earlier version left it: alerted, or still
   * waiting to be. Nothing when a surer alert stands. A verify or a link
   * stored the account link as well.
   */
  async oldNameHit(
    person: Person,
    banId: number,
    source: BanHitSource,
    alerted: boolean,
  ): Promise<void> {
    const onDiscord = isDiscordSource(source);
    const claim: BanHitClaim = {
      banId,
      source,
      reason: 'name',
      ...(onDiscord
        ? { subjectKey: `d:${person.discordId}`, otherId: person.meetupId }
        : { subjectKey: `m:${person.meetupId}` }),
    };
    if (onDiscord) person.linked = true;
    await this.repo.storeHits([claim]);
    const token = alerted ? await this.repo.claimHit(claim) : undefined;
    if (token !== undefined) await this.repo.markHitPosted(claim, token);
  }

  /** Joins through the site, which checks; an invite does not. */
  async join(person: Person): Promise<void> {
    person.server = true;
    await this.check('server-join', person);
  }

  async kick(person: Person): Promise<void> {
    person.server = false;
    await noteServerLeave(this.liveDeps(), person.discordId);
  }

  /** The next day. */
  async sleep(): Promise<void> {
    this.day += 1;
    await this.pool.query(
      `UPDATE member_ban_hits
          SET first_at = first_at - interval '1 day',
              claimed_at = claimed_at - interval '1 day',
              posted_at = posted_at - interval '1 day',
              left_at = left_at - interval '1 day'`,
    );
  }

  /** The daily run of the next `days` days. */
  async days(days: number): Promise<BanWatchDailyResult[]> {
    const results: BanWatchDailyResult[] = [];
    for (let i = 0; i < days; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await this.sleep();
      // eslint-disable-next-line no-await-in-loop
      results.push(await this.daily());
    }
    return results;
  }

  /** Every alert that landed since the last look, as `title: first line`. */
  news(): string[] {
    return this.posts
      .splice(0)
      .filter((post) => post.landed)
      .map(({ title, line }) => `${title.split(':')[0]}: ${line}`);
  }
}
