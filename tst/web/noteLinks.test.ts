/**
 * Links inside a note, against the real stylesheet: a plain link takes the
 * note's own ink, a link drawn as a button keeps the button's (its pairs are
 * measured in contrast.test.ts).
 */
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { HostEvent } from '../../src/lib/hosts/hostEvents.js';
import { recreateOffer } from '../../src/web/host/announcePage.js';
import { STYLE } from '../../src/web/pages.js';

interface Rule {
  selectorText?: string;
  style?: { getPropertyValue(name: string): string };
}
interface El {
  matches(selector: string): boolean;
}
/** The little of a parsed page that is used here (no DOM types in this project). */
interface Win {
  document: {
    querySelector(selector: string): El | null;
    styleSheets: { cssRules: Iterable<Rule> }[];
  };
}

const event: HostEvent = {
  id: '1',
  title: 'Sample dinner',
  dateTime: '2026-11-10T19:00:00-08:00',
  eventUrl: 'https://www.meetup.com/g/events/1/',
  type: 'food',
  counted: true,
  hosts: [{ id: '4242', name: 'Sample Ann' }],
};

/** The `color` that each `.note … a` rule gives this link. */
function noteColors(note: string, link: string): string[] {
  const { document } = new JSDOM(
    `<style>${STYLE.value}</style><main>${note}</main>`,
  ).window as Win;
  const a = document.querySelector(link);
  if (!a) {
    throw new Error(`no ${link} in the note`);
  }
  return [...document.styleSheets[0].cssRules]
    .filter((r) => /\.note\b.*\ba\b/.test(r.selectorText ?? ''))
    .filter((r) => a.matches(r.selectorText ?? ''))
    .map((r) => r.style?.getPropertyValue('color') ?? '')
    .filter((color) => color !== '');
}

describe('links in a note', () => {
  it('"Recreate and announce" keeps the button’s own text colour', () => {
    const note = recreateOffer(event, { ok: true } as never).value;
    expect(noteColors(note, '.note a.button')).toEqual([]);
  });

  it('so does an outlined button, as on a finished check-in', () => {
    expect(
      noteColors(
        '<div class="note"><a class="button ghost" href="#">Change a mark</a></div>',
        '.note a.button',
      ),
    ).toEqual([]);
  });

  it('a plain link still takes the note’s ink', () => {
    const note = recreateOffer(event, undefined).value;
    expect(noteColors(note, '.note a')).toEqual(['inherit']);
  });

  it('the rule weighs what it did, so no other rule for links changes place', () => {
    expect(STYLE.value).toContain(
      '\n.note a:where(:not(.button)){color:inherit}',
    );
  });
});
