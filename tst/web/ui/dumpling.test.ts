import { describe, expect, it } from 'vitest';

import { hostErrorPage } from '../../../src/web/host/hostLayout.js';
import { STYLE } from '../../../src/web/pages.js';
import { DumplingPose, dumpling } from '../../../src/web/ui/dumpling.js';

const POSES: DumplingPose[] = [
  'hello',
  'point',
  'cheer',
  'rest',
  'oops',
  'lost',
  'medal',
];

describe('the dumpling', () => {
  it.each(POSES)('%s: one drawing, hidden from screen readers', (pose) => {
    const svg = dumpling(pose).value;
    expect(svg.match(/<svg/g)).toHaveLength(1);
    expect(svg).toContain('class="dumpling"');
    expect(svg).toContain('aria-hidden="true"');
    expect(svg).toContain('focusable="false"');
    // A drawing only: no words, no link, no picture file, nothing that runs
    // or moves.
    expect(svg).not.toMatch(
      /<(text|a|image|script|style|foreignObject|animate\w*)\b/,
    );
    expect(svg).not.toMatch(/\son[a-z]+=/);
    expect(svg).not.toContain('href');
  });

  it('the poses all differ', () => {
    const drawn = POSES.map((pose) => dumpling(pose).value);
    expect(new Set(drawn).size).toBe(POSES.length);
  });

  it('carries its own size, so the page does not move when the styles arrive', () => {
    expect(dumpling('hello').value).toMatch(/width="96"\s+height="101"/);
    expect(dumpling('rest', 64).value).toMatch(/width="64"\s+height="67"/);
    expect(dumpling('hello', 44).value).toMatch(/width="44"\s+height="46"/);
  });

  it('small ones get thicker lines', () => {
    expect(dumpling('hello', 44).value).toContain('class="dumpling small"');
    expect(dumpling('rest', 36).value).toContain('class="dumpling small"');
    expect(dumpling('rest', 64).value).toContain('class="dumpling"');
    expect(STYLE.value).toContain('.dumpling.small{stroke-width:3.2}');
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

  it('sits beside the words, never moves, and is left off paper', () => {
    expect(STYLE.value).toContain(
      '.with-dumpling{display:flex;align-items:center;gap:var(--s3);',
    );
    expect(STYLE.value).toContain('@media print{.dumpling{display:none}}');
    // Nothing animates it.
    expect(STYLE.value).not.toMatch(
      /\.dumpling[^{]*\{[^}]*(animation|transition)/,
    );
  });
});

describe('the dumpling on the error page', () => {
  it('a dead end: the lost one; our own fault: the sorry one', () => {
    const lost = hostErrorPage(404, 'n');
    expect(lost.match(/class="dumpling"/g)).toHaveLength(1);
    expect(lost).toContain('<div class="card dumpling-top">');
    expect(lost).toContain('rotate(-6 32 50)');
    const oops = hostErrorPage(500, 'n');
    expect(oops.match(/class="dumpling"/g)).toHaveLength(1);
    expect(oops).not.toContain('rotate(-6 32 50)');
  });

  it.each([400, 403, 429, 503] as const)(
    'a refusal or a limit (%i) stays plain',
    (status) => {
      expect(hostErrorPage(status, 'n')).not.toContain('class="dumpling');
    },
  );

  it('a page with its own message stays plain, whatever the status: it may be about a suspension', () => {
    expect(hostErrorPage(404, 'n', 'Your hosting is paused.')).not.toContain(
      'class="dumpling',
    );
    expect(hostErrorPage(500, 'n', 'Something else.')).not.toContain(
      'class="dumpling',
    );
  });
});
