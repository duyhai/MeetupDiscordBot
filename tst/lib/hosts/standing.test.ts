import { describe, expect, it } from 'vitest';

import {
  StandingSources,
  readStandings,
  standingLabels,
} from '../../../src/lib/hosts/standing.js';
import type { SuspensionRecord } from '../../../src/lib/repositories/types.js';

// Noon Pacific on 2027-01-05.
const NOW = new Date('2027-01-05T20:00:00Z');

const record = (memberId: string, from: string, durationDays = 30) =>
  ({
    memberId,
    suspendedAt: new Date(`${from}T00:00:00Z`),
    durationDays,
  }) as SuspensionRecord;

const sources = (
  banned: string[],
  records: SuspensionRecord[],
  now = NOW,
): StandingSources => ({
  bans: async () => ({
    bannedAmong: async ({ meetupIds, discordIds }) => ({
      meetupIds: meetupIds.filter((id) => banned.includes(id)),
      discordIds: discordIds.filter((id) => banned.includes(id)),
    }),
  }),
  suspensions: async () => ({ listByMemberIds: async () => records }),
  now: () => now,
});

const DISCORD = '111111111111111111';
const by = (meetupMemberId: string, discordUserId: string | null = null) => ({
  meetupMemberId,
  discordUserId,
});

describe('readStandings', () => {
  it('knows the banned, the suspended and everyone else', async () => {
    const standings = await readStandings(
      sources(
        ['1', '4'],
        [record('2', '2026-12-14'), record('4', '2027-01-01')],
      ),
      ['1', '2', '3', '4', '1'].map((id) => by(id)),
    );
    expect(standings).toEqual([
      { banned: true },
      { banned: false, suspendedUntil: '2027-01-12' },
      { banned: false },
      { banned: true, suspendedUntil: '2027-01-30' },
      { banned: true },
    ]);
  });

  it('asks about the Discord account on a request too, for that request only', async () => {
    expect(
      await readStandings(sources([DISCORD], []), [
        by('2', DISCORD),
        by('2'),
        by('3', '222222222222222222'),
      ]),
    ).toEqual([{ banned: true }, { banned: false }, { banned: false }]);
  });

  it('counts the last day in full, Pacific time, and nothing after it', async () => {
    // The last day is Jan 5: still on at 11 PM Pacific, over an hour later.
    const until5 = [record('2', '2026-12-07')];
    const at = async (now: string) =>
      (await readStandings(sources([], until5, new Date(now)), [by('2')]))[0];
    expect(await at('2027-01-06T07:00:00Z')).toEqual({
      banned: false,
      suspendedUntil: '2027-01-05',
    });
    expect(await at('2027-01-06T08:00:00Z')).toEqual({ banned: false });
  });

  it('gives the last day of several suspensions', async () => {
    const both = [record('2', '2027-01-01', 60), record('2', '2026-12-20')];
    expect(
      (await readStandings(sources([], both), [by('2')]))[0],
    ).toMatchObject({ suspendedUntil: '2027-03-01' });
  });

  it('rejects when either cannot be read, never "fine"', async () => {
    const down = async () => Promise.reject(new Error('down'));
    await expect(
      readStandings({ ...sources([], []), bans: down }, [by('1')]),
    ).rejects.toThrow('down');
    await expect(
      readStandings({ ...sources([], []), suspensions: down }, [by('1')]),
    ).rejects.toThrow('down');
  });
});

describe('standingLabels', () => {
  it('says what it is, and nothing for someone with neither', () => {
    expect(standingLabels({ banned: false })).toEqual([]);
    expect(standingLabels({ banned: true })).toEqual(['Banned']);
    expect(
      standingLabels({ banned: true, suspendedUntil: '2027-01-12' }),
    ).toEqual(['Banned', 'Suspended until Jan 12, 2027']);
  });
});
