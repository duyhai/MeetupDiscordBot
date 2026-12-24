import { describe, expect, it } from 'vitest';

import { localUrl } from '../../../src/web/html.js';
import { icon } from '../../../src/web/ui/icons.js';
import { sectionBar } from '../../../src/web/ui/sectionBar.js';

const link = (key: string, label: string) => ({
  key,
  href: localUrl(`/dashboard/x/${key}`),
  label,
});

const ENTRIES = [
  { ...link('home', 'Home'), icon: 'home' as const },
  {
    group: 'Group A & co',
    short: 'A',
    icon: 'people' as const,
    links: [link('a1', 'A one'), link('a2', 'A two')],
  },
  {
    group: 'Charts',
    icon: 'chart' as const,
    links: [link('b1', 'B one')],
  },
];

/** Whitespace collapsed between tags, for structure checks. */
const collapse = (body: string) =>
  body.replace(/\s+/g, ' ').replace(/> /g, '>').replace(/ </g, '<');

const bar = (current?: string) =>
  collapse(sectionBar({ label: 'Sections', entries: ENTRIES, current }).value);

describe('sectionBar', () => {
  it('a link for a lone page, and for each group a button that opens the list of its pages', () => {
    expect(bar()).toBe(
      '<nav class="site sections" aria-label="Sections" data-accordion><div class="tabs">' +
        `<a href="/dashboard/x/home">${collapse(icon('home').value)}Home</a>` +
        '<details class="nav-group" data-nav-group name="sections">' +
        `<summary>${collapse(icon('people').value)}A</summary>` +
        '<div class="sheet"><h2>Group A &amp; co</h2>' +
        '<a href="/dashboard/x/a1">A one</a><a href="/dashboard/x/a2">A two</a></div></details>' +
        '<details class="nav-group" data-nav-group name="sections">' +
        `<summary>${collapse(icon('chart').value)}Charts</summary>` +
        '<div class="sheet"><h2>Charts</h2><a href="/dashboard/x/b1">B one</a></div></details>' +
        '</div></nav>',
    );
  });

  it('no list is open when the page arrives, whatever the current page', () => {
    expect(bar()).not.toMatch(/<details[^>]* open/);
    expect(bar('a2')).not.toMatch(/<details[^>]* open/);
  });

  it('marks the current section on its button and the current page in its list', () => {
    const out = bar('a2');
    expect(out).toContain('<summary aria-current="true">');
    expect(out).toContain(
      '<a href="/dashboard/x/a2" aria-current="page">A two</a>',
    );
    expect(out.match(/aria-current/g)).toHaveLength(2);
  });

  it('marks a lone page as the current page on its own link', () => {
    const out = bar('home');
    expect(out).toContain('<a href="/dashboard/x/home" aria-current="page">');
    expect(out.match(/aria-current/g)).toHaveLength(1);
  });

  it('a link to another site opens in a new tab, as in the menu, and is never the current page', () => {
    const out = sectionBar({
      label: 'Sections',
      current: 'away',
      entries: [
        {
          group: 'G',
          icon: 'gear',
          links: [{ ...link('away', 'Away'), external: true }],
        },
      ],
    }).value;
    expect(out).toContain(
      '<a href="/dashboard/x/away" rel="noopener noreferrer" target="_blank">Away</a>',
    );
    expect(out).not.toContain('aria-current="page"');
  });

  it('marks nothing on a page outside the menu', () => {
    expect(bar('nowhere')).not.toContain('aria-current');
  });
});

describe('the chart and gear icons', () => {
  it.each(['chart', 'gear'] as const)(
    '%s is a line drawing in the text colour, hidden from screen readers',
    (name) => {
      const svg = icon(name).value;
      expect(svg).toContain('class="ico"');
      expect(svg).toContain('viewBox="0 0 24 24"');
      expect(svg).toContain('aria-hidden="true"');
      expect(svg).toContain('focusable="false"');
      expect(svg).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|fill=|stroke=/i);
    },
  );

  it('the chart is two axes and three bars; the gear is a toothed ring round a circle', () => {
    const chart = icon('chart').value;
    const gear = icon('gear').value;
    expect(chart).toContain('d="M4 3.5v17h16.500"');
    expect(chart).toContain('M8.500 16.500v-4M12.500 16.500V7M16.500 16.500');
    expect(chart).not.toContain('<circle');
    expect(gear).toContain('d="M10.3 5.3l.3-2.400h2.800l.3 2.400');
    expect(gear).toContain('<circle cx="12" cy="12" r="3"');
  });

  it('are two different drawings, and neither is another icon', () => {
    const all = ['home', 'calendar', 'people', 'star', 'clock', 'trophy'].map(
      (n) => icon(n as 'home').value,
    );
    expect(icon('chart').value).not.toBe(icon('gear').value);
    expect(all).not.toContain(icon('chart').value);
    expect(all).not.toContain(icon('gear').value);
  });
});
