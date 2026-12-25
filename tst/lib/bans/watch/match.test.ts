import { describe, expect, it } from 'vitest';

import {
  buildBanAlertIndex,
  isCommonName,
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

  it('matches one typo in a long word when every other word is equal', () => {
    expect(namesNearMatch('Test Samantha', 'Test Samanta')).toBe(true); // deletion
    expect(namesNearMatch('Test Samantha', 'Test Samanthaa')).toBe(true); // insertion
    expect(namesNearMatch('Test Samantha', 'Test Samanthe')).toBe(true); // substitution
    expect(namesNearMatch('Samantha Test', 'Test Samanthe')).toBe(true); // any order
    expect(namesNearMatch('Sample Jessica', 'Sample Jessika')).toBe(true); // 7 letters
  });

  it('does not match two typos, or an extra word', () => {
    expect(namesNearMatch('Test Samantha', 'Tost Samanthe')).toBe(false);
    expect(namesNearMatch('Test Samantha', 'Test Samanthe Jr')).toBe(false);
    expect(namesNearMatch('Test Person', 'Test Person Jr')).toBe(false);
    expect(namesNearMatch('Test Samantha', 'Test Semanthe')).toBe(false);
  });

  it('does not match a typo in a short word', () => {
    expect(namesNearMatch('Al Bo', 'Al Bu')).toBe(false);
    expect(namesNearMatch('Li Wei', 'Li Wen')).toBe(false);
    expect(namesNearMatch('Test Person', 'Test Persn')).toBe(false); // 6 and 5
    expect(namesNearMatch('Test Maria', 'Test Marie')).toBe(false);
  });

  it('does not match a typo outside the longest word', () => {
    // The differing word is long enough, but a longer one sits beside it.
    expect(namesNearMatch('Jessica Samplename', 'Jessika Samplename')).toBe(
      false,
    );
    expect(namesNearMatch('Test Person', 'Tost Person')).toBe(false);
  });

  // Many members share a family name and have short given names one letter
  // apart. None of these may match, whatever the family name's length.
  it.each([
    ['Sample Minh', 'Sample Linh'],
    ['Sample Lan', 'Sample Lam'],
    ['Sample An', 'Sample Anh'],
    ['Ab Minh', 'Ab Linh'],
    ['Ab Lan', 'Ab Lam'],
    ['Ab An', 'Ab Anh'],
    ['Minh Sample', 'Linh Sample'],
    ['Sample Thi Minh', 'Sample Thi Linh'],
    ['Abcd Thanh', 'Abcd Thang'],
  ])('does not match %s with %s', (a, b) => {
    expect(namesNearMatch(a, b)).toBe(false);
    expect(namesNearMatch(b, a)).toBe(false);
  });

  it('never matches when only the initials differ or are missing', () => {
    expect(namesNearMatch('Sample N.', 'Sample M.')).toBe(false);
    expect(namesNearMatch('Samantha N.', 'Samantha M.')).toBe(false);
    expect(namesNearMatch('Samantha N.', 'Samantha')).toBe(false);
    expect(namesNearMatch('Minh N.', 'Minh')).toBe(false);
    expect(namesNearMatch('T. P.', 'T. B.')).toBe(false);
  });

  // The very same display name is always worth a look, whatever its length,
  // its number of words or its script.
  it.each([
    ['Minh N.', 'Minh N.'],
    ['Minh N.', 'minh n'],
    ['Samantha N.', 'samantha n'],
    ['Test Person J.', 'J Person Test'],
    ['Sam', 'Sam'],
    ['Maria', 'maria'],
    ['An', 'AN'],
    ['T. P.', 't p'],
    ['A B C', 'a b c'],
    ['\u738b\u5c0f\u660e', '\u738b\u5c0f\u660e'],
    ['\u738b \u5c0f\u660e', '\u5c0f\u660e \u738b'],
    ['\ud64d\uae38\ub3d9', '\ud64d\uae38\ub3d9'],
    ['\u0141ukasz Test', 'Lukasz Test'],
    ['S\u00f8ren Test', 'Soren Test'],
    ['M\u00e6land Test', 'Maeland Test'],
    ['\u00d8rsted', 'orsted'],
  ])('matches the identical name %s with %s', (a, b) => {
    expect(namesNearMatch(a, b)).toBe(true);
    expect(namesNearMatch(b, a)).toBe(true);
  });

  it('does not match a different name in another script', () => {
    expect(namesNearMatch('\u738b\u5c0f\u660e', '\u738b\u5c0f\u7ea2')).toBe(
      false,
    );
    expect(namesNearMatch('\u738b\u5c0f\u660e', '\u738b \u5c0f\u660e')).toBe(
      false,
    );
  });

  it('folds D with stroke, sharp s and the other letters accents miss', () => {
    expect(
      normaliseName('\u0141\u00f3d\u017a S\u00f8ren \u00c6ble \u0152uvre'),
    ).toEqual(['lodz', 'soren', 'aeble', 'oeuvre']);
    expect(normaliseName('Đặng Straße')).toEqual(['dang', 'strasse']);
    expect(namesNearMatch('Đặng Test', 'Dang Test')).toBe(true);
    expect(namesNearMatch('đặng test', 'DANG TEST')).toBe(true);
  });

  // Names that matched before accents were kept in some scripts. Written
  // as escapes where a mark would not show on its own.
  it.each([
    ['أحمد', 'احمد'],
    ['آدم', 'ادم'],
    ['إبراهيم', 'ابراهيم'],
    ['مؤمن', 'مومن'],
    ['رائد', 'رايد'],
    [
      '\u0645\u064f\u062d\u064e\u0645\u0651\u064e\u062f',
      '\u0645\u062d\u0645\u062f',
    ], // Muhammad with its vowel points
    ['\u0645\u0640\u064f\u062d\u0645\u062f', '\u0645\u0640\u062d\u0645\u062f'], // a point on a tatweel
    ['\u05d3\u05b8\u05bc\u05d5\u05b4\u05d3', '\u05d3\u05d5\u05d3'], // David with niqqud
    ['\ufb2a\u05dc\u05d5\u05dd', '\u05e9\u05dc\u05d5\u05dd'], // shin with its dot, one character
    ['\u092b\u093c\u093f\u091c\u093c\u093e', '\u092b\u093f\u091c\u093e'], // Devanagari dots (nukta)
    ['\u304b\u0301\u304d', '\u304b\u304d'], // a combining accent after kana
    ['\u0930\u0301\u093e\u092e', '\u0930\u093e\u092e'], // and after Devanagari
    ['\u200bSample\u200bPerson', 'Sample Person'], // zero-width space as the space
    ['Sample\u00adPerson', 'person sample'],
    [
      '\u0639\u0644\u06cc\u200c\u0631\u0636\u0627',
      '\u0639\u0644\u06cc \u0631\u0636\u0627',
    ], // Persian half-space
    ['\u3164', '\u3164'], // a blank name (Hangul filler)
  ])('ignores what people leave out: %s is %s', (a, b) => {
    expect(namesNearMatch(a, b)).toBe(true);
    expect(namesNearMatch(b, a)).toBe(true);
    const index = buildBanIndex([
      { banId: 7, meetupIds: [], discordIds: [], names: [a] },
    ]);
    expect(matchSubject(index, { name: b })).toHaveLength(1);
  });

  it('a different Arabic or Hebrew name is still a different name', () => {
    expect(namesNearMatch('أحمد', 'أمجد')).toBe(false);
    expect(namesNearMatch('\u05d3\u05d5\u05d3', '\u05d3\u05df')).toBe(false);
    expect(namesNearMatch('\u3164', 'Test')).toBe(false);
  });

  // In these scripts a mark is part of the letter: dropping it makes a
  // different name.
  it.each([
    ['\u304c\u304d', '\u304b\u304d'], // hiragana ga-ki, ka-ki
    ['\u3070\u3070', '\u306f\u306f'], // ba-ba, ha-ha
    ['\u3071\u3071', '\u306f\u306f'], // pa-pa, ha-ha
    ['\u30ac\u30ad', '\u30ab\u30ad'], // the same in katakana
    ['\u0930\u093e\u092e', '\u0930\u094b\u092e'], // Devanagari Ram, Rom
    ['\u0930\u093e\u092e', '\u0930\u092e'], // a vowel sign and none
    ['\u0e01\u0e34\u0e19', '\u0e01\u0e31\u0e19'], // Thai, two vowels
  ])('keeps the marks that make a different letter: %s is not %s', (a, b) => {
    expect(namesNearMatch(a, b)).toBe(false);
    expect(namesNearMatch(b, a)).toBe(false);
    expect(namesNearMatch(a, a)).toBe(true);
    expect(namesNearMatch(b, b)).toBe(true);
  });

  it('a name with marks stays one word, however it was typed', () => {
    expect(normaliseName('\u0930\u093e\u092e Test')).toHaveLength(2);
    // Composed, decomposed and half-width are the same letter.
    expect(namesNearMatch('\u304c\u304d', '\u304b\u3099\u304d')).toBe(true);
    expect(namesNearMatch('\u30ac', '\uff76\uff9e')).toBe(true);
  });

  it.each([
    ['Nguy\u1ec5n Test', 'Nguyen Test'],
    ['Nguye\u0302\u0303n Test', 'Nguyen Test'],
    ['\u039d\u03af\u03ba\u03b7 Test', '\u039d\u03b9\u03ba\u03b7 Test'], // Greek tonos
    ['\u0410\u043b\u0451\u043d\u0430', '\u0410\u043b\u0435\u043d\u0430'], // Cyrillic yo, ye
    ['\u00d0avid Test', 'David Test'], // eth
    ['Gu\u00f0run Test', 'Gudrun Test'],
    ['\u0126al Test', 'Hal Test'], // h with stroke
    ['Ma\u0127a Test', 'Maha Test'],
    ['Y\u0131ld\u0131z Test', 'Yildiz Test'], // dotless i
    ['\u0130rem Test', 'irem test'], // I with dot
    ['\u01feda Test', 'Oda Test'], // slashed o with an accent too
  ])('folds the letter: %s is %s', (a, b) => {
    expect(namesNearMatch(a, b)).toBe(true);
    expect(namesNearMatch(b, a)).toBe(true);
  });

  it('drops characters nobody sees before splitting into words', () => {
    for (const hidden of [
      '\u200b', // zero-width space
      '\u200c',
      '\u200d',
      '\u2060', // word joiner
      '\ufeff',
      '\u00ad', // soft hyphen
      '\u200e',
    ]) {
      expect(normaliseName(`Te${hidden}st Person${hidden}`)).toEqual([
        'test',
        'person',
      ]);
    }
    expect(normaliseName('\u200b\u200d')).toEqual([]);
    // An emoji leaves nothing behind, its variation selector included.
    expect(normaliseName('Test Person \u2764\ufe0f 1\ufe0f\u20e3')).toEqual([
      'test',
      'person',
      '1',
    ]);
  });

  it('does not match a look-alike letter from another script', () => {
    // The second "a" of the first name is Cyrillic.
    expect(namesNearMatch('Test Sam\u0430ntha', 'Test Samantha')).toBe(false);
    expect(namesNearMatch('Test Samantha', 'Test Sam\u0430ntha')).toBe(false);
    // The very same mixed-script name is still the same name.
    expect(namesNearMatch('Test Sam\u0430ntha', 'Test Sam\u0430ntha')).toBe(
      true,
    );
    // Names in another script match exactly, never by a typo.
    expect(
      namesNearMatch(
        '\u0422\u0435\u0441\u0442\u043e\u0432\u0430 \u041f\u0435\u0440\u0441\u043e\u043d\u0430',
        '\u0422\u0435\u0441\u0442\u043e\u0432\u0430 \u041f\u0435\u0440\u0441\u043e\u043d\u044b',
      ),
    ).toBe(false);
  });

  it('never matches a first name alone against a full name', () => {
    expect(namesNearMatch('Test', 'Test Person')).toBe(false);
    expect(namesNearMatch('Test Person', 'Test')).toBe(false);
    expect(namesNearMatch('Samantha', 'Samantha Person')).toBe(false);
    expect(namesNearMatch('Samantha Person', 'Samantha')).toBe(false);
    // One typo away from the joined name is still one token against two.
    expect(namesNearMatch('TestPerson', 'Test Person')).toBe(false);
  });

  it('matches a single word only when it is the same word', () => {
    expect(namesNearMatch('Samantha', 'samantha')).toBe(true);
    expect(namesNearMatch('Samantha', 'Samanthe')).toBe(false); // no typos on one word
    expect(namesNearMatch('Sam', 'San')).toBe(false);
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

  it('matches ids whatever their type or padding', () => {
    const padded = buildBanIndex([
      {
        banId: 7,
        meetupIds: [' 1001 ', 1002 as unknown as string],
        discordIds: [` ${DISCORD}`],
        names: [],
      },
    ]);
    expect(
      matchSubject(padded, { meetupId: 1001 as unknown as string }),
    ).toEqual([{ banId: 7, reason: 'meetup-id' }]);
    expect(matchSubject(padded, { meetupId: '1002 ' })).toEqual([
      { banId: 7, reason: 'meetup-id' },
    ]);
    expect(matchSubject(padded, { discordId: `${DISCORD}\n` })).toEqual([
      { banId: 7, reason: 'discord-id' },
    ]);
    expect(matchSubject(padded, { meetupId: ' ', discordId: '' })).toEqual([]);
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
    for (const name of ['Test Person', 'Test Human', 'Test T.', 'Tess']) {
      expect(matchSubject(common, { meetupId: '9', name })).toEqual([]);
    }
    // Someone whose whole display name is that one word is the same name.
    expect(matchSubject(common, { meetupId: '9', name: 'test' })).toEqual([
      { banId: 3, reason: 'name' },
    ]);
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

describe('isCommonName', () => {
  it.each([
    'Sample',
    ' sample. ',
    'Sample \u{1F389}',
    'Sam-ple',
    'O\u2019Sample',
    'S',
    'Samplekay',
    '\u660e',
    '\ubbfc',
    '\u3055\u304f\u3089',
    '\u30b5\u30af\u30e9',
    // Letters that show as nothing are no full name.
    '\u3164\u3164',
  ])('%s is', (name) => {
    expect(isCommonName(name)).toBe(true);
  });

  it.each([
    'Sample Person',
    'Sample K',
    'K. Sample',
    'Sample.Person',
    // Full names of scripts that put no space in one.
    '\u5c0f\u660e',
    '\u738b\u5c0f\u660e',
    '\u4f50\u3005\u6728',
    '\u5c71\u7530\u3055\u304f\u3089',
    '\u5c71\u7530\u30b5\u30af\u30e9',
    ' \u5c71\u7530\u3055\u304f\u3089\u{1F338}',
    '\ubbfc\uc218',
    '\uae40\ubbfc\uc218',
    '\u738b \u660e',
    '',
  ])('%s is not', (name) => {
    expect(isCommonName(name)).toBe(false);
  });
});

describe('buildBanAlertIndex', () => {
  const list = [
    {
      banId: 3,
      meetupIds: ['1001'],
      discordIds: [DISCORD],
      names: ['Sample', 'Sample K', 'Sample Person'],
    },
    { banId: 4, meetupIds: ['1002'], discordIds: [], names: ['Sample'] },
  ];
  const alerts = buildBanAlertIndex(list);

  it('leaves out the names that are too common, and only those', () => {
    const named = (name: string) => matchSubject(alerts, { name });
    expect(named('Sample')).toEqual([]);
    expect(named('sample!')).toEqual([]);
    expect(named('Sample K.')).toEqual([{ banId: 3, reason: 'name' }]);
    expect(named('Person Sample')).toEqual([{ banId: 3, reason: 'name' }]);
  });

  it.each(['\u5c0f\u660e', '\ubbfc\uc218', '\u5c71\u7530\u3055\u304f\u3089'])(
    'keeps the full name %s',
    (name) => {
      const index = buildBanAlertIndex([
        { banId: 5, meetupIds: ['1003'], discordIds: [], names: [name] },
      ]);
      expect(matchSubject(index, { name })).toEqual([
        { banId: 5, reason: 'name' },
      ]);
    },
  );

  it('keeps every id', () => {
    expect(matchSubject(alerts, { meetupId: '1002', name: 'Sample' })).toEqual([
      { banId: 4, reason: 'meetup-id' },
    ]);
    expect(matchSubject(alerts, { discordId: DISCORD })).toEqual([
      { banId: 3, reason: 'discord-id' },
    ]);
  });

  it('leaves the index of the pages as it is', () => {
    expect(matchSubject(buildBanIndex(list), { name: 'Sample' })).toEqual([
      { banId: 3, reason: 'name' },
      { banId: 4, reason: 'name' },
    ]);
  });
});
