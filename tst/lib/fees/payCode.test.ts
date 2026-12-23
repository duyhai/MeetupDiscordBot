import { describe, expect, it } from 'vitest';

import {
  CODE_ALPHABET,
  GROUP_TAG,
  SLUG_ALPHABET,
  codesIn,
  isPayCode,
  isSlug,
  newPayCode,
  newSlug,
  noteFor,
} from '../../../src/lib/fees/payCode.js';

/** A randomInt that spells the given codes, one character per call. */
const spelling = (alphabet: string, ...words: string[]) => {
  const indexes = words
    .join('')
    .split('')
    .map((c) => alphabet.indexOf(c));
  let at = 0;
  return (max: number) => {
    expect(max).toBe(alphabet.length);
    const next = indexes[at];
    at += 1;
    return next;
  };
};

describe('pay codes', () => {
  it('the alphabet has no vowels and no look-alikes', () => {
    expect(CODE_ALPHABET).toBe('BCDFGHJKMNPQRSTVWXYZ23456789');
    expect(CODE_ALPHABET).not.toMatch(/[AEIOUL01]/);
  });

  it('a code has four characters from the alphabet, a letter and a digit', () => {
    for (let i = 0; i < 2000; i += 1) {
      const code = newPayCode();
      expect(code).toMatch(/^[BCDFGHJKMNPQRSTVWXYZ2-9]{4}$/);
      expect(code).toMatch(/[A-Z]/);
      expect(code).toMatch(/[2-9]/);
      expect(isPayCode(code)).toBe(true);
    }
  });

  it('a draw with no digit is redrawn', () => {
    expect(newPayCode(spelling(CODE_ALPHABET, 'BCDF', 'B2DF'))).toBe('B2DF');
  });

  it('a draw with no letter is redrawn', () => {
    expect(newPayCode(spelling(CODE_ALPHABET, '2345', 'K7Q2'))).toBe('K7Q2');
  });

  it.each(['K7Q', 'K7Q2X', 'k7q2', 'BCDF', '2345', 'A7Q2', 'K7Q0', 'K7 2', ''])(
    '%j is not a code',
    (value) => {
      expect(isPayCode(value)).toBe(false);
    },
  );

  it('the note is the group tag and the code', () => {
    expect(GROUP_TAG).toBe('1.5GA');
    expect(noteFor('K7Q2')).toBe('1.5GA K7Q2');
  });

  it.each([
    ['1.5GA K7Q2', ['K7Q2']],
    ['1.5ga m7wg thanks!', ['M7WG']],
    ['k7q2', ['K7Q2']],
    ['1.5GAK7Q2', ['K7Q2']],
    ['noodles', []],
    ['TYSM', []],
    ['2026', []],
    ['thanks K7Q2X', []],
    ['', []],
    ['K7Q2 and B9HS', ['K7Q2', 'B9HS']],
    ['K7Q2, k7q2 again', ['K7Q2']],
    ['for noodle night 🍜 (1.5GA K7Q2)', ['K7Q2']],
  ])('codesIn(%j)', (note, codes) => {
    expect(codesIn(note)).toEqual(codes);
  });
});

describe('slugs', () => {
  it('a slug has six characters from its alphabet', () => {
    expect(SLUG_ALPHABET).toBe('abcdefghjkmnpqrstuvwxyz23456789');
    for (let i = 0; i < 500; i += 1) {
      const slug = newSlug();
      expect(slug).toMatch(/^[abcdefghjkmnpqrstuvwxyz23456789]{6}$/);
      expect(isSlug(slug)).toBe(true);
    }
    expect(newSlug(spelling(SLUG_ALPHABET, 'k3x9mm'))).toBe('k3x9mm');
  });

  it.each(['K3X9MM', 'k3x9m', 'k3x9mmm', 'k3x9ml', 'k3x9m0', '../../x'])(
    '%j is not a slug',
    (value) => {
      expect(isSlug(value)).toBe(false);
    },
  );
});
