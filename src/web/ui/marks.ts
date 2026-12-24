/**
 * The leaderboard's pictures: gold, silver and bronze medals, the flame
 * (days in a row, running now), the gem (weeks in a row, running now) and
 * the trophy (longest ever). Our own drawings, in full colour, the same in
 * light and dark: no emoji set is copied, and none is needed on the device.
 *
 * Each is drawn once per page, in the sprite (marksSprite), and every mark
 * is a <use> of it, because a board shows hundreds. So a page with marks
 * must hold the sprite once, and rows fetched later find it there. Being
 * part of the page and not a stylesheet background, the pictures also print
 * and stay in Windows high contrast, and the CSP has nothing to admit.
 *
 * Every id in a drawing starts with the drawing's own, so two never clash.
 */
import { SafeHtml, html, staticHtml } from '../html.js';

const GOLD = staticHtml`<symbol id="md1" viewBox="0 0 24 24"><defs><linearGradient id="md1-r" x2="0" y2="1">
<stop offset="0" stop-color="#13a3a0"/><stop offset="1" stop-color="#0a6f75"/></linearGradient>
<linearGradient id="md1-e" x2="1" y2="1"><stop offset="0" stop-color="#fff6c4"/>
<stop offset=".45" stop-color="#fbc62f"/><stop offset="1" stop-color="#d98e06"/></linearGradient>
<radialGradient id="md1-f" cx=".36" cy=".28" r=".8"><stop offset="0" stop-color="#fff6c4"/>
<stop offset=".5" stop-color="#fbc62f"/><stop offset="1" stop-color="#d98e06"/></radialGradient></defs>
<path d="M20.2.6h-6l-4.4 8.2 5.2 1z" fill="#0a6f75"/>
<path d="M17.2 .6l-4.7 8.7" stroke="#fff" stroke-width="1.4" opacity=".6"/>
<path d="M3.8.6h6l4.4 8.2-5.2 1z" fill="url(#md1-r)"/>
<path d="M6.8 .6l4.7 8.7" stroke="#fff" stroke-width="1.4" opacity=".85"/>
<circle cx="12" cy="15.4" r="7.9" fill="url(#md1-e)" stroke="#8f5a00" stroke-width=".9"/>
<circle cx="12" cy="15.4" r="6.4" fill="url(#md1-f)" stroke="#d98e06" stroke-width=".6"/>
<path d="M9.9 13.1 12.5 11.4V19.6" fill="none" stroke="#fff6c4" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"
transform="translate(.5 .55)" opacity=".85"/>
<path d="M9.9 13.1 12.5 11.4V19.6" fill="none" stroke="#563400" stroke-width="2.35" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M6.2 13.4a6.2 6.2 0 0 1 5-4.1" fill="none" stroke="#fff" stroke-width="1" stroke-linecap="round" opacity=".9"/>
</symbol>`;
const SILVER = staticHtml`<symbol id="md2" viewBox="0 0 24 24"><defs><linearGradient id="md2-r" x2="0" y2="1">
<stop offset="0" stop-color="#9a62d6"/><stop offset="1" stop-color="#6735a3"/></linearGradient>
<linearGradient id="md2-e" x2="1" y2="1"><stop offset="0" stop-color="#fff"/><stop offset=".45" stop-color="#cdd6df"/>
<stop offset="1" stop-color="#8c99a8"/></linearGradient><radialGradient id="md2-f" cx=".36" cy=".28" r=".8">
<stop offset="0" stop-color="#fff"/><stop offset=".5" stop-color="#cdd6df"/><stop offset="1" stop-color="#8c99a8"/>
</radialGradient></defs><path d="M20.2.6h-6l-4.4 8.2 5.2 1z" fill="#6735a3"/>
<path d="M16.05 .6l-4.7 8.7M18.35 .6l-4.7 8.7" stroke="#fff" stroke-width=".9" opacity=".6"/>
<path d="M3.8.6h6l4.4 8.2-5.2 1z" fill="url(#md2-r)"/>
<path d="M5.65 .6l4.7 8.7M7.95 .6l4.7 8.7" stroke="#fff" stroke-width=".9" opacity=".85"/>
<circle cx="12" cy="15.4" r="7.9" fill="url(#md2-e)" stroke="#566372" stroke-width=".9"/>
<circle cx="12" cy="15.4" r="6.4" fill="url(#md2-f)" stroke="#8c99a8" stroke-width=".6"/>
<path d="M9.3 13.2a2.7 2.7 0 0 1 5.35.5c0 2.3-5.25 3.6-5.35 5.9h5.6" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round"
stroke-linejoin="round" transform="translate(.5 .55)" opacity=".85"/>
<path d="M9.3 13.2a2.7 2.7 0 0 1 5.35.5c0 2.3-5.25 3.6-5.35 5.9h5.6" fill="none" stroke="#25313d" stroke-width="2.35"
stroke-linecap="round" stroke-linejoin="round"/>
<path d="M6.2 13.4a6.2 6.2 0 0 1 5-4.1" fill="none" stroke="#fff" stroke-width="1" stroke-linecap="round" opacity=".9"/>
</symbol>`;
const BRONZE = staticHtml`<symbol id="md3" viewBox="0 0 24 24"><defs><linearGradient id="md3-r" x2="0" y2="1">
<stop offset="0" stop-color="#ee5b86"/><stop offset="1" stop-color="#b32457"/></linearGradient>
<linearGradient id="md3-e" x2="1" y2="1"><stop offset="0" stop-color="#ffdcbc"/>
<stop offset=".45" stop-color="#dc8a4e"/><stop offset="1" stop-color="#a4531f"/></linearGradient>
<radialGradient id="md3-f" cx=".36" cy=".28" r=".8"><stop offset="0" stop-color="#ffdcbc"/>
<stop offset=".5" stop-color="#dc8a4e"/><stop offset="1" stop-color="#a4531f"/></radialGradient></defs>
<path d="M20.2.6h-6l-4.4 8.2 5.2 1z" fill="#b32457"/>
<path d="M15.5 .6l-4.7 8.7M17.2 .6l-4.7 8.7M18.9 .6l-4.7 8.7" stroke="#fff" stroke-width=".7" opacity=".6"/>
<path d="M3.8.6h6l4.4 8.2-5.2 1z" fill="url(#md3-r)"/>
<path d="M5.1 .6l4.7 8.7M6.8 .6l4.7 8.7M8.5 .6l4.7 8.7" stroke="#fff" stroke-width=".7" opacity=".85"/>
<circle cx="12" cy="15.4" r="7.9" fill="url(#md3-e)" stroke="#6b310f" stroke-width=".9"/>
<circle cx="12" cy="15.4" r="6.4" fill="url(#md3-f)" stroke="#a4531f" stroke-width=".6"/>
<path d="M9.4 11.5h5l-2.8 3.1a2.55 2.55 0 1 1-2.4 4" fill="none" stroke="#ffdcbc" stroke-width="2.3" stroke-linecap="round"
stroke-linejoin="round" transform="translate(.5 .55)" opacity=".85"/>
<path d="M9.4 11.5h5l-2.8 3.1a2.55 2.55 0 1 1-2.4 4" fill="none" stroke="#401b05" stroke-width="2.35" stroke-linecap="round"
stroke-linejoin="round"/>
<path d="M6.2 13.4a6.2 6.2 0 0 1 5-4.1" fill="none" stroke="#fff" stroke-width="1" stroke-linecap="round" opacity=".9"/>
</symbol>`;
const FLAME = staticHtml`<symbol id="fl" viewBox="0 0 24 24"><defs><linearGradient id="fl-o" x2="0" y2="1">
<stop offset="0" stop-color="#e0262b"/><stop offset=".5" stop-color="#f9621b"/><stop offset="1" stop-color="#ffa51f"/>
</linearGradient><linearGradient id="fl-m" x2="0" y2="1"><stop offset="0" stop-color="#ff8a1c"/>
<stop offset="1" stop-color="#ffd84a"/></linearGradient><radialGradient id="fl-c" cx=".5" cy=".7" r=".6">
<stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#fff0a0"/></radialGradient></defs>
<path d="M13 .7c.2 3.7 2.9 4.9 4.1 7.5.5-.7.8-1.5.8-2.4 1.6 2.2 2.5 5.2 2.5 8.7a8.4 8.7 0 0 1-16.8.2c0-3.4 1.5-5.5 3.1-7.3.2 1.9.9 3 2
3.5-.5-4.1.8-7.6 4.3-10.2z" fill="url(#fl-o)" stroke="#b51f1f" stroke-width=".5" stroke-linejoin="round"/>
<path d="M5.3 15.6c-.1-2 .4-3.6 1.2-4.9" fill="none" stroke="#ffc48a" stroke-width="1" stroke-linecap="round"/>
<path d="M12.7 8.3c.2 2.7 4.3 4 4.3 8.5a5 5.3 0 0 1-10 .1c0-2.1 1-3.5 2.1-4.4.1 1.1.6 1.7 1.3 2-.2-2.6.7-4.7 2.3-6.2z" fill="url(#fl-m)"/>
<path d="M12.2 14.3c.3 1.6 2.5 2.5 2.5 4.9a2.7 2.7 0 0 1-5.4 0c0-2 2.3-2.8 2.9-4.9z" fill="url(#fl-c)"/></symbol>`;
const GEM = staticHtml`<symbol id="gm" viewBox="0 0 24 24"><defs><linearGradient id="gm-a" x2="0" y2="1">
<stop offset="0" stop-color="#f4fdff"/><stop offset="1" stop-color="#9fe0fb"/></linearGradient>
<linearGradient id="gm-b" x2="0" y2="1"><stop offset="0" stop-color="#62c3f5"/><stop offset="1" stop-color="#2a62d8"/>
</linearGradient><linearGradient id="gm-c" x2="0" y2="1"><stop offset="0" stop-color="#c9f1ff"/>
<stop offset="1" stop-color="#4b8df0"/></linearGradient><linearGradient id="gm-d" x2="0" y2="1">
<stop offset="0" stop-color="#3d86ea"/><stop offset="1" stop-color="#3a35ad"/></linearGradient></defs>
<path d="M6.6 3.3 1.4 9.6h6.2z" fill="#7fd0f7"/><path d="M6.6 3.3H12L7.6 9.6z" fill="url(#gm-a)"/>
<path d="M12 3.3l4.4 6.3H7.6z" fill="#e9faff"/><path d="M12 3.3h5.4l-1 6.3z" fill="#aee4fb"/>
<path d="M17.4 3.3l5.2 6.3h-6.2z" fill="#5aaef0"/><path d="M1.4 9.6h6.2L12 21.7z" fill="url(#gm-b)"/>
<path d="M7.6 9.6H12v12.1z" fill="url(#gm-c)"/><path d="M12 9.6h4.4L12 21.7z" fill="url(#gm-b)"/>
<path d="M16.4 9.6h6.2L12 21.7z" fill="url(#gm-d)"/>
<path d="M1.4 9.6h21.2" stroke="#fff" stroke-width=".5" opacity=".8"/>
<path d="M6.6 3.3h10.8l5.2 6.3L12 21.7 1.4 9.6z" fill="none" stroke="#2450b0" stroke-width=".8" stroke-linejoin="round"/>
<path d="M6.3 4.6c.3 1.9.8 2.4 2.7 2.7-1.9.3-2.4.8-2.7 2.7-.3-1.9-.8-2.4-2.7-2.7 1.9-.3 2.4-.8 2.7-2.7z" fill="#fff"/>
</symbol>`;
const CUP = staticHtml`<symbol id="cup" viewBox="0 0 24 24"><defs><linearGradient id="cup-m" x2="1"><stop offset="0"
stop-color="#b86f00"/>
<stop offset=".25" stop-color="#fff3b4"/><stop offset=".5" stop-color="#fbc62f"/>
<stop offset=".8" stop-color="#d98e06"/><stop offset="1" stop-color="#9a5f00"/></linearGradient>
<linearGradient id="cup-p" x2="0" y2="1"><stop offset="0" stop-color="#7a4bb0"/>
<stop offset="1" stop-color="#43236e"/></linearGradient></defs>
<path d="M6.4 4H3c-.6 3.6 1.3 6.3 4.7 6.6M17.6 4H21c.6 3.6-1.3 6.3-4.7 6.6" fill="none" stroke="#8f5a00" stroke-width="2.5"
stroke-linecap="round" stroke-linejoin="round"/>
<path d="M6.4 4H3c-.6 3.6 1.3 6.3 4.7 6.6M17.6 4H21c.6 3.6-1.3 6.3-4.7 6.6" fill="none" stroke="#f3b526" stroke-width="1.3"
stroke-linecap="round" stroke-linejoin="round"/>
<path d="M10.8 13h2.4l.9 4.6H9.9z" fill="url(#cup-m)" stroke="#8f5a00" stroke-width=".6"/>
<path d="M6.2 2h11.6c0 6.6-1.5 11.6-5.8 11.6S6.2 8.6 6.2 2z" fill="url(#cup-m)" stroke="#8f5a00" stroke-width=".8"
stroke-linejoin="round"/>
<rect x="5.3" y="1" width="13.4" height="2.2" rx="1.1" fill="url(#cup-m)" stroke="#8f5a00" stroke-width=".7"/>
<path d="M12 4.3l1 2.1 2.3.3-1.7 1.6.4 2.3-2-1.1-2 1.1.4-2.3-1.7-1.6 2.3-.3z" fill="#8f5a00" opacity=".75"/>
<rect x="6.3" y="17.5" width="11.4" height="5.3" rx="1" fill="url(#cup-p)" stroke="#a27fd0" stroke-width=".4"/>
<rect x="9" y="19" width="6" height="2.2" rx=".5" fill="#fbd25a"/></symbol>`;

const USE = {
  gold: staticHtml`<use href="#md1"/>`,
  silver: staticHtml`<use href="#md2"/>`,
  bronze: staticHtml`<use href="#md3"/>`,
  flame: staticHtml`<use href="#fl"/>`,
  gem: staticHtml`<use href="#gm"/>`,
  trophy: staticHtml`<use href="#cup"/>`,
} as const;

export type MarkName = keyof typeof USE;

/**
 * The drawings, once per page, inside a card (never first in <main>).
 * `trophy`: the page has award boards.
 */
export function marksSprite({ trophy = false } = {}): SafeHtml {
  // prettier-ignore
  return html`<svg class="marks-sprite" width="0" height="0" aria-hidden="true"
focusable="false">${GOLD}${SILVER}${BRONZE}${FLAME}${GEM}${trophy ? CUP : ''}</svg>`;
}

/**
 * A mark in a `.marks` group, 18px. It carries its size: without the
 * stylesheet an svg is 300 by 150. The group is hidden from screen readers
 * by whoever places it, with the words beside it.
 */
export const smallMark = (name: MarkName): SafeHtml =>
  html`<svg width="18" height="18">${USE[name]}</svg>`;

/** A mark on its own, 20px, with its words for screen readers and on hover. */
export function namedMark(name: MarkName, label: string): SafeHtml {
  // prettier-ignore
  return html`<span role="img" aria-label="${label}" title="${label}"><svg class="mark"
width="20" height="20" aria-hidden="true">${USE[name]}</svg></span>`;
}
