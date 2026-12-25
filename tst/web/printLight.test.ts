/**
 * A printed page has the light colours whatever the screen shows: paper is
 * white, and browsers leave the dark background out. Read from the real
 * stylesheet, for a phone or computer set to dark and for a page that chose
 * dark itself.
 */
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { STYLE } from '../../src/web/pages.js';
import { PALETTES } from '../../src/web/theme.js';

interface Style extends Iterable<string> {
  getPropertyValue(name: string): string;
}
interface Rule {
  selectorText?: string;
  style?: Style;
  media?: { mediaText: string };
  cssRules?: Iterable<Rule>;
}
interface Win {
  document: {
    documentElement: {
      setAttribute(name: string, value: string): void;
      matches(selector: string): boolean;
    };
    styleSheets: { cssRules: Iterable<Rule> }[];
  };
}

type Medium = 'screen' | 'print';

/** Whether a rule's media query holds, on a device set to dark. */
function holds(query: string, medium: Medium): boolean {
  return query.split(/\s+and\s+/).every((part) => {
    if (part === 'screen' || part === 'print') {
      return part === medium;
    }
    return /^\(prefers-color-scheme:\s*dark\)$/.test(part);
  });
}

/** The colour tokens on <html>, for a medium, a chosen theme and a style. */
function tokens(
  medium: Medium,
  theme: string | undefined,
  palette: string,
): Record<string, string> {
  const { document } = new JSDOM(`<style>${STYLE.value}</style>`).window as Win;
  const root = document.documentElement;
  if (theme) {
    root.setAttribute('data-theme', theme);
  }
  if (palette !== 'night') {
    root.setAttribute('data-palette', palette);
  }
  const out: Record<string, string> = {};
  const read = (rules: Iterable<Rule>) => {
    for (const rule of rules) {
      if (rule.media && rule.cssRules) {
        if (holds(rule.media.mediaText, medium)) {
          read(rule.cssRules);
        }
      } else if (
        rule.style &&
        /^:root[^ ,]*$/.test(rule.selectorText ?? '') &&
        root.matches(rule.selectorText ?? '')
      ) {
        for (const name of rule.style) {
          if (name.startsWith('--') || name === 'color-scheme') {
            out[name] = rule.style.getPropertyValue(name).trim();
          }
        }
      }
    }
  };
  read(document.styleSheets[0].cssRules);
  return out;
}

/** WCAG contrast of a hex colour on white paper. */
function onPaper(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

const INKS = [
  'fg',
  'muted',
  'accent',
  'accent-ink',
  'attn',
  'attn-ink',
  'ok-ink',
];

describe.each(PALETTES.map((p) => p.id))('%s on paper', (palette) => {
  const light = tokens('print', 'light', palette);

  it('has the light colours on a device set to dark', () => {
    expect(tokens('print', undefined, palette)).toEqual(light);
  });

  it('has the light colours when the page itself chose dark', () => {
    expect(tokens('print', 'dark', palette)).toEqual(light);
  });

  it('stays dark on screen, both ways', () => {
    const chosen = tokens('screen', 'dark', palette);
    expect(chosen['color-scheme']).toBe('dark');
    expect(chosen['--bg']).not.toBe(light['--bg']);
    expect(tokens('screen', undefined, palette)).toEqual(chosen);
    expect(tokens('screen', 'light', palette)).toEqual(light);
  });

  it.each(INKS)('--%s is readable on white paper', (ink) => {
    expect(onPaper(light[`--${ink}`])).toBeGreaterThanOrEqual(4.5);
  });
});

describe('number circles on paper', () => {
  const PAPER = '{color:#000;background:#fff;border-color:#000}}';

  it('the path steps you can do now do not count on their fill', () => {
    expect(STYLE.value).toContain(
      `@media print{ol.stepper .mk.st-now,ol.stepper .mk.st-open${PAPER}`,
    );
  });

  it('nor do the pay page’s, which get an edge', () => {
    expect(STYLE.value).toContain(
      '@media print{.stepn i{color:#000;background:#fff;border:1px solid #000}}',
    );
  });
});
