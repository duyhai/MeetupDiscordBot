import { describe, expect, it } from 'vitest';

import { isReason, reasonOf } from '../../../src/lib/noShows/reason.js';

const HIDDEN = ['\u061c', '\u200b', '\u2060', '\u180e', '\ufeff'];

describe('the reason a host gives', () => {
  it('is one line, without characters nobody can see', () => {
    expect(reasonOf('  The car\r\n broke\u0007 down.\u202e ')).toBe(
      'The car broke down.',
    );
    for (const c of HIDDEN) {
      expect(reasonOf(`${c}The c${c}ar${c} `)).toBe('The car');
      expect(isReason(`The c${c}ar`)).toBe(false);
    }
    expect(reasonOf('Xe bị hỏng ❤️')).toBe('Xe bị hỏng ❤️');
  });

  it('keeps the joiners inside it that some emoji and scripts need', () => {
    for (const text of [
      'Sick child 👨\u200d👩\u200d👧 at home',
      'می\u200cخواهم',
    ]) {
      expect(reasonOf(` ${text}\u200d `)).toBe(text);
      expect(isReason(text)).toBe(true);
    }
  });

  it('is none when nothing in it can be seen', () => {
    for (const c of [
      ...HIDDEN,
      '\u200c',
      '\u200d',
      '',
      ' ',
      '\u00ad',
      '\u3164',
      '\u2800',
      '\ufe0f',
    ]) {
      expect(reasonOf(` ${c}${c} `), JSON.stringify(c)).toBeUndefined();
      expect(isReason(c), JSON.stringify(c)).toBe(false);
    }
  });
});
