/**
 * Buttons on paper. Browsers leave backgrounds out of a print unless asked,
 * so a filled button must not count on its fill to make its text readable.
 */
import { describe, expect, it } from 'vitest';

import { STYLE } from '../../src/web/pages.js';

const css = STYLE.value;
const PRINT =
  '@media print{button,.button,button:hover,.button:hover{color:#000;background:#fff;border-color:#000}}';

describe('buttons on paper', () => {
  it('a filled button prints black on white with a black edge', () => {
    expect(css).toContain(PRINT);
  });

  it('comes after the filled colours, so it wins, and before the outlined ones, which keep theirs', () => {
    const at = css.indexOf(PRINT);
    expect(at).toBeGreaterThan(css.indexOf('button:hover,.button:hover{'));
    expect(at).toBeLessThan(css.indexOf('\n.ghost,.secondary,.danger{'));
  });

  it('no style gives filled buttons a colour of their own, which would win on paper too', () => {
    const own = [
      ...css.matchAll(
        /:root\[data-palette="[a-z]+"\] button,:root\[data-palette="[a-z]+"\] \.button\{([^}]*)\}/g,
      ),
    ].map((m) => m[1]);
    expect(own.length).toBeGreaterThan(0);
    for (const rule of own) {
      expect(rule).not.toMatch(/(?:^|;)\s*(?:color|background|border-color):/);
    }
  });
});
