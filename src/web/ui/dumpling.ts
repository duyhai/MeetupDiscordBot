/**
 * The dumpling: a small drawn character for friendly moments (a greeting,
 * a next step, a job done). Decorative: hidden from screen readers, drawn
 * in the page's own ink so it follows light, dark and every style. Never
 * on pages about no-shows, suspensions or bans, nor where money owed is
 * shown; the three sign-in pages of a pay link do have it (Hai's call).
 */
import { SafeHtml, html } from '../html.js';

const BODY = html`<path
    class="tint"
    d="M4 60C3 36 14 20 32 18c18 2 29 18 28 42 0 8-9 12-28 12S4 68 4 60z"
  /><path d="M17 27c3-7 8-7 10-1 2-7 8-7 10 0 2-6 7-6 10 1" />`;
// The attributes are what shows if the stylesheet does not load.
const BLUSH = html`<g
  class="blush"
  fill="currentColor"
  stroke="none"
  opacity=".3"
>
  <circle cx="18" cy="52" r="3.5" />
  <circle cx="46" cy="52" r="3.5" />
</g>`;
const LEGS = html`<path d="M24 72v10M40 72v10M19 82h7M38 82h7" />`;
const LEFT_ARM = html`<path d="M5 54c-5 2-7 6-6 10" />`;
const RIGHT_ARM = html`<path d="M59 54c5 2 7 6 6 10" />`;

const POSES = {
  /** Waving: a greeting. */
  hello: html`${BODY}<path d="M24 46v.01M40 46v.01" /><path
      d="M27.5 52c2.5 3 6.5 3 9 0"
    />${BLUSH}<path d="M59 50c7-3 9-9 8-16" />${LEFT_ARM}${LEGS}`,
  /** Pointing right: the next step. */
  point: html`${BODY}<path d="M25 46v.01M41 46v.01" /><path
      d="M28 52c2.5 3 6.5 3 9 0"
    />${BLUSH}${LEFT_ARM}<path d="M59 52h12M67 48l4 4-4 4" />${LEGS}`,
  /** Both arms up: done. */
  cheer: html`${BODY}<path
      d="M21 47c1.5-2.5 4.5-2.5 6 0M37 47c1.5-2.5 4.5-2.5 6 0"
    /><path d="M27 52c2 4 8 4 10 0z" />${BLUSH}<path
      d="M59 48c6-4 8-10 6-16M5 48c-6-4-8-10-6-16"
    />${LEGS}<path d="M70 20v6M67 23h6M-6 14v4M-8 16h4" />`,
  /** Eyes closed, a little "z": nothing is waiting. */
  rest: html`${BODY}<path d="M21 47h6M37 47h6" /><path
      d="M29 53h6"
    />${BLUSH}${LEFT_ARM}${RIGHT_ARM}<path
      d="M56 14h6l-6 6h6M66 4h4l-4 4h4"
    />`,
  /** A frown and a drop: something went wrong on our side. */
  oops: html`${BODY}<path d="M21 42l5 2M43 42l-5 2" /><path
      d="M24 48v.01M40 48v.01"
    /><path
      d="M27 55c2-2 3 1 5-1s3 1 5-1"
    />${BLUSH}${LEFT_ARM}${RIGHT_ARM}${LEGS}<path
      d="M54 26c-2 3-2 5 0 6 2-1 2-3 0-6z"
    />`,
  /** Tilted, with a question mark: no such page. */
  lost: html`<g transform="rotate(-6 32 50)">
      ${BODY}<path d="M24 46v.01M40 46v.01" /><path
        d="M30 53c1-1 3-1 4 0"
      />${BLUSH}${LEFT_ARM}${RIGHT_ARM}${LEGS}
    </g>
    <path d="M62 16c0-4 6-4 6 0 0 3-3 3-3 6M65 27v.01" />`,
  /** Smiling, with a medal: well done. */
  medal: html`${BODY}<path
      d="M21 47c1.5-2.5 4.5-2.5 6 0M37 47c1.5-2.5 4.5-2.5 6 0"
    /><path
      d="M27.5 52c2.5 3 6.5 3 9 0"
    />${BLUSH}${LEFT_ARM}${RIGHT_ARM}${LEGS}<path d="M26 60l6 6 6-6" /><circle
      class="tint"
      cx="32"
      cy="69"
      r="3.5"
    />`,
} as const;

export type DumplingPose = keyof typeof POSES;

export type DumplingSize = 36 | 44 | 64 | 88 | 96 | 110;

/**
 * `size` is the width in pixels. The width and height are on the drawing
 * itself, so the page keeps its place before the styles load, and so are
 * the line and fill: without the stylesheet it is still a line drawing,
 * not a black shape.
 */
export function dumpling(
  pose: DumplingPose,
  size: DumplingSize = 96,
): SafeHtml {
  // Thin lines vanish when the drawing is small.
  const small = size <= 44;
  return html`<svg
    class="${small ? 'dumpling small' : 'dumpling'}"
    viewBox="-10 0 90 94"
    width="${size}"
    height="${Math.round(size * 1.05)}"
    fill="none"
    stroke="currentColor"
    stroke-width="${small ? '3.2' : '2.2'}"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    ${POSES[pose]}
  </svg>`;
}
