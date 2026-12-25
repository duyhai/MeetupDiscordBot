import { BanHitReason, BanWatchEntry } from '../types.js';

export type BanMatchReason = BanHitReason;

/** Who is being checked. A name alone can match; an absent one never does. */
export interface BanSubject {
  meetupId?: string;
  discordId?: string;
  name?: string | null;
}

export interface BanMatch {
  banId: number;
  reason: BanMatchReason;
}

/** One typo is allowed only between two words this long (the longer one)... */
const TYPO_LONG_MIN = 7;
/** ...and this long (the shorter one, when the typo is a missing letter). */
const TYPO_SHORT_MIN = 6;

const LATIN_ONLY = /^[\p{Script=Latin}\p{N}]+$/u;

/** Letters (and one mark) with no decomposition to do it, folded by hand. */
const FOLDED: Record<string, string> = {
  '\u0111': 'd', // d with stroke
  '\u00f0': 'd', // eth
  '\u0127': 'h', // h with stroke
  '\u0131': 'i', // dotless i
  '\u0142': 'l', // l with stroke
  '\u00f8': 'o', // slashed o
  '\u00e6': 'ae',
  '\u0153': 'oe',
  '\u00df': 'ss',
  '\u0901': '\u0902', // Devanagari candrabindu, written as anusvara too
};
const FOLDED_LETTER = new RegExp(`[${Object.keys(FOLDED).join('')}]`, 'g');

/** Zero-width and other characters that show as nothing. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}+/gu;
/** Of those, the ones that are neither a letter nor a mark. */
const INVISIBLE_GAP = /(?![\p{L}\p{M}])\p{Default_Ignorable_Code_Point}/gu;
const INVISIBLE_MARK = /(?=\p{M})\p{Default_Ignorable_Code_Point}/gu;
/** Scripts whose marks are accents or vowel points, not other letters. */
const ACCENT_SCRIPTS = [
  'Latin',
  'Greek',
  'Cyrillic',
  'Arabic',
  'Hebrew',
  'Syriac',
  'Armenian',
  'Georgian',
  'Ethiopic',
  'Nko',
  'Han',
  'Hangul',
];
/**
 * Marks people leave out when they type a name, once decomposed: accents,
 * the hamza and madda on an Arabic letter, vowel points. By the letter they
 * sit on (scx: the Arabic tatweel counts as Arabic). Scripts whose marks
 * make another letter are left out on purpose: kana, Thai and the Indic
 * scripts.
 */
const ACCENTS = new RegExp(
  `((?=\\p{L})[${ACCENT_SCRIPTS.map((script) => `\\p{scx=${script}}`).join('')}])\\p{M}+`,
  'gu',
);
/**
 * Marks that are decoration after a letter of any script: the combining
 * diacritics blocks, and the Indic nukta (the dot often left out).
 */
const DECORATION =
  /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f\u093c\u09bc\u0a3c\u0abc\u0b3c\u0cbc]/gu;
/** Marks that sit on no letter: what is left of a keycap or a symbol. */
const STRAY_MARKS = /(?<![\p{L}\p{M}])\p{M}+/gu;

/**
 * A name as comparable tokens: invisible characters dropped, compatibility
 * forms and case folded, everything but letters and digits a separator.
 * Accents, Arabic hamza and madda, and Arabic and Hebrew vowel points are
 * ignored. In kana, Thai and Indic scripts a mark makes another letter (the
 * voicing marks, the vowel signs), so it stays part of the word. Letters of
 * other scripts are kept as they are: a look-alike is a different letter.
 */
export function normaliseName(raw: string): string[] {
  return tokensOf(raw.replace(INVISIBLE, ''));
}

/** normaliseName, for text whose invisible characters are dealt with. */
function tokensOf(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(ACCENTS, '$1')
    .replace(DECORATION, '')
    .replace(STRAY_MARKS, '')
    .toLowerCase()
    .replace(FOLDED_LETTER, (letter) => FOLDED[letter])
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .split(' ')
    .filter((token) => token !== '');
}

/** Whether two strings are at most one insertion, deletion or substitution apart. */
function withinOneEdit(a: string, b: string): boolean {
  const [short, long] =
    a.length <= b.length ? [[...a], [...b]] : [[...b], [...a]];
  if (long.length - short.length > 1) {
    return false;
  }
  let i = 0;
  while (i < short.length && short[i] === long[i]) {
    i += 1;
  }
  // Past the first difference the rest must be equal: skipping one
  // character of each (a substitution) or of the longer one (an insertion).
  const skip = long.length === short.length ? 1 : 0;
  for (let s = i + skip, l = i + 1; l < long.length; s += 1, l += 1) {
    if (short[s] !== long[l]) {
      return false;
    }
  }
  return true;
}

const lengthOf = (token: string): number => [...token].length;

/** A name ready to compare. */
interface NameKey {
  /** Every token, sorted. */
  tokens: string[];
  joined: string;
  /** Tokens of two or more characters: an initial is not a word. */
  words: number;
  /** Characters in the longest token. */
  longest: number;
  /** Latin letters and digits only: the one case a typo is looked for. */
  latin: boolean;
  /** See isOneWord. */
  oneWord: boolean;
}

/** An apostrophe or hyphen inside a word. */
const INSIDE_WORD = /(?<=[\p{L}\p{M}])['\u2018\u2019`\u2010\u2011-](?=\p{L})/gu;
/** Three or more Chinese characters or Korean syllables. */
const UNSPACED_FULL_NAME = /^(?:\p{Script=Han}{3,}|\p{Script=Hangul}{3,})$/u;

/**
 * Whether a name is a single word: most often a given name, which many
 * people share. Case, punctuation and symbols around it do not count, and an
 * apostrophe or a hyphen does not make two words of one. A second part, also
 * an initial, does. A Chinese or Korean name of three or more characters is a
 * full name, as those are written without a space.
 */
export function isOneWord(name: string): boolean {
  const text = name.normalize('NFKC');
  return (
    tokensOf(text.replace(INSIDE_WORD, '')).length === 1 &&
    !UNSPACED_FULL_NAME.test(text.replace(/[^\p{L}\p{M}]+/gu, ''))
  );
}

function keyOf(text: string): NameKey {
  const tokens = tokensOf(text).sort();
  const lengths = tokens.map(lengthOf);
  return {
    tokens,
    joined: tokens.join(' '),
    words: lengths.filter((length) => length >= 2).length,
    longest: Math.max(0, ...lengths),
    latin: tokens.every((token) => LATIN_ONLY.test(token)),
    oneWord: isOneWord(text),
  };
}

/**
 * The ways to read a name, those with nothing in them left out. An
 * invisible character is nothing inside a word but is also typed between
 * two words, so a name that has one is read both ways. In the second, the
 * letters that show as nothing (Hangul fillers) stay: a name of only those
 * is still the same as itself.
 */
function nameKeys(raw: string): NameKey[] {
  const visible = raw.replace(INVISIBLE, '');
  const readings = [visible];
  if (visible !== raw) {
    readings.push(raw.replace(INVISIBLE_MARK, '').replace(INVISIBLE_GAP, ' '));
  }
  return readings.map(keyOf).filter(({ tokens }) => tokens.length > 0);
}

/**
 * The one token of each name the other does not have, when every other
 * token is shared; undefined otherwise. Both lists are sorted.
 */
function singleDifference(
  a: readonly string[],
  b: readonly string[],
): [string, string] | undefined {
  const onlyA: string[] = [];
  const onlyB: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && a[i] < b[j])) {
      onlyA.push(a[i]);
      i += 1;
    } else if (i >= a.length || a[i] > b[j]) {
      onlyB.push(b[j]);
      j += 1;
    } else {
      i += 1;
      j += 1;
    }
    if (onlyA.length > 1 || onlyB.length > 1) {
      return undefined;
    }
  }
  return onlyA.length === 1 && onlyB.length === 1
    ? [onlyA[0], onlyB[0]]
    : undefined;
}

function keysNearMatch(a: NameKey, b: NameKey): boolean {
  if (a.tokens.length === 0 || b.tokens.length === 0) {
    return false;
  }
  if (a.joined === b.joined) {
    // The very same display name, whatever its length, word count or
    // script: always worth a person's look.
    return true;
  }
  if (
    a.tokens.length !== b.tokens.length ||
    a.words < 2 ||
    b.words < 2 ||
    !a.latin ||
    !b.latin
  ) {
    return false;
  }
  const differing = singleDifference(a.tokens, b.tokens);
  if (differing === undefined) {
    return false;
  }
  const [inA, inB] = differing.map(lengthOf);
  return (
    Math.max(inA, inB) >= TYPO_LONG_MIN &&
    Math.min(inA, inB) >= TYPO_SHORT_MIN &&
    // The typo sits in each name's longest word: a short given name one
    // letter from another short given name is a different person.
    inA === a.longest &&
    inB === b.longest &&
    withinOneEdit(differing[0], differing[1])
  );
}

/**
 * Whether two names are close enough for a person to look at. The whole rule:
 * - the same tokens in any order: the identical display name always
 *   matches, one word or many, any script; or
 * - the same number of tokens, at least two real words each (two or more
 *   characters; an initial is not a word), Latin letters only, every token
 *   equal but one, and that one a single character apart, at least 7
 *   characters (6 for the shorter of the two) and the longest word of its
 *   name.
 * So one word never matches two or more, a short given name never matches
 * on a typo, a differing or missing initial is a different name, and a
 * look-alike letter from another script is a different letter.
 */
export function namesNearMatch(a: string, b: string): boolean {
  const keysOfB = nameKeys(b);
  return nameKeys(a).some((x) => keysOfB.some((y) => keysNearMatch(x, y)));
}

/** An id as comparable text, whatever type it arrived as; undefined when blank. */
function idText(id: unknown): string | undefined {
  if (id === undefined || id === null) {
    return undefined;
  }
  const text = String(id).trim();
  return text === '' ? undefined : text;
}

export interface BanIndex {
  /** Ban ids in list order, per Meetup id. */
  byMeetupId: Map<string, number[]>;
  byDiscordId: Map<string, number[]>;
  /** In list order. */
  names: { banId: number; keys: NameKey[] }[];
}

function addTo(map: Map<string, number[]>, raw: unknown, banId: number): void {
  const id = idText(raw);
  if (id === undefined) {
    return;
  }
  const list = map.get(id);
  if (list === undefined) {
    map.set(id, [banId]);
  } else if (!list.includes(banId)) {
    list.push(banId);
  }
}

export function buildBanIndex(list: readonly BanWatchEntry[]): BanIndex {
  const index: BanIndex = {
    byMeetupId: new Map(),
    byDiscordId: new Map(),
    names: [],
  };
  for (const entry of list) {
    entry.meetupIds.forEach((id) => addTo(index.byMeetupId, id, entry.banId));
    entry.discordIds.forEach((id) => addTo(index.byDiscordId, id, entry.banId));
    const keys = entry.names.flatMap(nameKeys);
    if (keys.length > 0) {
      index.names.push({ banId: entry.banId, keys });
    }
  }
  return index;
}

/**
 * buildBanIndex for alerts: a ban's one-word names (isOneWord) are left out,
 * so such a name alone never raises one, also when the two are identical.
 * Ids, and the ban's other names, count as ever. For a page that a person
 * reads through, use buildBanIndex.
 */
export function buildBanAlertIndex(list: readonly BanWatchEntry[]): BanIndex {
  const index = buildBanIndex(list);
  return {
    ...index,
    names: index.names
      .map(({ banId, keys }) => ({
        banId,
        keys: keys.filter(({ oneWord }) => !oneWord),
      }))
      .filter(({ keys }) => keys.length > 0),
  };
}

/**
 * The bans this subject matches: id matches first, then name matches, at
 * most one per ban (an id match is never also reported as a name match).
 */
export function matchSubject(index: BanIndex, subject: BanSubject): BanMatch[] {
  const matches: BanMatch[] = [];
  const seen = new Set<number>();
  const add = (banId: number, reason: BanMatchReason): void => {
    if (!seen.has(banId)) {
      seen.add(banId);
      matches.push({ banId, reason });
    }
  };
  const meetupId = idText(subject.meetupId);
  if (meetupId !== undefined) {
    index.byMeetupId.get(meetupId)?.forEach((banId) => add(banId, 'meetup-id'));
  }
  const discordId = idText(subject.discordId);
  if (discordId !== undefined) {
    index.byDiscordId
      .get(discordId)
      ?.forEach((banId) => add(banId, 'discord-id'));
  }
  if (typeof subject.name === 'string' && index.names.length > 0) {
    const keys = nameKeys(subject.name);
    if (keys.length > 0) {
      for (const ban of index.names) {
        if (ban.keys.some((x) => keys.some((y) => keysNearMatch(x, y)))) {
          add(ban.banId, 'name');
        }
      }
    }
  }
  return matches;
}

/** Every Meetup id on the list, once. */
export function banMeetupIds(list: readonly BanWatchEntry[]): string[] {
  const ids = list.flatMap((entry) => entry.meetupIds.map(idText));
  return [...new Set(ids.filter((id): id is string => id !== undefined))];
}
