import { describe, expect, it } from 'vitest';

import { askedAgo } from '../../../src/web/host/cohostKit.js';

describe('askedAgo', () => {
  it.each([
    // Monday, 9:15 am Pacific.
    ['2026-10-05T07:00:00Z', '2026-10-05T16:15:00Z', 'asked today'],
    ['2026-10-05T06:45:00Z', '2026-10-05T16:15:00Z', 'asked yesterday'],
    ['2026-10-03T17:15:00Z', '2026-10-05T16:15:00Z', 'asked 2 days ago'],
    // Already Monday in UTC, still Sunday here.
    ['2026-10-05T00:30:00Z', '2026-10-05T05:00:00Z', 'asked today'],
    // Over the nights the clocks change: 23 and 25 hours.
    ['2027-03-14T08:30:00Z', '2027-03-15T07:30:00Z', 'asked yesterday'],
    ['2026-11-01T07:30:00Z', '2026-11-02T08:30:00Z', 'asked yesterday'],
    // Two clocks that differ a little.
    ['2026-10-06T08:00:00Z', '2026-10-05T16:15:00Z', 'asked today'],
  ])('%s, read at %s: %s', (then, now, words) => {
    expect(askedAgo(new Date(then), new Date(now))).toBe(words);
  });
});
