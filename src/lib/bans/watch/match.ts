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

/** A name with one real word matches only when that word is this long. */
const SINGLE_WORD_MIN = 6;
/** One typo is allowed only between two words this long (the longer one)... */
const TYPO_LONG_MIN = 7;
/** ...and this long (the shorter one, when the typo is a missing letter). */
const TYPO_SHORT_MIN = 6;

const LATIN_ONLY = /^[\p{Script=Latin}\p{N}]+$/u;

/**
 * A name as comparable tokens: accents and compatibility forms folded,
 * lowercased, everything but letters and digits a separator. D with stroke
 * and sharp s have no decomposition, so they are folded by hand. Letters of
 * other scripts are kept as they are: a look-alike is a different letter.
 */
export function normaliseName(raw: string): string[] {
  return raw
    .replace(/[\u0110\u0111]/g, 'd')
    .replace(/[\u00df\u1e9e]/g, 'ss')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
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
  if (a.words === 0 || b.words === 0) {
    // Nothing, or initials alone.
    return false;
  }
  if (a.joined === b.joined) {
    // The same full name. With one real word (alone or beside initials) it
    // must be a long one: a short given name is shared by many people.
    return a.words >= 2 || a.longest >= SINGLE_WORD_MIN;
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
 * - the same tokens in any order, when at least two are real words (two or
 *   more characters; an initial is not a word); or
 * - the same tokens with one real word, when it has at least 6 characters; or
 * - the same number of tokens, at least two real words each, Latin letters
 *   only, every token equal but one, and that one a single character apart,
 *   at least 7 characters (6 for the shorter of the two) and the longest
 *   word of its name.
 * So one word never matches two or more, a short given name never matches
 * on a typo, initials never match on their own, and a look-alike letter
 * from another script is a different letter.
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
    const keys = entry.names.map(nameKey).filter((key) => key.words > 0);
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
    if (key.words > 0) {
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
