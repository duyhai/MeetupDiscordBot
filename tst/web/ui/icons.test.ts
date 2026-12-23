import { describe, expect, it } from 'vitest';

import { STYLE } from '../../../src/web/pages.js';
import * as icons from '../../../src/web/ui/icons.js';
import { EXTERNAL_ICON } from '../../../src/web/ui/icons.js';

describe('the leaves-this-site icon', () => {
  it('is a plain drawing in the text colour, hidden from screen readers', () => {
    const svg = EXTERNAL_ICON.value;
    expect(svg).toContain('class="icon"');
    expect(svg).toContain('aria-hidden="true"');
    expect(svg).toContain('focusable="false"');
    expect(svg).toContain('stroke="currentColor"');
    expect(svg).toContain('fill="none"');
    // No colour of its own, so it follows every style and dark mode.
    expect(svg).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);
    expect(svg).not.toMatch(/<(text|a|image|script|style)\b/);
  });

  it('no icon carries a brand mark or a brand colour', () => {
    expect(Object.keys(icons)).not.toContain('MEETUP_MARK');
    const drawn = Object.values(icons).flatMap((icon) => {
      const { value } = icon as { value?: unknown };
      return typeof value === 'string' ? [value] : [];
    });
    expect(drawn.length).toBeGreaterThan(4);
    drawn.forEach((svg) => {
      expect(svg.toLowerCase()).not.toContain('#ed1c40');
      expect(svg).not.toContain('meetup');
    });
    expect(STYLE.value.toLowerCase()).not.toContain('#ed1c40');
    expect(STYLE.value).not.toContain('meetup-mark');
  });
});
