import { SafeHtml, html, staticRaw } from '../html.js';
import { IconName, icon } from './icons.js';
import type { NavGroup, NavLink } from './nav.js';

/** A lone page on the bar: the nav's link and the drawing over its label. */
export type BarLink<K extends string = string> = NavLink<K> & {
  icon: IconName;
};

/**
 * A section on the bar: the nav's group, the drawing over its label, and a
 * shorter label when the group's name does not fit under a drawing.
 */
export type BarGroup<K extends string = string> = NavGroup<K> & {
  icon: IconName;
  short?: string;
};

export type BarEntry<K extends string = string> = BarLink<K> | BarGroup<K>;

const isGroup = <K extends string>(e: BarEntry<K>): e is BarGroup<K> =>
  'group' in e;

function pageLink<K extends string>(l: NavLink<K>, current: K | undefined) {
  // prettier-ignore
  return l.key === current
    ? html`<a href="${l.href}" aria-current="page">${l.label}</a>`
    : html`<a href="${l.href}">${l.label}</a>`;
}

/**
 * The same pages as accordionNav, as a bar of sections for a phone: a lone
 * page is a link, and a group is a details whose summary is the bar button
 * and whose content is the list of the group's pages (a sheet over the bar),
 * so it opens with no script. No list is open when the page arrives. The
 * section holding the current page carries aria-current="true" on its
 * button; the page's own link carries aria-current="page".
 *
 * The groups share a details name, so the browser keeps one list open; it
 * is also a [data-accordion], so KIT_SCRIPT does the same and closes the
 * open list on Esc. The stylesheet shows it under 800px only (the host
 * site's bar rules) and draws nothing for it on a wider screen.
 */
export function sectionBar<K extends string>(options: {
  label: string;
  entries: readonly BarEntry<K>[];
  current: K | undefined;
}): SafeHtml {
  const { current } = options;
  const items = options.entries.map((e) => {
    if (!isGroup(e)) {
      // prettier-ignore
      return e.key === current
        ? html`<a href="${e.href}" aria-current="page">${icon(e.icon)}${e.label}</a>`
        : html`<a href="${e.href}">${icon(e.icon)}${e.label}</a>`;
    }
    const label = e.short ?? e.group;
    const sheet = html`<div class="sheet">
      <h2>${e.group}</h2>
      ${e.links.map((l) => pageLink(l, current))}
    </div>`;
    // prettier-ignore
    return e.links.some((l) => l.key === current)
      ? html`<details class="nav-group" data-nav-group name="sections">${
          html`<summary aria-current="true">${icon(e.icon)}${label}</summary>`
        }${sheet}</details>`
      : html`<details class="nav-group" data-nav-group name="sections"><summary>${icon(e.icon)}${label}</summary>${sheet}</details>`;
  });
  // prettier-ignore
  return html`<nav class="site sections" aria-label="${options.label}" data-accordion>
    <div class="tabs">${items}</div>
  </nav>`;
}

/**
 * On a phone the accordion nav is one row, the pages of the section you are
 * in, and it scrolls sideways when they do not fit. When the current page
 * is cut off or off the side, this brings it to the middle of that row, so
 * "you are here" always shows.
 * Under 800px only: a computer's menu is left exactly as it was. Without
 * scripts the row starts at its first page and still scrolls by hand.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const HERE_ROW_SCRIPT = staticRaw`(function(){var a=document.querySelector('nav.site[data-accordion]:not(.sections) .nav-sub a[aria-current]');var r=a&&a.parentNode;if(!r||!window.matchMedia||!window.matchMedia('(max-width:799.98px)').matches){return;}if(a.offsetLeft+a.offsetWidth>r.clientWidth){r.scrollLeft=a.offsetLeft-(r.clientWidth-a.offsetWidth)/2;}})();`;
