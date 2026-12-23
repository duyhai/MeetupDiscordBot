import {
  Comfort,
  COMFORTS,
} from '../lib/repositories/postgresFeedbackRepository.js';
import { SafeHtml, html } from './html.js';

/**
 * The answers to "Would you be comfortable with them hosting on their
 * own?", worded once for the form, its review and leadership's pages.
 * `tone` is the badge's colour class.
 */
export const COMFORT_LABELS: Record<
  Comfort,
  { label: string; hint: string; tone: 'ok' | 'info' | 'attn' }
> = {
  yes: { label: 'Yes', hint: 'They are ready', tone: 'ok' },
  support: {
    label: 'With some support',
    hint: 'They would do well with someone to help',
    tone: 'info',
  },
  'not-yet': {
    label: 'Not yet',
    hint: 'They should co-host again first',
    tone: 'attn',
  },
  absent: {
    label: "They didn't come",
    hint: 'They were listed as a host but were not there',
    tone: 'attn',
  },
};

export function comfortBadge(answer: Comfort): SafeHtml {
  const { label, tone } = COMFORT_LABELS[answer];
  return html`<span class="badge ${tone}">${label}</span>`;
}

export const isComfort = (value: string): value is Comfort =>
  (COMFORTS as readonly string[]).includes(value);
