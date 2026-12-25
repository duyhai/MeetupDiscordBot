import { describe, expect, it } from 'vitest';

import {
  OutcomeLinks,
  cohostOutcomeText,
  eventOutcomeText,
} from '../../../src/lib/hostingPath/outcomeMessages.js';

const LINKS: OutcomeLinks = {
  newEvent: 'https://example.org/host/create',
  openEvents: 'https://example.org/host/path/cohost',
  ownEvent: (id) => `https://example.org/host/requests/${id}`,
  ownCohost: (id) => `https://example.org/host/path/cohost/request?id=${id}`,
};
const ON_MEETUP = 'https://www.meetup.com/g/events/311/';
const REASON = 'We already have a dinner that night.';
const request = {
  id: '3',
  title: 'Sample dinner',
  eventUrl: ON_MEETUP,
  denyReason: REASON,
};
const event = (
  outcome: 'published' | 'denied',
  mayInvite = true,
  over: Partial<typeof request> = {},
) => eventOutcomeText(outcome, { ...request, ...over }, mayInvite, LINKS);
const cohost = (
  outcome: 'lapsed' | 'cancelled',
  mayInvite = true,
  title: string | undefined = 'Sample dinner',
) => cohostOutcomeText(outcome, '7', title, mayInvite, LINKS);

/** The owner reads these word for word: a change here needs a new look. */
describe('the outcome messages, word for word', () => {
  it('approved', () => {
    expect(event('published')).toBe(
      // eslint-disable-next-line @stylistic/max-len -- one message, one line
      `Good news: your event "Sample dinner" is approved and on Meetup. You are its host there, so please check the details and RSVP settings: ${ON_MEETUP} 🎉`,
    );
    expect(event('published', false)).toBe(event('published'));
  });

  it('approved, when the address on Meetup is not known', () => {
    expect(event('published', true, { eventUrl: null })).toContain(
      'https://example.org/host/requests/3',
    );
  });

  it('denied: what they can do next and whom to ask', () => {
    expect(event('denied')).toBe(
      'Your event "Sample dinner" was not approved this time. The 1.5 Leadership Team wrote: "We already have a dinner that night." You can change your plan and send a new request here: https://example.org/host/create. If you have a question, message anyone on the 1.5 Leadership Team.',
    );
  });

  it('denied, for someone suspended: nothing about a new request', () => {
    expect(event('denied', false)).toBe(
      'Your event "Sample dinner" was not approved. The 1.5 Leadership Team wrote: "We already have a dinner that night." See your request: https://example.org/host/requests/3. If you have a question, message anyone on the 1.5 Leadership Team.',
    );
  });

  it('denied without a written reason says nothing about one', () => {
    [null, '  '].forEach((denyReason) => {
      expect(event('denied', true, { denyReason })).toContain(
        'was not approved this time. You can change',
      );
    });
  });

  it('closed without an answer', () => {
    expect(cohost('lapsed')).toBe(
      'Your request to co-host "Sample dinner" closed because no host answered in time. Thank you for offering to help! Other events may need a co-host: https://example.org/host/path/cohost',
    );
    expect(cohost('lapsed', false)).toBe(
      'Your request to co-host "Sample dinner" closed because no host answered in time. See your request: https://example.org/host/path/cohost/request?id=7',
    );
  });

  it('the event was cancelled', () => {
    expect(cohost('cancelled')).toBe(
      'The event "Sample dinner" was cancelled, so it no longer needs a co-host. Thank you for offering to help! Other events may need one: https://example.org/host/path/cohost',
    );
    expect(cohost('cancelled', false)).toBe(
      'The event "Sample dinner" was cancelled, so it no longer needs a co-host. See your request: https://example.org/host/path/cohost/request?id=7',
    );
  });

  it('the event was cancelled and its title is not known', () => {
    expect(cohostOutcomeText('cancelled', '7', undefined, true, LINKS)).toBe(
      'The event you asked to co-host was cancelled, so it no longer needs a co-host. Thank you for offering to help! Other events may need one: https://example.org/host/path/cohost',
    );
  });
});

it('no em-dash, at most one emoji and only at the end', () => {
  const all = [true, false].flatMap((may) => [
    event('published', may),
    event('denied', may),
    cohost('lapsed', may),
    cohost('cancelled', may),
  ]);
  all.forEach((text) => {
    expect(text).not.toContain('\u2014');
    expect(text.replace(/ 🎉$/u, '')).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});

it('shows a title and a reason as typed, on one line, pinging nobody', () => {
  const typed = '**Big**\n@everyone [x](https://e.org)';
  const text = event('denied', true, { title: typed, denyReason: typed });
  expect(text).not.toMatch(/\n|@everyone| \[x\]\(/);
  expect(text.match(/\\\*\\\*Big/g)).toHaveLength(2);
});

it('keeps the whole reason, and stays under what Discord takes', () => {
  expect(event('denied', true, { denyReason: 'n'.repeat(500) })).toContain(
    `"${'n'.repeat(500)}"`,
  );
  const longest = { title: '*'.repeat(80), denyReason: '*'.repeat(500) };
  expect(event('denied', true, longest).length).toBeLessThan(2000);
});
