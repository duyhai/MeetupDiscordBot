import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { attendeeLandingPage } from '../../../src/web/host/attendeePage.js';
import {
  hostErrorPage,
  hostLoginPage,
} from '../../../src/web/host/hostLayout.js';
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

  it('has no style attribute: the strict page policy would drop it', () => {
    POSES.forEach((pose) => {
      ([96, 64, 44, 36] as const).forEach((size) => {
        expect(dumpling(pose, size).value, `${pose} ${size}`).not.toMatch(
          /\sstyle\s*=/i,
        );
      });
    });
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
    // No colour of its own in any of its rules either.
    const rules = STYLE.value.match(/[^{}]*dumpling[^{}]*\{[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThan(5);
    rules.forEach((rule) => {
      expect(rule).not.toMatch(
        /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|oklch|lab|lch)\(|:\s*(black|white|red|pink|orange|gray|grey)\b/i,
      );
    });
  });

  it.each(POSES)(
    '%s: still a line drawing if the stylesheet never loads',
    (pose) => {
      const big = dumpling(pose, 96).value;
      expect(big).toMatch(
        /<svg[^>]*\sfill="none"\s+stroke="currentColor"\s+stroke-width="2.2"\s+stroke-linecap="round"\s+stroke-linejoin="round"/,
      );
      expect(dumpling(pose, 44).value).toMatch(/<svg[^>]*\sstroke-width="3.2"/);
      // The cheeks are soft dots, not rings.
      expect(big).toMatch(
        /<g\s+class="blush"\s+fill="currentColor"\s+stroke="none"\s+opacity=".3"\s*>/,
      );
    },
  );

  it('sits beside the words, never moves, and is left off paper', () => {
    expect(STYLE.value).toContain(
      '.with-dumpling{display:flex;align-items:center;gap:var(--s3);',
    );
    expect(STYLE.value).toContain('@media print{.dumpling{display:none}}');
    // Nothing outside a screen-only block shows it again with a stronger
    // selector: every other rule that sets its display would beat the print
    // rule on paper.
    const css = STYLE.value;
    const screenOnly =
      '@media screen{ol.path-steps>li[aria-current]>.dumpling{display:inline-block;';
    expect(css).toContain(screenOnly);
    const rest = css.replace(screenOnly, '').replace(/\/\*[\s\S]*?\*\//g, '');
    // Every selector that ends at the drawing itself and shows it.
    const shows = [...rest.matchAll(/([^{}]+)\{[^}]*display:(?!none)/g)]
      .flatMap((m) => m[1].split(','))
      .map((selector) => selector.trim())
      .filter((selector) => /\.dumpling(\.[\w-]+)?$/.test(selector));
    // Only the base rule, which the print rule (later, same strength) beats.
    expect(shows).toEqual(['.dumpling']);
    expect(
      css.indexOf('@media print{.dumpling{display:none}}'),
    ).toBeGreaterThan(css.indexOf('.dumpling{display:block;'));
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

  it('an address about money owed stays plain, even for a dead end', () => {
    expect(hostErrorPage(404, 'n', undefined, true)).not.toContain('dumpling');
    expect(hostErrorPage(500, 'n', undefined, true)).not.toContain('dumpling');
  });

  it('a page with its own message stays plain, whatever the status: it may be about a suspension', () => {
    expect(hostErrorPage(404, 'n', 'Your hosting is paused.')).not.toContain(
      'class="dumpling',
    );
    expect(hostErrorPage(500, 'n', 'Something else.')).not.toContain(
      'class="dumpling',
    );
  });
});

describe('the sign-in pages: one dumpling on each, the pay link ones too', () => {
  const POINT = dumpling('point').value;
  const HELLO = dumpling('hello').value;
  const CHEER = dumpling('cheer').value;

  it('the ordinary sign-in says hello, with or without a notice or a plain place to return to', () => {
    [
      hostLoginPage('n'),
      hostLoginPage('n', 'Sign-in was cancelled.'),
      hostLoginPage('n', undefined, '/host/path'),
      hostLoginPage('n', 'Sign-in was cancelled.', '/host/leaderboard'),
    ].forEach((page) => {
      expect(page.match(/class="dumpling"/g)).toHaveLength(1);
      expect(page).toContain(HELLO);
      expect(page).toContain('<h1>Welcome back</h1>');
    });
  });

  it.each([
    ['from a pay link', undefined],
    ['cancelled, from a pay link', 'Sign-in was cancelled.'],
  ])('points at the button when %s', (_what, notice) => {
    const page = hostLoginPage('n', notice, '/host/pay/k3x9mm');
    expect(page).toContain('<h1>Sign in to see how to pay</h1>');
    expect(page.match(/class="dumpling"/g)).toHaveLength(1);
    expect(page).toContain(POINT);
    expect(page).toContain('class="card signin-card"');
  });

  // Addresses about money that are not a pay page itself: the words stay
  // the ordinary sign-in's, and so does its dumpling.
  it.each([
    '/host/pay/AAAAAA',
    '/host/pay/k3x9mm/',
    '/host/pay/k3x9m',
    '/host/pay',
    '/host/recheck',
  ])('the ordinary sign-in for %s', (next) => {
    const page = hostLoginPage('n', undefined, next);
    expect(page).toContain('<h1>Welcome back</h1>');
    expect(page).not.toContain('Sign in to see how to pay');
    expect(page.match(/class="dumpling"/g)).toHaveLength(1);
    expect(page).toContain(HELLO);
  });

  it("cheers on the attendee's landing page", () => {
    const page = attendeeLandingPage('n', 'Sample Bao', 'token');
    expect(page).toContain('Open the pay link');
    expect(page.match(/class="dumpling"/g)).toHaveLength(1);
    expect(page).toContain(CHEER);
  });
});

describe('the sign-in pages: styles', () => {
  it('one card in the middle, the footer line at the bottom of the screen', () => {
    expect(STYLE.value).toContain(
      'body.signin-page{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column}',
    );
    expect(STYLE.value).toMatch(/\.signin-card\{[^}]*max-width:420px/);
    expect(STYLE.value).toMatch(/\.signin-card \.button\.go\{[^}]*width:100%/);
  });

  /** Every selector in the stylesheet that a body with this class matches. */
  const reaching = (bodyClass: string): string[] => {
    const { window } = new JSDOM(
      `<style>${STYLE.value}</style><body class="${bodyClass}"><main></main></body>`,
    ) as unknown as {
      window: {
        document: {
          body: { matches(selector: string): boolean };
          styleSheets: ArrayLike<{ cssRules: ArrayLike<Rule> }>;
        };
      };
    };
    interface Rule {
      selectorText?: string;
      cssRules?: ArrayLike<Rule>;
    }
    const found: string[] = [];
    const walk = (rules: ArrayLike<Rule>) => {
      Array.from(rules).forEach((rule) => {
        if (rule.cssRules) {
          walk(rule.cssRules);
        }
        (rule.selectorText ?? '').split(',').forEach((one) => {
          const selector = one.trim();
          try {
            if (selector && window.document.body.matches(selector)) {
              found.push(selector);
            }
          } catch {
            // A selector this DOM cannot read reaches nothing here.
          }
        });
      });
    };
    walk(window.document.styleSheets[0].cssRules);
    return found;
  };

  it("the centered page's body class takes no rule written for anything else", () => {
    expect(hostLoginPage('n')).toContain('<body class="signin-page">');
    const plain = reaching('');
    expect(plain.length).toBeGreaterThan(0);
    const extra = reaching('signin-page').filter((s) => !plain.includes(s));
    // Its own rules, and only those.
    expect([...new Set(extra)]).toEqual(['body.signin-page']);
    // The pay page's block is named "signin": that name on the body would
    // take its padding (a strip above the header, a taller page).
    const taken = reaching('signin').filter((s) => !plain.includes(s));
    expect(taken).toContain('.signin');
    expect(hostLoginPage('n')).not.toMatch(/<body class="[^"]*\bsignin(?!-)/);
  });

  it('the card sits in the middle of the page, near the top, a little higher on a phone', () => {
    expect(STYLE.value).toContain(
      'body.signin-page main{flex:1;box-sizing:border-box;width:100%;display:grid;place-items:start center;padding-top:var(--s6)}',
    );
    expect(STYLE.value).toContain(
      '@media (max-width:520px){body.signin-page main{padding-top:var(--s5)}',
    );
    // The page that takes the rule has the card straight inside its main.
    expect(hostLoginPage('n')).toMatch(
      /<main id="main" tabindex="-1"><div class="card signin-card">/,
    );
  });

  it('the button is a full 48px tall', () => {
    expect(STYLE.value).toMatch(
      /\.signin-card \.button\.go\{[^}]*min-height:48px/,
    );
    expect(hostLoginPage('n')).toMatch(/<a class="button go"/);
  });

  it('on paper: no Appearance button, no shadow, no screen-high page', () => {
    const print = STYLE.value.slice(
      STYLE.value.indexOf('@media print{header.site.with-nav nav.site'),
    );
    expect(print.slice(0, 400)).toContain(
      '.can-appear header.site .acct.appear{display:none}',
    );
    expect(print.slice(0, 400)).toContain(
      'body.signin-page{min-height:0;display:block}.signin-card{box-shadow:none}',
    );
  });

  it('Quiet has no boxes: the card is only its contents', () => {
    expect(STYLE.value).toContain(
      ':root[data-palette="quiet"] body.signin-page .signin-card{border:0;box-shadow:none;',
    );
  });
});
