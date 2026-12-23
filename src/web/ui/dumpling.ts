/**
 * The dumpling: a small drawn character for friendly moments (a greeting,
 * a next step, a job done). Decorative: hidden from screen readers, drawn
 * in the page's own ink so it follows light, dark and every style. Never
 * on pages about no-shows, suspensions, bans or money owed.
 */
import { SafeHtml, html } from '../html.js';

const BODY = html`<path
    class="tint"
    d="M4 60C3 36 14 20 32 18c18 2 29 18 28 42 0 8-9 12-28 12S4 68 4 60z"
  /><path d="M17 27c3-7 8-7 10-1 2-7 8-7 10 0 2-6 7-6 10 1" />`;
const BLUSH = html`<circle class="blush" cx="18" cy="52" r="3.5" /><circle
    class="blush"
    cx="46"
    cy="52"
    r="3.5"
  />`;
const LEGS = html`<path d="M24 72v10M40 72v10M19 82h7M38 82h7" />`;
const LEFT_ARM = html`<path d="M5 54c-5 2-7 6-6 10" />`;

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
} as const;

export type DumplingPose = keyof typeof POSES;

export const dumpling = (pose: DumplingPose): SafeHtml =>
  html`<svg
    class="dumpling"
    viewBox="-10 0 90 94"
    width="96"
    height="101"
    aria-hidden="true"
    focusable="false"
  >
    ${POSES[pose]}
  </svg>`;
