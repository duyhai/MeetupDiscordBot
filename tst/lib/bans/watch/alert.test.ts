import { afterEach, describe, expect, it, vi } from 'vitest';

import Configuration from '../../../../src/configuration.js';
import { BANNED_TAB_URL } from '../../../../src/lib/bans/service.js';
import {
  BAN_ALERT_CAP,
  BAN_MARK_TRIES,
  BanHit,
  banHitClaim,
  banHitEntry,
  banHitFromClaim,
  banHitKey,
  reportBanHits,
  storeBanHits,
} from '../../../../src/lib/bans/watch/alert.js';
import { LogEntry } from '../../../../src/lib/helpers/discordLogger.js';
import { fakeAlertDeps, fakeHitStore } from './fakeHitStore.js';

const DISCORD = '111111111111111111';

const BAN_LINK =
  '[Ban record #7](https://1.5genasians.org/dashboard/bans?ban=7)';
const MEETUP_LINK = '[Meetup profile](https://www.meetup.com/members/1001/)';
const DISCORD_LINK = `[Discord profile](https://discord.com/users/${DISCORD})`;
const EVENT_LINK = `[Meetup event](https://www.meetup.com/${Configuration.meetup.groupUrlName}/events/501/)`;

/** What the alert offers to open, line by line. */
const linksIn = (entry: LogEntry): string[] =>
  entry.fields?.find((field) => field.name === 'Open')?.value.split('\n') ?? [];

const NONE = { posted: 0, suppressed: 0, overCap: 0, failed: 0, stopped: 0 };
const LEASE_MS = 11 * 60_000;

const nameHit = (meetupId: string, banId = 7): BanHit => ({
  match: { banId, reason: 'name' },
  source: 'roster',
  subject: { meetupId },
});

const rosterHit = (meetupId: string, banId = 7): BanHit => ({
  match: { banId, reason: 'meetup-id' },
  source: 'roster',
  subject: { meetupId, name: 'Test Person' },
});

const textOf = (entry: LogEntry): string =>
  [
    entry.title,
    entry.description ?? '',
    ...(entry.fields ?? []).flatMap((f) => [f.name, f.value]),
  ].join('\n');

describe('banHitEntry', () => {
  it('marks an id match urgent and says what was seen', () => {
    const entry = banHitEntry(rosterHit('1001'));
    expect(entry.title).toBe('URGENT: possible banned member');
    expect(entry.description).toBe(
      'Meetup member 1001 is in the Meetup group.\n' +
        'The bot has taken no action. A person decides.',
    );
    expect(entry.fields).toEqual([
      { name: 'Ban record', value: '#7', inline: true },
      { name: 'Matched on', value: 'Meetup id', inline: true },
      { name: 'Open', value: `${BAN_LINK}\n${MEETUP_LINK}` },
    ]);
  });

  it('a picture match asks a person to compare, and says it may be a common picture', () => {
    const entry = banHitEntry({
      match: { banId: 7, reason: 'picture' },
      source: 'picture',
      subject: { meetupId: '1009' },
    });
    expect(entry.title).toBe('Check: looks like the picture on ban record 7');
    expect(entry.description).toContain(
      'Meetup member 1009 is in the Meetup group.',
    );
    expect(entry.description).toContain(
      'looks like the same picture as the photo on ban record 7. ' +
        'Please compare them yourself.',
    );
    expect(entry.description).toContain('may just be a common one');
    expect(textOf(entry)).not.toMatch(/\bis the same picture/);
    expect(entry.fields).toContainEqual({
      name: 'Matched on',
      value: 'Profile picture',
      inline: true,
    });
    expect(textOf(entry)).not.toMatch(/URGENT|likely|second account/i);
  });

  it('uses the check title for a name match', () => {
    const entry = banHitEntry({
      match: { banId: 7, reason: 'name' },
      source: 'pending',
      subject: { meetupId: '1009', name: 'Test Person' },
    });
    expect(entry.title).toBe('Check: name close to a ban record');
    expect(entry.description).toContain(
      'Meetup member 1009 has asked to join the Meetup group.',
    );
    expect(entry.fields).toContainEqual({
      name: 'Matched on',
      value: 'Name',
      inline: true,
    });
  });

  it('says on a name match that it is most likely someone else', () => {
    const entry = banHitEntry(nameHit('1009'));
    expect(entry.description).toBe(
      'Meetup member 1009 is in the Meetup group.\n' +
        'Many members share a name: this is most likely a different person. ' +
        'Compare with the ban record first.\n' +
        'The bot has taken no action. A person decides.',
    );
    expect(banHitEntry(rosterHit('1001')).description).not.toContain(
      'different person',
    );
  });

  it('has one line per source', () => {
    const line = (hit: BanHit) => banHitEntry(hit).description?.split('\n')[0];
    const match = { banId: 7, reason: 'meetup-id' } as const;
    const subject = { meetupId: '1001', discordId: DISCORD };
    expect(
      line({
        match,
        source: 'rsvp',
        subject: { meetupId: '1001' },
        eventId: '501',
      }),
    ).toBe('Meetup member 1001 has an RSVP for an upcoming event.');
    expect(line({ match, source: 'verify', subject })).toBe(
      `Discord user ${DISCORD} tried to verify with a Meetup account.`,
    );
    expect(line({ match, source: 'link', subject })).toBe(
      `Discord user ${DISCORD} linked a Meetup account.`,
    );
    expect(
      line({
        match: { banId: 7, reason: 'discord-id' },
        source: 'server-join',
        subject: { discordId: DISCORD },
      }),
    ).toBe(`Discord user ${DISCORD} is in the Discord server.`);
  });

  it('a hit only known from before is told as past, with the day', () => {
    const seenAt = new Date('2026-12-21T23:59:59Z');
    const match = { banId: 7, reason: 'meetup-id' } as const;
    const subject = { meetupId: '1001', discordId: DISCORD };
    const text = (hit: BanHit) => banHitEntry({ ...hit, seenAt }).description;
    const DAY = 'on 21 December 2026 (UTC).';
    const HELD = 'This alert was held back until now.';
    const OPEN = 'The bot could not check whether it is still so.';
    const ACTION = 'The bot has taken no action. A person decides.';
    expect(text(rosterHit('1001'))).toBe(
      `Meetup member 1001 was in the Meetup group ${DAY}\n${HELD} ${OPEN}\n${ACTION}`,
    );
    expect(text({ match, source: 'rsvp', subject })).toContain(
      `Meetup member 1001 had an RSVP for an upcoming event ${DAY}\n${HELD} ${OPEN}`,
    );
    expect(text({ match, source: 'pending', subject })).toContain(
      `Meetup member 1001 had asked to join the Meetup group ${DAY}\n${HELD} ${OPEN}`,
    );
    expect(text({ match, source: 'server-join', subject })).toContain(
      `Discord user ${DISCORD} was in the Discord server ${DAY}\n${HELD} ${OPEN}`,
    );
    // A verify happened: there is nothing about it that can have ended.
    expect(text({ match, source: 'verify', subject })).toBe(
      `Discord user ${DISCORD} tried to verify with a Meetup account ${DAY}\n${HELD}\n${ACTION}`,
    );
    expect(text({ match, source: 'link', subject })).toBe(
      `Discord user ${DISCORD} linked a Meetup account ${DAY}\n${HELD}\n${ACTION}`,
    );
  });

  it.each([
    '@everyone',
    '<@111111111111111111>',
    '501 Test Person',
    '501\n@here',
    '[x](https://x.invalid)',
    '../501',
    '',
    '5'.repeat(65),
  ])(
    'an event id that is not one (%j) is neither shown nor stored',
    (eventId) => {
      const hit: BanHit = {
        match: { banId: 7, reason: 'meetup-id' },
        source: 'rsvp',
        subject: { meetupId: '1001' },
        eventId,
      };
      const { fields, description } = banHitEntry(hit);
      expect(fields?.map((field) => field.name)).toEqual([
        'Ban record',
        'Matched on',
        'Open',
      ]);
      expect(description).toBe(
        banHitEntry({ ...hit, eventId: '501' }).description,
      );
      expect(banHitClaim(hit)?.subjectKey).toBe('m:1001');
    },
  );

  it('carries the event id for an RSVP and the other id when it has both', () => {
    const rsvp = banHitEntry({
      match: { banId: 7, reason: 'meetup-id' },
      source: 'rsvp',
      subject: { meetupId: '1001' },
      eventId: '501',
    });
    expect(rsvp.fields).toContainEqual({
      name: 'Event',
      value: '501',
      inline: true,
    });
    const verify = banHitEntry({
      match: { banId: 7, reason: 'meetup-id' },
      source: 'verify',
      subject: { meetupId: '1001', discordId: DISCORD },
    });
    expect(verify.fields).toContainEqual({
      name: 'Meetup id',
      value: '1001',
      inline: true,
    });
  });

  it('links the ban, and each profile and event whose id is known', () => {
    const match = { banId: 7, reason: 'meetup-id' } as const;
    const both = { meetupId: '1001', discordId: DISCORD };
    const links = (hit: BanHit) => linksIn(banHitEntry(hit));
    expect(links({ match, source: 'roster', subject: both })).toEqual([
      BAN_LINK,
      MEETUP_LINK,
      DISCORD_LINK,
    ]);
    expect(
      links({ match, source: 'server-join', subject: { discordId: DISCORD } }),
    ).toEqual([BAN_LINK, DISCORD_LINK]);
    expect(
      links({
        match,
        source: 'rsvp',
        subject: { meetupId: '1001' },
        eventId: '501',
      }),
    ).toEqual([BAN_LINK, MEETUP_LINK, EVENT_LINK]);
    expect(
      links({
        match: { banId: 7, reason: 'picture' },
        source: 'picture',
        subject: { meetupId: '1001' },
      }),
    ).toEqual([BAN_LINK, MEETUP_LINK]);
  });

  it('an alert that was stored and is posted later has the same links', () => {
    const hit: BanHit = {
      match: { banId: 7, reason: 'name' },
      source: 'rsvp',
      subject: { meetupId: '1001', discordId: DISCORD },
      eventId: '501',
    };
    const claim = banHitClaim(hit, new Date('2026-12-21T18:00:00Z'));
    expect(linksIn(banHitEntry(banHitFromClaim(claim)))).toEqual([
      BAN_LINK,
      MEETUP_LINK,
      DISCORD_LINK,
      EVENT_LINK,
    ]);
  });

  it('puts nothing but digits into a link', () => {
    const entry = banHitEntry({
      match: { banId: 7, reason: 'meetup-id' },
      source: 'rsvp',
      subject: {
        meetupId: '1001/../x)[y](https://x.invalid',
        discordId: `${DISCORD}?x`,
      },
      eventId: 'abc_501',
    });
    expect(linksIn(entry)).toEqual([BAN_LINK]);
    // Not a number a ban can have: the plain list instead.
    const odd = banHitEntry(rosterHit('1001', Number.NaN));
    expect(linksIn(odd)[0]).toBe(`[Ban list](${BANNED_TAB_URL})`);
  });

  it('never mentions anyone and never carries a name', () => {
    for (const source of [
      'roster',
      'rsvp',
      'pending',
      'verify',
      'link',
      'server-join',
    ] as const) {
      for (const reason of ['meetup-id', 'discord-id', 'name'] as const) {
        const text = textOf(
          banHitEntry({
            match: { banId: 7, reason },
            source,
            subject: {
              meetupId: '1001',
              discordId: DISCORD,
              name: 'Test Person',
            },
            eventId: '501',
          }),
        );
        expect(text).not.toMatch(/Test|Person/);
        expect(text).not.toMatch(/<@|@everyone|@here/);
        expect(text).toContain(
          'The bot has taken no action. A person decides.',
        );
      }
    }
  });
});

describe('banHitKey', () => {
  it('keys a hit on the id that names the subject', () => {
    expect(banHitKey(rosterHit('1001'))).toEqual({
      banId: 7,
      source: 'roster',
      subjectKey: 'm:1001',
    });
    expect(
      banHitKey({
        match: { banId: 7, reason: 'discord-id' },
        source: 'server-join',
        subject: { discordId: DISCORD },
      }),
    ).toEqual({ banId: 7, source: 'server-join', subjectKey: `d:${DISCORD}` });
    expect(
      banHitKey({
        match: { banId: 7, reason: 'meetup-id' },
        source: 'rsvp',
        subject: { meetupId: '1001' },
        eventId: '501',
      }),
    ).toEqual({ banId: 7, source: 'rsvp', subjectKey: 'm:1001:e:501' });
  });

  it('has no key for a subject without a usable id', () => {
    expect(
      banHitKey({
        match: { banId: 7, reason: 'name' },
        source: 'link',
        subject: { meetupId: 'not-digits', name: 'Test Person' },
      }),
    ).toBeUndefined();
  });
});

describe('banHitClaim and banHitFromClaim', () => {
  it('stores ids only, and writes the same alert again from what is stored', () => {
    const hits: BanHit[] = [
      rosterHit('1001'),
      nameHit('1009'),
      {
        match: { banId: 7, reason: 'meetup-id' },
        source: 'verify',
        subject: { meetupId: '1001', discordId: DISCORD, name: 'Test Person' },
      },
      {
        match: { banId: 7, reason: 'discord-id' },
        source: 'roster',
        subject: { meetupId: '1001', discordId: DISCORD },
      },
      {
        match: { banId: 7, reason: 'meetup-id' },
        source: 'rsvp',
        subject: { meetupId: '1001' },
        eventId: '501',
      },
    ];
    for (const hit of hits) {
      const claim = banHitClaim(hit);
      expect(claim).toBeDefined();
      expect(JSON.stringify(claim)).not.toMatch(/Test|Person/);
      expect(banHitEntry(banHitFromClaim(claim))).toEqual(banHitEntry(hit));
      expect(banHitClaim(banHitFromClaim(claim))).toEqual(claim);
    }
    expect(banHitClaim(hits[2])).toEqual({
      banId: 7,
      source: 'verify',
      subjectKey: `d:${DISCORD}`,
      reason: 'meetup-id',
      otherId: '1001',
    });
  });
});

describe('storeBanHits', () => {
  it('stores ids only, and nothing at all when the flag is off', async () => {
    const storeHits = vi.fn(async () => undefined);
    const hits = [rosterHit('1001'), rosterHit('not an id')];
    await storeBanHits({ enabled: async () => false, storeHits }, hits);
    expect(storeHits).not.toHaveBeenCalled();
    await storeBanHits({ enabled: async () => true, storeHits }, hits);
    expect(storeHits).toHaveBeenCalledExactlyOnceWith([
      {
        banId: 7,
        source: 'roster',
        subjectKey: 'm:1001',
        reason: 'meetup-id',
      },
    ]);
  });
});

describe('reportBanHits', () => {
  it('posts nothing and claims nothing when there are no hits', async () => {
    const { deps } = fakeAlertDeps();
    expect(await reportBanHits(deps, [])).toEqual(NONE);
    expect(deps.enabled).not.toHaveBeenCalled();
    expect(deps.claimHit).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('reads, posts and claims nothing when the flag is off', async () => {
    const { deps } = fakeAlertDeps({ enabled: false });
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual(NONE);
    expect(deps.posted).not.toHaveBeenCalled();
    expect(deps.claimHit).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('posts a hit once: a second identical hit and a rerun are suppressed', async () => {
    const { deps, posted } = fakeAlertDeps();
    expect(
      await reportBanHits(deps, [rosterHit('1001'), rosterHit('1001')]),
    ).toEqual({ ...NONE, posted: 1, suppressed: 1 });
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      suppressed: 1,
    });
    expect(posted).toHaveLength(1);
  });

  it('alerts again for a new ban record on the same member', async () => {
    const { deps, posted } = fakeAlertDeps();
    await reportBanHits(deps, [rosterHit('1001', 7)]);
    await reportBanHits(deps, [rosterHit('1001', 8)]);
    expect(posted).toHaveLength(2);
  });

  it('over the cap, picture matches have a summary of their own, with the same caution', async () => {
    const { deps, posted } = fakeAlertDeps();
    const hits = Array.from({ length: 12 }, (_, i): BanHit => ({
      match: { banId: 7 + i, reason: 'picture' },
      source: 'picture',
      subject: { meetupId: '1009' },
    }));
    expect(await reportBanHits(deps, hits)).toMatchObject({
      posted: 10,
      overCap: 2,
    });
    const summary = posted[10];
    expect(summary.title).toBe('Picture check: more look-alikes than usual');
    expect(summary.description).toContain('2 more');
    expect(summary.description).toContain(
      'Each may just be a common one that many people use, and it does not ' +
        'say who they are.',
    );
    expect(summary.description).toContain(BANNED_TAB_URL);
    expect(textOf(summary)).not.toMatch(/ban watch/i);
  });

  it('stops at the cap, posts one summary, and leaves the rest unclaimed', async () => {
    const { deps, posted, store } = fakeAlertDeps();
    const hits = Array.from({ length: 12 }, (_, i) =>
      rosterHit(String(1001 + i)),
    );
    expect(await reportBanHits(deps, hits, 10)).toEqual({
      ...NONE,
      posted: 10,
      overCap: 2,
    });
    expect(posted).toHaveLength(11);
    expect(posted[10].title).toBe('Ban watch: more hits than usual');
    expect(posted[10].description).toContain('2 more');
    expect(posted[10].description).toContain(BANNED_TAB_URL);
    expect(store.rows.size).toBe(10);

    // The next run: the ten are suppressed, the two left over are posted,
    // and there is no second summary.
    expect(await reportBanHits(deps, hits, 10)).toEqual({
      ...NONE,
      posted: 2,
      suppressed: 10,
    });
    expect(posted).toHaveLength(13);
  });

  it('counts in the summary only hits that were never alerted', async () => {
    const { deps, posted } = fakeAlertDeps();
    const old = Array.from({ length: 5 }, (_, i) =>
      rosterHit(String(2001 + i)),
    );
    await reportBanHits(deps, old, 10);
    posted.length = 0;
    // Three already alerted sit past the cap, behind eleven new ones.
    const fresh = Array.from({ length: 11 }, (_, i) =>
      rosterHit(String(1001 + i)),
    );
    expect(
      await reportBanHits(deps, [...fresh, ...old.slice(0, 3)], 10),
    ).toEqual({ ...NONE, posted: 10, suppressed: 3, overCap: 1 });
    expect(posted[10].description).toContain('1 more');
  });

  it('caps at ten by default', async () => {
    expect(BAN_ALERT_CAP).toBe(10);
    const { deps } = fakeAlertDeps();
    const hits = Array.from({ length: 11 }, (_, i) =>
      rosterHit(String(1001 + i)),
    );
    expect((await reportBanHits(deps, hits)).overCap).toBe(1);
  });

  it('a post that fails once is posted exactly once by the next healthy run', async () => {
    const { deps, posted, state } = fakeAlertDeps({ postOk: false });
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      failed: 1,
    });
    expect(posted).toHaveLength(0);

    state.postOk = true;
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      posted: 1,
    });
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      suppressed: 1,
    });
    expect(posted).toHaveLength(1);
  });

  it('a post that throws is treated as a failed post', async () => {
    const { deps, store } = fakeAlertDeps();
    deps.post = async () => {
      throw new Error('discord down');
    };
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      failed: 1,
    });
    expect(store.postedCount()).toBe(0);
    expect(await store.unposted()).toHaveLength(1);
  });

  it('a run that died between claim and post is retried after the lease', async () => {
    const { deps, posted, store } = fakeAlertDeps();
    // Another process claimed and never posted.
    await store.claimHit(banHitClaim(rosterHit('1001')));
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      suppressed: 1,
    });
    expect(posted).toHaveLength(0);
    store.advance(LEASE_MS);
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      posted: 1,
    });
    expect(posted).toHaveLength(1);
  });

  it('two processes reporting the same hit at once post it once', async () => {
    const store = fakeHitStore();
    const a = fakeAlertDeps({ store });
    const b = fakeAlertDeps({ store });
    const [first, second] = await Promise.all([
      reportBanHits(a.deps, [rosterHit('1001')]),
      reportBanHits(b.deps, [rosterHit('1001')]),
    ]);
    expect(first.posted + second.posted).toBe(1);
    expect(a.posted.length + b.posted.length).toBe(1);
  });

  it('a slow poster does not undo the run that took its claim over', async () => {
    const store = fakeHitStore();
    const slow = fakeAlertDeps({ store });
    const taker = fakeAlertDeps({ store });
    // The slow run's post takes longer than the lease and then fails;
    // meanwhile the taker claims and posts.
    slow.deps.post = async () => {
      store.advance(LEASE_MS);
      await reportBanHits(taker.deps, [rosterHit('1001')]);
      return false;
    };
    await reportBanHits(slow.deps, [rosterHit('1001')]);
    expect(taker.posted).toHaveLength(1);
    expect(store.postedCount()).toBe(1);
    // Nothing is left to post again.
    store.advance(LEASE_MS);
    expect(await store.unposted()).toEqual([]);
    expect(await reportBanHits(taker.deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      suppressed: 1,
    });
  });

  it('one claim that throws does not stop the rest of the batch', async () => {
    const { deps, posted, store } = fakeAlertDeps();
    const real = store.claimHit;
    deps.claimHit = async (claim) => {
      if (claim.subjectKey === 'm:1002') throw new Error('db hiccup');
      return real(claim);
    };
    expect(
      await reportBanHits(deps, [
        rosterHit('1001'),
        rosterHit('1002'),
        rosterHit('1003'),
      ]),
    ).toEqual({ ...NONE, posted: 2, failed: 1 });
    expect(posted).toHaveLength(2);
  });

  it('posts nothing once it is cancelled, and nothing more after a cancel mid-batch', async () => {
    const before = new AbortController();
    before.abort();
    const first = fakeAlertDeps();
    expect(
      await reportBanHits(
        first.deps,
        [rosterHit('1001'), rosterHit('1002')],
        10,
        before.signal,
      ),
    ).toEqual({ ...NONE, stopped: 2 });
    expect(first.deps.claimHit).not.toHaveBeenCalled();
    expect(first.deps.post).not.toHaveBeenCalled();

    const during = new AbortController();
    const second = fakeAlertDeps({
      postOk: () => {
        during.abort();
        return true;
      },
    });
    const hits = Array.from({ length: 12 }, (_, i) =>
      rosterHit(String(1001 + i)),
    );
    expect(await reportBanHits(second.deps, hits, 10, during.signal)).toEqual({
      ...NONE,
      posted: 1,
      stopped: 11,
    });
    // No summary either.
    expect(second.posted).toHaveLength(1);
  });

  it('a cancel between the claim and the post posts nothing and frees the claim', async () => {
    const cancel = new AbortController();
    const { deps, store } = fakeAlertDeps();
    deps.claimHit = async (claim) => {
      const token = await store.claimHit(claim);
      cancel.abort();
      return token;
    };
    expect(
      await reportBanHits(
        deps,
        [rosterHit('1001'), rosterHit('1002')],
        10,
        cancel.signal,
      ),
    ).toEqual({ ...NONE, stopped: 2 });
    expect(deps.post).not.toHaveBeenCalled();
    // The next run may take it at once, and posts it.
    const next = fakeAlertDeps({ store });
    expect(await reportBanHits(next.deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      posted: 1,
    });
  });

  describe('when the alert landed but marking it posted fails', () => {
    afterEach(() => vi.useRealTimers());

    it('tries the mark again, so it is never posted a second time', async () => {
      vi.useFakeTimers();
      const { deps, store, posted } = fakeAlertDeps();
      let failures = 2;
      const markPosted = vi.fn(
        async (...args: Parameters<typeof store.markPosted>) => {
          if (failures > 0) {
            failures -= 1;
            throw new Error('db hiccup');
          }
          await store.markPosted(...args);
        },
      );
      deps.markPosted = markPosted;
      const run = reportBanHits(deps, [rosterHit('1001')]);
      await vi.runAllTimersAsync();
      expect(await run).toEqual({ ...NONE, posted: 1 });
      expect(markPosted).toHaveBeenCalledTimes(3);
      expect(store.postedCount()).toBe(1);
      store.advance(LEASE_MS);
      await reportBanHits(deps, [rosterHit('1001')]);
      expect(posted).toHaveLength(1);
    });

    it('gives up after a few tries, and never releases what was posted', async () => {
      vi.useFakeTimers();
      const { deps } = fakeAlertDeps();
      const markPosted = vi.fn(async () => {
        throw new Error('db down');
      });
      deps.markPosted = markPosted;
      const run = reportBanHits(deps, [rosterHit('1001')]);
      await vi.runAllTimersAsync();
      expect(await run).toEqual({ ...NONE, posted: 1 });
      expect(markPosted).toHaveBeenCalledTimes(BAN_MARK_TRIES);
      expect(deps.release).not.toHaveBeenCalled();
    });
  });

  it("puts id matches first and one RSVP each before anyone's second", async () => {
    const { deps, posted } = fakeAlertDeps();
    const rsvp = (meetupId: string, eventId: string): BanHit => ({
      match: { banId: 7, reason: 'meetup-id' },
      source: 'rsvp',
      subject: { meetupId },
      eventId,
    });
    const counts = await reportBanHits(deps, [
      nameHit('2001'),
      ...['501', '502', '503', '504'].map((id) => rsvp('1001', id)),
      rsvp('1002', '501'),
      rosterHit('1003'),
    ]);
    expect(
      posted.map((entry) => /member (\d+)/.exec(entry.description ?? '')?.[1]),
    ).toEqual(['1003', '1001', '1002', '1001', '1001', '2001', undefined]);
    expect(counts).toEqual({ ...NONE, posted: 6, overCap: 1 });
  });

  describe('a name alert first, then an id match', () => {
    const verify = (
      reason: 'name' | 'meetup-id' | 'discord-id',
      source: 'verify' | 'link' | 'server-join' = 'verify',
    ): BanHit => ({
      source,
      match: { banId: 7, reason },
      subject: { discordId: DISCORD, meetupId: '3003' },
    });

    it.each(['verify', 'link', 'server-join'] as const)(
      'the id match gets through at %s, once, and no name after it',
      async (source) => {
        const { deps, posted } = fakeAlertDeps();
        await reportBanHits(deps, [verify('name')]);
        await reportBanHits(deps, [verify('discord-id', source)]);
        await reportBanHits(deps, [verify('meetup-id')]);
        await reportBanHits(deps, [verify('name', source)]);
        await reportBanHits(deps, [verify('name')]);
        expect(posted.map((entry) => entry.title)).toEqual([
          'Check: name close to a ban record',
          'URGENT: possible banned member',
        ]);
      },
    );

    it('both in one batch is one alert, the id match', async () => {
      const { deps, posted } = fakeAlertDeps();
      await reportBanHits(deps, [verify('name'), verify('meetup-id', 'link')]);
      expect(posted.map((entry) => entry.title)).toEqual([
        'URGENT: possible banned member',
      ]);
    });
  });

  describe('one Discord account seen in different places', () => {
    const seen = (
      source: 'verify' | 'link' | 'server-join',
      banId = 7,
      discordId = DISCORD,
    ): BanHit => ({
      source,
      match: { banId, reason: 'discord-id' },
      subject: {
        discordId,
        ...(source === 'server-join' ? {} : { meetupId: '3003' }),
      },
    });

    it.each([
      ['server-join', 'verify'],
      ['verify', 'server-join'],
      ['link', 'server-join'],
      ['verify', 'link'],
    ] as const)('%s one day, %s the next: one alert', async (first, then) => {
      const { deps, posted } = fakeAlertDeps();
      await reportBanHits(deps, [seen(first)]);
      expect(await reportBanHits(deps, [seen(then)])).toEqual({
        ...NONE,
        suppressed: 1,
      });
      expect(posted).toHaveLength(1);
    });

    it('both in one batch is one alert, and counts once past the cap', async () => {
      const { deps, posted } = fakeAlertDeps();
      const both = [seen('server-join'), seen('verify')];
      expect(await reportBanHits(deps, both, 0)).toMatchObject({ overCap: 1 });
      posted.length = 0;
      expect(await reportBanHits(deps, both)).toEqual({
        ...NONE,
        posted: 1,
        suppressed: 1,
      });
      expect(posted).toHaveLength(1);
    });

    it('two processes seeing them in different places at once post one alert', async () => {
      const store = fakeHitStore();
      const a = fakeAlertDeps({ store });
      const b = fakeAlertDeps({ store });
      await Promise.all([
        reportBanHits(a.deps, [seen('server-join')]),
        reportBanHits(b.deps, [seen('verify')]),
      ]);
      expect(a.posted.length + b.posted.length).toBe(1);
    });

    it('a post that failed in one place is posted from the other, once', async () => {
      const { deps, posted, state, store } = fakeAlertDeps({ postOk: false });
      await reportBanHits(deps, [seen('server-join')]);
      state.postOk = true;
      await reportBanHits(deps, [seen('verify')]);
      expect(posted).toHaveLength(1);
      // The first sighting is not left behind to be offered every day.
      expect(await store.unposted()).toEqual([]);
    });

    it('another ban record or another account still alerts', async () => {
      const { deps, posted } = fakeAlertDeps();
      await reportBanHits(deps, [seen('server-join')]);
      await reportBanHits(deps, [seen('verify', 8)]);
      await reportBanHits(deps, [seen('verify', 7, '222222222222222222')]);
      expect(posted).toHaveLength(3);
    });

    it('being in the Meetup group and then verifying are two different alerts', async () => {
      const { deps, posted } = fakeAlertDeps();
      await reportBanHits(deps, [rosterHit('3003')]);
      await reportBanHits(deps, [seen('verify')]);
      expect(posted).toHaveLength(2);
    });
  });

  it('a return whose post failed is offered again, although an older sighting was never posted', async () => {
    const { deps, store, state } = fakeAlertDeps({ postOk: false });
    const seen = (source: 'verify' | 'server-join'): BanHit => ({
      match: { banId: 7, reason: 'discord-id' },
      source,
      subject: { discordId: DISCORD },
    });
    await reportBanHits(deps, [seen('server-join')]);
    state.postOk = true;
    await reportBanHits(deps, [seen('verify')]);
    await store.markLeft('server', [DISCORD]);
    expect(await store.unposted()).toEqual([]);
    state.postOk = false;
    await reportBanHits(deps, [seen('server-join')]);
    expect(await store.unposted()).toHaveLength(1);
  });

  it('still posts when the read of what was already posted fails', async () => {
    const { deps, posted } = fakeAlertDeps();
    deps.posted = async () => {
      throw new Error('db down');
    };
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      ...NONE,
      posted: 1,
    });
    expect(posted).toHaveLength(1);
  });

  it('skips a hit it cannot key, without posting it', async () => {
    const { deps } = fakeAlertDeps();
    expect(
      await reportBanHits(deps, [
        {
          match: { banId: 7, reason: 'name' },
          source: 'link',
          subject: { name: 'Test Person' },
        },
      ]),
    ).toEqual(NONE);
    expect(deps.post).not.toHaveBeenCalled();
  });
});
