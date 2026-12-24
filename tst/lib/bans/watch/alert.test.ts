import { describe, expect, it, vi } from 'vitest';

import { BANNED_TAB_URL } from '../../../../src/lib/bans/service.js';
import { BanHitKey } from '../../../../src/lib/bans/types.js';
import {
  BAN_ALERT_CAP,
  BanAlertDeps,
  BanHit,
  banHitEntry,
  banHitKey,
  reportBanHits,
} from '../../../../src/lib/bans/watch/alert.js';
import { LogEntry } from '../../../../src/lib/helpers/discordLogger.js';

const DISCORD = '111111111111111111';

const rosterHit = (meetupId: string, banId = 7): BanHit => ({
  match: { banId, reason: 'meetup-id' },
  source: 'roster',
  subject: { meetupId, name: 'Test Person' },
});

/** Deps over an in-memory claim set, recording what was posted. */
function fakeDeps(options: { enabled?: boolean; postOk?: boolean } = {}) {
  const claimed = new Set<string>();
  const posted: LogEntry[] = [];
  const deps: BanAlertDeps = {
    enabled: vi.fn(async () => options.enabled ?? true),
    claimHit: vi.fn(async (key: BanHitKey) => {
      const id = `${key.banId}|${key.source}|${key.subjectKey}`;
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    }),
    post: vi.fn(async (entry: LogEntry) => {
      posted.push(entry);
      return options.postOk ?? true;
    }),
  };
  return { deps, claimed, posted };
}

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
      { name: 'Open', value: BANNED_TAB_URL },
    ]);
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
      `Discord user ${DISCORD} tried to verify on Discord.`,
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
    ).toBe(
      `Discord user ${DISCORD} joined the Discord server through the site.`,
    );
  });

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

describe('reportBanHits', () => {
  it('posts nothing and claims nothing when there are no hits', async () => {
    const { deps } = fakeDeps();
    expect(await reportBanHits(deps, [])).toEqual({
      posted: 0,
      suppressed: 0,
      overCap: 0,
    });
    expect(deps.enabled).not.toHaveBeenCalled();
    expect(deps.claimHit).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('posts nothing and claims nothing when the flag is off', async () => {
    const { deps } = fakeDeps({ enabled: false });
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      posted: 0,
      suppressed: 0,
      overCap: 0,
    });
    expect(deps.claimHit).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });

  it('posts a hit once: a second identical hit and a rerun are suppressed', async () => {
    const { deps, posted } = fakeDeps();
    expect(
      await reportBanHits(deps, [rosterHit('1001'), rosterHit('1001')]),
    ).toEqual({ posted: 1, suppressed: 1, overCap: 0 });
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      posted: 0,
      suppressed: 1,
      overCap: 0,
    });
    expect(posted).toHaveLength(1);
  });

  it('alerts again for a new ban record on the same member', async () => {
    const { deps, posted } = fakeDeps();
    await reportBanHits(deps, [rosterHit('1001', 7)]);
    await reportBanHits(deps, [rosterHit('1001', 8)]);
    expect(posted).toHaveLength(2);
  });

  it('stops at the cap, posts one summary, and leaves the rest unclaimed', async () => {
    const { deps, posted, claimed } = fakeDeps();
    const hits = Array.from({ length: 12 }, (_, i) =>
      rosterHit(String(1001 + i)),
    );
    expect(await reportBanHits(deps, hits, 10)).toEqual({
      posted: 10,
      suppressed: 0,
      overCap: 2,
    });
    expect(posted).toHaveLength(11);
    expect(posted[10].title).toBe('Ban watch: more hits than usual');
    expect(posted[10].description).toContain('2');
    expect(posted[10].description).toContain(BANNED_TAB_URL);
    expect(claimed.size).toBe(10);

    // The next run: the ten are suppressed, the two left over are posted,
    // and there is no second summary.
    expect(await reportBanHits(deps, hits, 10)).toEqual({
      posted: 2,
      suppressed: 10,
      overCap: 0,
    });
    expect(posted).toHaveLength(13);
  });

  it('caps at ten by default', async () => {
    expect(BAN_ALERT_CAP).toBe(10);
    const { deps } = fakeDeps();
    const hits = Array.from({ length: 11 }, (_, i) =>
      rosterHit(String(1001 + i)),
    );
    expect((await reportBanHits(deps, hits)).overCap).toBe(1);
  });

  it('keeps the claim when the post fails, so it is not repeated daily', async () => {
    const { deps, claimed } = fakeDeps({ postOk: false });
    expect(await reportBanHits(deps, [rosterHit('1001')])).toEqual({
      posted: 0,
      suppressed: 0,
      overCap: 0,
    });
    expect(claimed.size).toBe(1);
  });

  it('skips a hit it cannot key, without posting it', async () => {
    const { deps } = fakeDeps();
    expect(
      await reportBanHits(deps, [
        {
          match: { banId: 7, reason: 'name' },
          source: 'link',
          subject: { name: 'Test Person' },
        },
      ]),
    ).toEqual({ posted: 0, suppressed: 0, overCap: 0 });
    expect(deps.post).not.toHaveBeenCalled();
  });
});
