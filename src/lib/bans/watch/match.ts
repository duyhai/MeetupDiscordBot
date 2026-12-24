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

/** Letters with no decomposition into a plain letter, folded by hand. */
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
};
const FOLDED_LETTER = new RegExp(`[${Object.keys(FOLDED).join('')}]`, 'g');

/** Zero-width and other characters that show as nothing. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}+/gu;
/** Accents on a Latin, Greek or Cyrillic letter, once decomposed. */
const ACCENTS =
  /([\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{M}+/gu;
/** Marks that sit on no letter: what is left of a keycap or a symbol. */
const STRAY_MARKS = /(?<![\p{L}\p{M}])\p{M}+/gu;

/**
 * A name as comparable tokens: invisible characters dropped, compatibility
 * forms and case folded, everything but letters and digits a separator.
 * Accents are folded on Latin, Greek and Cyrillic letters only. In other
 * scripts a mark makes another letter (the voicing marks of kana, the vowel
 * signs of Indic scripts), so it stays part of the word. Letters of other
 * scripts are kept as they are: a look-alike is a different letter.
 */
export function normaliseName(raw: string): string[] {
  return raw
    .replace(INVISIBLE, '')
    .normalize('NFKD')
    .replace(ACCENTS, '$1')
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
}

function nameKey(raw: string): NameKey {
  const tokens = normaliseName(raw).sort();
  const lengths = tokens.map(lengthOf);
  return {
    tokens,
    joined: tokens.join(' '),
    words: lengths.filter((length) => length >= 2).length,
    longest: Math.max(0, ...lengths),
    latin: tokens.every((token) => LATIN_ONLY.test(token)),
  };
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
  return keysNearMatch(nameKey(a), nameKey(b));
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
    const keys = entry.names
      .map(nameKey)
      .filter((key) => key.tokens.length > 0);
    if (keys.length > 0) {
      index.names.push({ banId: entry.banId, keys });
    }
  }
  return index;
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
    const key = nameKey(subject.name);
    if (key.tokens.length > 0) {
      for (const ban of index.names) {
        if (ban.keys.some((banKey) => keysNearMatch(banKey, key))) {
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

/** Every Discord id on the list, once. */
export function banDiscordIds(list: readonly BanWatchEntry[]): string[] {
  const ids = list.flatMap((entry) => entry.discordIds.map(idText));
  return [...new Set(ids.filter((id): id is string => id !== undefined))];
}
