import { describe, expect, it } from 'vitest';

import { STYLE } from '../../../src/web/pages.js';
import { DumplingPose, dumpling } from '../../../src/web/ui/dumpling.js';

const POSES: DumplingPose[] = ['hello', 'point', 'cheer'];

describe('the dumpling', () => {
  it.each(POSES)('%s: one drawing, hidden from screen readers', (pose) => {
    const svg = dumpling(pose).value;
    expect(svg.match(/<svg/g)).toHaveLength(1);
    expect(svg).toContain('class="dumpling"');
    expect(svg).toContain('aria-hidden="true"');
    expect(svg).toContain('focusable="false"');
    // A drawing only: no words, no link, no picture file, nothing that runs.
    expect(svg).not.toMatch(/<(text|a|image|script|style|foreignObject)\b/);
    expect(svg).not.toMatch(/\son[a-z]+=/);
    expect(svg).not.toContain('href');
  });

  it('the three poses differ', () => {
    const drawn = POSES.map((pose) => dumpling(pose).value);
    expect(new Set(drawn).size).toBe(3);
  });

  it('takes its colours from the page, so it follows every style and dark mode', () => {
    POSES.forEach((pose) => {
      expect(dumpling(pose).value).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);
    });
    expect(STYLE.value).toContain(
      '.dumpling{display:block;flex:none;fill:none;stroke:currentColor;',
    );
    expect(STYLE.value).toContain('.dumpling .blush{fill:var(--accent);');
  });
});

describe('the sign-in pages: styles', () => {
  it('one card in the middle, the footer line at the bottom of the screen', () => {
    expect(STYLE.value).toContain(
      'body.signin{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column}',
    );
    expect(STYLE.value).toMatch(/\.signin-card\{[^}]*max-width:420px/);
    expect(STYLE.value).toMatch(/\.signin-card \.button\.go\{[^}]*width:100%/);
  });

  it('Quiet has no boxes: the card is only its contents', () => {
    expect(STYLE.value).toContain(
      ':root[data-palette="quiet"] body.signin .signin-card{border:0;box-shadow:none;',
    );
  });
});
