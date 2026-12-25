import type { CountedEventRef } from '../lib/reports/types.js';
import { SafeHtml, html } from './html.js';

/**
 * Where a counted no-show was marked, as tags after its date. Nothing for a
 * report built from Meetup alone, which has no sources. In a table the words
 * of a tag may wrap: one that cannot makes the page wider than the screen.
 */
export function sourceTags(
  source: CountedEventRef['source'],
  { inTable = false } = {},
): SafeHtml | '' {
  const tag = (tone: 'neutral' | 'info', text: string) =>
    html`<span class="${`badge ${tone}${inTable ? ' wrap' : ''}`}"
      >${text}</span
    >`;
  switch (source) {
    case 'meetup':
      return html` ${tag('neutral', 'Meetup')}`;
    case 'site':
      return html` ${tag('info', 'Our site')}`;
    case 'both':
      return html` ${tag('info', 'Our site')} ${tag('neutral', 'Meetup')}`;
    case 'late-drop':
      return html` ${tag('neutral', 'Dropped out late')}`;
    default:
      return '';
  }
}
