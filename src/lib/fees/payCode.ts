import { randomInt as cryptoRandomInt } from 'node:crypto';

/** Goes before every code in a payment note, so a host can spot ours. */
export const GROUP_TAG = '1.5GA';
/** No vowels (no words by accident) and no 0, 1, L, I or O (no look-alikes). */
export const CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXYZ23456789';
export const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const CODE = /^[BCDFGHJKMNPQRSTVWXYZ2-9]{4}$/;
const SLUG = /^[abcdefghjkmnpqrstuvwxyz2-9]{6}$/;

type RandomInt = (max: number) => number;

function draw(alphabet: string, length: number, randomInt: RandomInt) {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[randomInt(alphabet.length)];
  }
  return out;
}

/** Four characters, at least one letter and one digit. */
export function isPayCode(value: string): boolean {
  return CODE.test(value) && /[A-Z]/.test(value) && /[2-9]/.test(value);
}

/**
 * A fresh code such as 'K7Q2'. Random, never derived from a member, an
 * event, a name or the time, so one code says nothing about another.
 */
export function newPayCode(randomInt: RandomInt = cryptoRandomInt): string {
  for (;;) {
    const code = draw(CODE_ALPHABET, 4, randomInt);
    if (isPayCode(code)) {
      return code;
    }
  }
}

export function isSlug(value: string): boolean {
  return SLUG.test(value);
}

/** The six characters of a pay address, such as 'k3x9mm'. */
export function newSlug(randomInt: RandomInt = cryptoRandomInt): string {
  return draw(SLUG_ALPHABET, 6, randomInt);
}

/** What an attendee puts in the payment note: '1.5GA K7Q2'. */
export function noteFor(code: string): string {
  return `${GROUP_TAG} ${code}`;
}

/**
 * Every well-formed code in a free-text note, upper-cased, in order,
 * without duplicates. People type the tag and the code run together, in
 * lower case, or with a thank-you after it.
 */
export function codesIn(note: string): string[] {
  const tokens = note
    .toUpperCase()
    .replaceAll(GROUP_TAG, ' ')
    .split(/[^A-Z0-9]+/);
  return [...new Set(tokens.filter(isPayCode))];
}
