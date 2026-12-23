import { describe, expect, it } from 'vitest';

import { hostLayout } from '../../src/web/host/hostLayout.js';
import { html } from '../../src/web/html.js';
import { PRELOAD_RULES } from '../../src/web/navPolish.js';
import { layout, STYLE } from '../../src/web/pages.js';

const user = { username: 'Sample Person', csrfToken: 'csrf-token-value' };
const body = html`<p>Body</p>`;
const TAG = /<script type="speculationrules" nonce="abc">([^<]*)<\/script>/;

describe('hover preload rules', () => {
  const rules = JSON.parse(PRELOAD_RULES.value) as {
    prefetch: { where: unknown; eagerness: string }[];
    prerender?: unknown;
  };

  it('fetches only, never prerenders', () => {
    expect(Object.keys(rules)).toEqual(['prefetch']);
    expect(rules.prefetch).toHaveLength(1);
  });

  it('covers the nav links only, by selector, and not the current page', () => {
    expect(rules.prefetch[0]?.where).toEqual({
      and: [
        { selector_matches: 'nav.site a' },
        { not: { selector_matches: '[aria-current]' } },
      ],
    });
  });

  it('waits for a hover or the start of a press', () => {
    expect(rules.prefetch[0]?.eagerness).toBe('moderate');
  });

  it('holds nothing that could end the script tag', () => {
    expect(PRELOAD_RULES.value).not.toMatch(/[<>]/);
  });
});

describe('the preload block in the page shells', () => {
  it('is on a signed-in host page, under the nonce', () => {
    const page = hostLayout({ title: 'T', nonce: 'abc', user, body });
    expect(TAG.exec(page)?.[1]).toBe(PRELOAD_RULES.value);
    expect(page).toContain('<nav class="site"');
  });

  it('is on a signed-in staff page, under the nonce', () => {
    const page = layout({ title: 'T', nonce: 'abc', user, body });
    expect(TAG.exec(page)?.[1]).toBe(PRELOAD_RULES.value);
    expect(page).toContain('<nav class="site"');
  });

  it('is left off signed-out pages, which have no nav', () => {
    expect(hostLayout({ title: 'T', nonce: 'abc', body })).not.toContain(
      'speculationrules',
    );
    expect(layout({ title: 'T', nonce: 'abc', body })).not.toContain(
      'speculationrules',
    );
  });
});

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
