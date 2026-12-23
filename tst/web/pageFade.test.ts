import { describe, expect, it } from 'vitest';

import { STYLE } from '../../src/web/pages.js';

describe('the page fade', () => {
  const css = STYLE.value;

  it('is switched on only for people who have not asked for less motion', () => {
    const at = css.indexOf('@view-transition');
    expect(at).toBeGreaterThan(-1);
    expect(css.indexOf('@view-transition', at + 1)).toBe(-1);
    const open = css.lastIndexOf('@media', at);
    expect(css.slice(open, at)).toBe(
      '@media (prefers-reduced-motion:no-preference){',
    );
  });

  it('is short', () => {
    expect(css).toContain(
      '::view-transition-old(root),::view-transition-new(root){animation-duration:.16s}',
    );
  });
});
