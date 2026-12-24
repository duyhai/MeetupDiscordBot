import { describe, expect, it } from 'vitest';

import {
  buildBanIndex,
  matchSubject,
  namesNearMatch,
  normaliseName,
} from '../../../../src/lib/bans/watch/match.js';

const DISCORD = '111111111111111111';

describe('normaliseName', () => {
  it('lowercases, strips accents and punctuation, and splits into tokens', () => {
    expect(normaliseName('  Tést   PERSON-Jr. ')).toEqual([
      'test',
      'person',
      'jr',
    ]);
    expect(normaliseName('T. Person')).toEqual(['t', 'person']);
    expect(normaliseName('')).toEqual([]);
    expect(normaliseName(' .,- ')).toEqual([]);
  });

  it('folds compatibility forms such as full-width letters', () => {
    expect(normaliseName('Ｔｅｓｔ Person')).toEqual(['test', 'person']);
  });
});

describe('namesNearMatch', () => {
  it('matches the same tokens in any order and case', () => {
    expect(namesNearMatch('Test Person', 'person  TEST')).toBe(true);
    expect(namesNearMatch('Tést Person', 'Test Person')).toBe(true);
    expect(namesNearMatch('Al Bo', 'bo al')).toBe(true); // short, but exact
  });

  it('matches one typo in a name of two or more tokens', () => {
    expect(namesNearMatch('Test Person', 'Test Persn')).toBe(true); // deletion
    expect(namesNearMatch('Test Person', 'Test Persons')).toBe(true); // insertion
    expect(namesNearMatch('Test Person', 'Tost Person')).toBe(true); // substitution
  });

  it('does not match two typos, or an extra word', () => {
    expect(namesNearMatch('Test Person', 'Tost Persn')).toBe(false);
    expect(namesNearMatch('Test Person', 'Test Parson Jr')).toBe(false);
    expect(namesNearMatch('Test Person', 'Test Person Jr')).toBe(false);
  });

  it('does not match one typo when the name is short', () => {
    // "al bo" and "al bu" are under 8 characters joined.
    expect(namesNearMatch('Al Bo', 'Al Bu')).toBe(false);
    expect(namesNearMatch('Li Wei', 'Li Wen')).toBe(false);
  });

  it('never matches a first name alone against a full name', () => {
    expect(namesNearMatch('Test', 'Test Person')).toBe(false);
    expect(namesNearMatch('Test Person', 'Test')).toBe(false);
    expect(namesNearMatch('Samantha', 'Samantha Person')).toBe(false);
    expect(namesNearMatch('Samantha Person', 'Samantha')).toBe(false);
    // One typo away from the joined name is still one token against two.
    expect(namesNearMatch('TestPerson', 'Test Person')).toBe(false);
  });

  it('matches a single word only when it is equal and at least 6 characters', () => {
    expect(namesNearMatch('Sam', 'Sam')).toBe(false);
    expect(namesNearMatch('Maria', 'maria')).toBe(false); // 5 characters
    expect(namesNearMatch('Samantha', 'samantha')).toBe(true);
    expect(namesNearMatch('Samantha', 'Samanthe')).toBe(false); // no typos on one word
  });

  it('never matches an empty name', () => {
    expect(namesNearMatch('', 'Test Person')).toBe(false);
    expect(namesNearMatch('Test Person', '')).toBe(false);
    expect(namesNearMatch('', '')).toBe(false);
    expect(namesNearMatch(' - ', '...')).toBe(false);
  });
});

describe('matchSubject', () => {
  const index = buildBanIndex([
    {
      banId: 7,
      meetupIds: ['1001', '1002'],
      discordIds: [DISCORD],
      names: ['Test Person'],
    },
  ]);

  it('matches by Meetup id, and does not also report the name', () => {
    expect(
      matchSubject(index, { meetupId: '1002', name: 'Test Person' }),
    ).toEqual([{ banId: 7, reason: 'meetup-id' }]);
  });

  it('matches by Discord id', () => {
    expect(matchSubject(index, { discordId: DISCORD })).toEqual([
      { banId: 7, reason: 'discord-id' },
    ]);
  });

  it('reports one match per ban when both ids match', () => {
    expect(
      matchSubject(index, { meetupId: '1001', discordId: DISCORD }),
    ).toEqual([{ banId: 7, reason: 'meetup-id' }]);
  });

  it('matches by near name when no id matches', () => {
    expect(matchSubject(index, { meetupId: '9', name: 'person test' })).toEqual(
      [{ banId: 7, reason: 'name' }],
    );
  });

  it('matches nothing without a name or a known id', () => {
    expect(matchSubject(index, { meetupId: '9', name: null })).toEqual([]);
    expect(matchSubject(index, { meetupId: '9' })).toEqual([]);
    expect(matchSubject(index, { meetupId: '9', name: 'Other Human' })).toEqual(
      [],
    );
    expect(matchSubject(index, {})).toEqual([]);
  });

  it('matches nothing against an empty ban list', () => {
    const empty = buildBanIndex([]);
    expect(
      matchSubject(empty, {
        meetupId: '1001',
        discordId: DISCORD,
        name: 'Test Person',
      }),
    ).toEqual([]);
  });

  it('a common first name on a ban does not match members who share it', () => {
    const common = buildBanIndex([
      { banId: 3, meetupIds: ['1001'], discordIds: [], names: ['Test'] },
    ]);
    for (const name of ['Test Person', 'Test Human', 'Test T.', 'Test']) {
      expect(matchSubject(common, { meetupId: '9', name })).toEqual([]);
    }
  });

  it('lists id matches before name matches, one per ban', () => {
    const two = buildBanIndex([
      { banId: 1, meetupIds: ['1001'], discordIds: [], names: ['Test Person'] },
      { banId: 2, meetupIds: ['2002'], discordIds: [], names: ['Other Human'] },
      // A second ban that lists the same id as another account of its own.
      { banId: 3, meetupIds: ['3003', '2002'], discordIds: [], names: [] },
    ]);
    expect(
      matchSubject(two, { meetupId: '2002', name: 'Test Person' }),
    ).toEqual([
      { banId: 2, reason: 'meetup-id' },
      { banId: 3, reason: 'meetup-id' },
      { banId: 1, reason: 'name' },
    ]);
  });

  it('stays fast for a large roster', () => {
    const bans = Array.from({ length: 200 }, (_, i) => ({
      banId: i + 1,
      meetupIds: [String(500_000 + i)],
      discordIds: [],
      names: [`Banned Name${i}`],
    }));
    const big = buildBanIndex(bans);
    const started = Date.now();
    let hits = 0;
    for (let i = 0; i < 6000; i += 1) {
      hits += matchSubject(big, {
        meetupId: String(i + 1),
        name: `Member Number${i}`,
      }).length;
    }
    expect(hits).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
