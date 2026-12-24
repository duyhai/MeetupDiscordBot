import { describe, expect, it } from 'vitest';

import { STYLE } from '../../../src/web/pages.js';
import {
  MarkName,
  marksSprite,
  namedMark,
  smallMark,
} from '../../../src/web/ui/marks.js';

const NAMES: MarkName[] = [
  'gold',
  'silver',
  'bronze',
  'flame',
  'gem',
  'trophy',
];
const all = marksSprite({ trophy: true }).value;
const ids = [...all.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);

describe('the marks', () => {
  it('every mark points at a drawing in the sprite, each its own', () => {
    const used = NAMES.map((name) => {
      const id = /<use href="#([^"]+)"/.exec(smallMark(name).value)?.[1];
      expect(all).toContain(`<symbol id="${id}" viewBox="0 0 24 24">`);
      return id;
    });
    expect(new Set(used).size).toBe(NAMES.length);
  });

  it('no id is used twice, and every colour reference is found in its own drawing', () => {
    expect(new Set(ids).size).toBe(ids.length);
    const drawings = [
      ...all.matchAll(/<symbol id="([^"]+)"[\s\S]*?<\/symbol>/g),
    ];
    expect(drawings).toHaveLength(NAMES.length);
    drawings.forEach(([text, id]) => {
      const refs = [...text.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);
      expect(refs.length).toBeGreaterThan(0);
      refs.forEach((ref) => {
        expect(ref.startsWith(`${id}-`)).toBe(true);
        expect(text).toContain(` id="${ref}"`);
      });
    });
  });

  it('asks the CSP for nothing: no style, script, image or outside address', () => {
    expect(all).not.toMatch(/style|<script|<image|data:|https?:/);
  });

  it('leaves the trophy out where nothing uses it', () => {
    expect(marksSprite().value).not.toContain('id="cup"');
    expect(marksSprite().value).toContain('id="md1"');
  });

  it('a named mark says its words, and hides the drawing', () => {
    expect(namedMark('gold', 'Gold medal').value).toBe(
      '<span role="img" aria-label="Gold medal" title="Gold medal"><svg class="mark"\n' +
        'width="20" height="20" aria-hidden="true"><use href="#md1"/></svg></span>',
    );
  });

  it('the sprite is hidden from screen readers, and never display:none (its colours would go with it)', () => {
    expect(all).toMatch(
      /^<svg class="marks-sprite" width="0" height="0" aria-hidden="true"/,
    );
    const rules = [
      ...STYLE.value.matchAll(/[^{}]*\.marks-sprite[^{}]*\{([^}]*)\}/g),
    ].map((m) => m[1]);
    expect(rules).toEqual(['position:absolute;width:0;height:0']);
  });

  it('the marks grow with the text, and one in a line of text never makes the line taller', () => {
    // 18px and 20px at the normal text size.
    expect(STYLE.value).toContain(
      '\n.marks svg{flex:none;width:1.125rem;height:1.125rem}\n',
    );
    expect(STYLE.value).toContain(
      '\nsvg.mark{width:1.25rem;height:1.25rem;margin:-.1875rem 0;vertical-align:middle;position:relative;top:-.0625rem}\n',
    );
  });
});
