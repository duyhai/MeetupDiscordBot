import { BanWatchEntry } from '../types.js';

export type BanMatchReason = 'meetup-id' | 'discord-id' | 'name';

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

/** A single word matches only another single word, equal and this long. */
const SINGLE_TOKEN_MIN = 6;
/** One typo is allowed only in a name at least this long (tokens sorted and joined). */
const TYPO_MIN = 8;

/**
 * A name as comparable tokens: accents and compatibility forms folded,
 * lowercased, everything but letters and digits a separator.
 */
export function normaliseName(raw: string): string[] {
  return raw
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

/** A name ready to compare: its token count and its tokens sorted and joined. */
interface NameKey {
  tokens: number;
  joined: string;
}

function nameKey(raw: string): NameKey {
  const tokens = normaliseName(raw);
  return { tokens: tokens.length, joined: [...tokens].sort().join(' ') };
}

function keysNearMatch(a: NameKey, b: NameKey): boolean {
  if (a.tokens === 0 || b.tokens === 0) {
    return false;
  }
  if (a.tokens === 1 || b.tokens === 1) {
    // One word against a full name never matches: this is what keeps a
    // common first name on a ban from matching everyone who shares it.
    return (
      a.tokens === 1 &&
      b.tokens === 1 &&
      a.joined === b.joined &&
      [...a.joined].length >= SINGLE_TOKEN_MIN
    );
  }
  if (a.joined === b.joined) {
    return true;
  }
  return (
    [...a.joined].length >= TYPO_MIN &&
    [...b.joined].length >= TYPO_MIN &&
    withinOneEdit(a.joined, b.joined)
  );
}

/**
 * Whether two names are close enough for a person to look at. The whole rule:
 * - the same words in any order, when there are at least two; or
 * - one word each, equal, at least 6 characters; or
 * - at least two words each, at least 8 characters once sorted and joined,
 *   and at most one character apart.
 * One word never matches two or more.
 */
export function namesNearMatch(a: string, b: string): boolean {
  return keysNearMatch(nameKey(a), nameKey(b));
}

export interface BanIndex {
  /** Ban ids in list order, per Meetup id. */
  byMeetupId: Map<string, number[]>;
  byDiscordId: Map<string, number[]>;
  /** In list order. */
  names: { banId: number; keys: NameKey[] }[];
}

function addTo(map: Map<string, number[]>, id: string, banId: number): void {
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
    const keys = entry.names.map(nameKey).filter((key) => key.tokens > 0);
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
  if (subject.meetupId !== undefined) {
    index.byMeetupId
      .get(subject.meetupId)
      ?.forEach((banId) => add(banId, 'meetup-id'));
  }
  if (subject.discordId !== undefined) {
    index.byDiscordId
      .get(subject.discordId)
      ?.forEach((banId) => add(banId, 'discord-id'));
  }
  if (typeof subject.name === 'string' && index.names.length > 0) {
    const key = nameKey(subject.name);
    if (key.tokens > 0) {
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
  return [...new Set(list.flatMap((entry) => entry.meetupIds))];
}
