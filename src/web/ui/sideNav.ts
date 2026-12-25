import { SafeHtml, html } from '../html.js';
import type { NavEntry, NavGroup, NavLink } from './nav.js';

/** A small number beside a page's name: what waits there. */
export interface SideCount {
  /** What is drawn: "4", "50+", or "?" when it could not be read. */
  text: string;
  /** The same for a screen reader, after the page's name: "4 to review". */
  say: string;
  /** Red: work that waits on staff. */
  due: boolean;
}

const isGroup = <K extends string>(e: NavEntry<K>): e is NavGroup<K> =>
  'group' in e;

/**
 * The site nav as a list down the side, for a computer: every page in
 * sight, under its group's name, with the counts the caller has. Plain
 * links, no script. The current page's link carries aria-current="page".
 *
 * The group's name is drawn once and named once: the list carries it as its
 * label, so the drawn one is hidden from screen readers. The stylesheet
 * shows this from 800px up only, in place of the accordion nav.
 */
export function sideNav<K extends string>(options: {
  label: string;
  entries: readonly NavEntry<K>[];
  current: K | undefined;
  counts?: Partial<Record<K, SideCount>>;
  /** A longer name than the entry's own, where the list has the room. */
  names?: Partial<Record<K, string>>;
}): SafeHtml {
  const link = (l: NavLink<K>) => {
    const count = options.counts?.[l.key];
    // prettier-ignore
    const badge = count === undefined
      ? ''
      : html`<span class="sr-only">, ${count.say}</span>${
        count.due
          ? html`<span class="count due" aria-hidden="true">${count.text}</span>`
          : html`<span class="count" aria-hidden="true">${count.text}</span>`
      }`;
    const name = options.names?.[l.key] ?? l.label;
    if (l.external) {
      // prettier-ignore
      return html`<a href="${l.href}" rel="noopener noreferrer" target="_blank"><span>${name}</span>${badge}</a>`;
    }
    // prettier-ignore
    return l.key === options.current
      ? html`<a href="${l.href}" aria-current="page"><span>${name}</span>${badge}</a>`
      : html`<a href="${l.href}"><span>${name}</span>${badge}</a>`;
  };
  // prettier-ignore
  const items = options.entries.map((e) => {
    return isGroup(e)
      ? html`<p class="side-group" aria-hidden="true">${e.group}</p><ul role="list" aria-label="${e.group}">${
        e.links.map((l) => html`<li>${link(l)}</li>`)
      }</ul>`
      : link(e);
  });
  return html`<nav class="side" aria-label="${options.label}">${items}</nav>`;
}
