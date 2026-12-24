/**
 * The UI kit's icons (first drawn for the host tables), inline SVG (no
 * external asset, nothing the CSP has to admit). Decorative: each sits in a
 * control that carries its own accessible name, so they are aria-hidden and
 * never focusable.
 */
import { SafeHtml, html } from '../html.js';

/**
 * A box with an arrow leaving it, the usual "opens another site". Drawn in
 * the text colour, so it follows every style and dark mode. The link it is
 * in names where it goes.
 */
export const EXTERNAL_ICON = html`<svg
  class="icon"
  viewBox="0 0 24 24"
  width="20"
  height="20"
  aria-hidden="true"
  focusable="false"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <path d="M14 4h6v6" />
  <path d="M20 4 11 13" />
  <path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
</svg>`;

/** Two sheets of paper, the usual "copy". Drawn in the text colour. */
export const COPY_ICON = html`<svg
  class="icon"
  viewBox="0 0 24 24"
  width="20"
  height="20"
  aria-hidden="true"
  focusable="false"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <rect x="9" y="9" width="11" height="11" rx="2" />
  <path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3" />
</svg>`;

/** Four rounded squares: the calendar's Tiles layout. Drawn in the text colour. */
export const TILES_ICON = html`<svg
  class="icon"
  viewBox="0 0 24 24"
  width="20"
  height="20"
  aria-hidden="true"
  focusable="false"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
  <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
  <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
  <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
</svg>`;

/** Three rows, each a small square and a line: the calendar's List layout. */
export const LIST_ICON = html`<svg
  class="icon"
  viewBox="0 0 24 24"
  width="20"
  height="20"
  aria-hidden="true"
  focusable="false"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <rect x="3" y="4" width="4" height="4" rx="1" />
  <rect x="3" y="10" width="4" height="4" rx="1" />
  <rect x="3" y="16" width="4" height="4" rx="1" />
  <path d="M10.5 6h10.5M10.5 12h10.5M10.5 18h10.5" />
</svg>`;

/**
 * The menu icons: outline drawings on a 24px grid, sized and stroked by the
 * stylesheet (.ico) in the colour of the text around them, so every style
 * and dark mode needs no second set. The link's label is always beside them.
 */
const ICONS = {
  home: html`<svg
    class="ico"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M4 11l8-6.5 8 6.5v8.5a1 1 0 01-1 1H5a1 1 0 01-1-1z" />
    <path d="M9.5 20.5v-6h5v6" />
  </svg>`,
  calendar: html`<svg
    class="ico"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <rect x="3.5" y="5" width="17" height="15.5" rx="2.5" />
    <path d="M3.5 10h17M8 3v4M16 3v4" />
  </svg>`,
  people: html`<svg
    class="ico"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <circle cx="9" cy="8.5" r="3.5" />
    <path d="M2.5 20c.4-3.800 2.900-6 6.5-6s6.100 2.200 6.5 6" />
    <circle cx="17.5" cy="9.5" r="2.5" />
    <path d="M17.5 14.5c2.400.2 3.700 1.900 4 4.5" />
  </svg>`,
  star: html`<svg
    class="ico"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <path
      d="M12 3.5l2.600 5.300 5.900.8-4.300 4.100 1 5.800L12 16.800l-5.200 2.700 1-5.800-4.300-4.100 5.900-.8z"
    />
  </svg>`,
  clock: html`<svg
    class="ico"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </svg>`,
  trophy: html`<svg
    class="ico"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M7.5 4h9v5.5a4.5 4.5 0 01-9 0z" />
    <path
      d="M7.5 6H4.5c0 3 1.200 4.5 3.300 4.800M16.5 6h3c0 3-1.200 4.5-3.300 4.800M12 14v3.5M8.5 20.5h7M10 17.5h4"
    />
  </svg>`,
  gift: html`<svg
    class="ico"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <rect x="3.5" y="9" width="17" height="11.5" rx="1.5" />
    <path
      d="M3.5 13h17M12 9v11.5M12 9c-3.800 0-4.800-5-2-5s2 5 2 5zm0 0c3.800 0 4.800-5 2-5s-2 5-2 5z"
    />
  </svg>`,
  chart: html`<svg
    class="ico"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M4 3.5v17h16.500" />
    <path d="M8.500 16.500v-4M12.500 16.500V7M16.500 16.500v-6.500" />
  </svg>`,
  gear: html`<svg
    class="ico"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <path
      d="M10.3 5.3l.3-2.400h2.800l.3 2.400 1.900.8 1.800-1.500 2 2-1.500 1.800.8 1.900 2.400.3v2.800l-2.400.3-.8 1.900 1.500 1.800-2 2
        l-1.800-1.500-1.900.8-.3 2.400h-2.800l-.3-2.400-1.900-.8-1.800 1.500-2-2 1.500-1.800-.8-1.900-2.400-.3
        v-2.800l2.400-.3.8-1.900-1.500-1.800 2-2 1.800 1.500z"
    />
    <circle cx="12" cy="12" r="3" />
  </svg>`,
} as const;

export type IconName = keyof typeof ICONS;

export const icon = (name: IconName): SafeHtml => ICONS[name];

/** A padlock: only some people read this. Drawn in the text colour. */
export const LOCK_ICON = html`<svg
  class="icon"
  viewBox="0 0 24 24"
  width="20"
  height="20"
  aria-hidden="true"
  focusable="false"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <rect x="5" y="11" width="14" height="9" rx="2" />
  <path d="M8 11V8a4 4 0 0 1 8 0v3" />
</svg>`;

/** A sun: how the site looks (theme and style). Drawn in the text colour. */
export const SUN_ICON = html`<svg
  class="icon"
  viewBox="0 0 24 24"
  width="20"
  height="20"
  aria-hidden="true"
  focusable="false"
  fill="none"
  stroke="currentColor"
  stroke-width="1.8"
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <circle cx="12" cy="12" r="4" />
  <path
    d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"
  />
</svg>`;

/** A speech bubble: a note someone reads. Drawn in the text colour. */
export const CHAT_ICON = html`<svg
  class="icon"
  viewBox="0 0 24 24"
  width="20"
  height="20"
  aria-hidden="true"
  focusable="false"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <path d="M4 5h16v11H9l-5 4z" />
</svg>`;
