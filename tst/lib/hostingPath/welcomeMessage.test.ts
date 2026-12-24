import { describe, expect, it, vi } from 'vitest';

import {
  sendWelcome,
  welcomeText,
} from '../../../src/lib/hostingPath/welcomeMessage.js';

const LINK = 'https://example.org/host/path';
// Wednesday 2026-12-23, noon Pacific.
const NOW = new Date('2026-12-23T20:00:00Z');
/** 7 PM Pacific the evening before NOW. */
const LAST_NIGHT = '2026-12-23T03:00:00.000Z';
const text = (title: string, dateTime = LAST_NIGHT, now = NOW) =>
  welcomeText({ title, dateTime }, LINK, now);

describe('welcomeText', () => {
  it('is the approved text, with the event and the link', () => {
    expect(text('Sample noodle night')).toBe(
      "Hi! Thank you for co-hosting Sample noodle night yesterday. Events like this only happen because people like you step up, and we're glad to have you hosting with us. When you're ready for the next one, you can see where you are and pick another event to co-host here: https://example.org/host/path. If you have a question, ask in the hosts channel and one of us will help 😄",
    );
  });

  it('changes only "yesterday" to the date when it goes out later', () => {
    const late = text('Sample hike', '2026-12-22T03:00:00.000Z');
    expect(late).toBe(
      text('Sample hike').replace('yesterday', 'on Monday, December 21'),
    );
  });

  it('goes by Pacific days, also across a daylight-saving change', () => {
    // 11:59 PM Tuesday, 12:01 AM Tuesday, then 11:59 PM Monday.
    expect(text('A', '2026-12-23T07:59:00Z')).toContain('A yesterday.');
    expect(text('A', '2026-12-22T08:01:00Z')).toContain('A yesterday.');
    expect(text('A', '2026-12-22T07:59:00Z')).toContain('on Monday');
    // The clocks went back on Sunday 2026-11-01: a 25-hour day. The event
    // began half past midnight on that Sunday.
    expect(
      text('A', '2026-11-01T07:30:00Z', new Date('2026-11-03T03:30:00Z')),
    ).toContain('A yesterday.');
    // Saturday evening, read on Sunday morning.
    expect(
      text('A', '2026-11-01T02:00:00Z', new Date('2026-11-01T18:00:00Z')),
    ).toContain('A yesterday.');
  });

  it('shows the name as typed, on one line, and pings nobody', () => {
    const shown = text('**Big** _night_\n# @everyone [x](https://e.org)');
    expect(shown).toContain('\\*\\*Big\\*\\* \\_night\\_ # @\u200beveryone');
    expect(shown).not.toContain('\n');
    expect(shown).not.toContain('@everyone');
    expect(shown).not.toContain(' [x](');
  });

  it('cuts a very long name, never through an emoji', () => {
    const shown = text('😄'.repeat(300));
    expect(shown).toContain(`co-hosting ${'😄'.repeat(99)}… yesterday`);
    expect(text('n'.repeat(100))).toContain(`${'n'.repeat(100)} yesterday`);
    // Discord refuses a message over 2,000 characters.
    expect(text('*'.repeat(500)).length).toBeLessThan(2000);
  });

  it('takes nothing in a name as part of the text', () => {
    expect(text('Pay {link} $& {when}')).toContain(
      'co-hosting Pay {link} $& {when} yesterday',
    );
  });

  it('says nothing about feedback, and has no em-dash', () => {
    expect(text('Sample hike')).not.toMatch(/feedback|answer|leadership|—/i);
  });
});

describe('sendWelcome', () => {
  const EVENT = { title: 'Sample hike', dateTime: LAST_NIGHT };

  it('messages the linked Discord account', async () => {
    const send = vi.fn(async () => undefined);
    const discordIdFor = vi.fn(async () => 'd3');
    await sendWelcome({ discordIdFor, send }, '3', EVENT, LINK, NOW);
    expect(discordIdFor).toHaveBeenCalledWith('3');
    expect(send.mock.calls).toEqual([['d3', welcomeText(EVENT, LINK, NOW)]]);
  });

  it('sends nothing without a linked Discord account', async () => {
    const send = vi.fn(async () => undefined);
    await sendWelcome(
      { discordIdFor: async () => undefined, send },
      '3',
      EVENT,
      LINK,
      NOW,
    );
    expect(send).not.toHaveBeenCalled();
  });
});
