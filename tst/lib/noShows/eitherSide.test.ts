import { describe, expect, it } from 'vitest';

import { wasNotThere } from '../../../src/lib/noShows/attendance.js';
import {
  MeetupStatus,
  NoShowDecision,
  NoShowForgiveness,
  SiteAnswer,
  mergeNoShows,
  recordAfter,
} from '../../../src/lib/noShows/merge.js';

// The whole rule in one table: "If there is a no-show on either our site or
// Meetup, then it counts as a no-show", unless leadership says they were
// there, or it is forgiven. For the staff numbers and for attendance.

const AT = { eventId: '9005', memberId: '1001' };

/**
 * - `counts`: a no-show, and not attended.
 * - `asks`: the same, and leadership is asked about it.
 * - `forgiven`: no no-show, and still not attended.
 * - `cleared`: leadership found they were there. Attended when Meetup says so.
 * - `came`: nobody says they missed it.
 */
type Result = 'counts' | 'asks' | 'forgiven' | 'cleared' | 'came';
/** Nobody; a host or leadership forgave it; one of them took that back. */
type Forgave = 'nobody' | 'host' | 'leadership' | 'host-back' | 'lead-back';
const FORGAVE: readonly Forgave[] = [
  'nobody',
  'host',
  'leadership',
  'host-back',
  'lead-back',
];
type Row = [Result, Result, Result, Result, Result];

type Site = SiteAnswer | 'none';
type Meetup = MeetupStatus | 'none';
type Decided = 'open' | 'count' | 'were-there';

const CAME: readonly Site[] = ['here', 'matched', 'not-sure', 'came-anyway'];
const NO: Row = ['counts', 'forgiven', 'forgiven', 'counts', 'counts'];
const ASKS: Row = ['asks', 'forgiven', 'forgiven', 'asks', 'asks'];
const NOTHING: Row = ['came', 'came', 'came', 'came', 'came'];
const COUNTED: Row = ['counts', 'counts', 'forgiven', 'counts', 'counts'];
const CLEARED: Row = ['cleared', 'cleared', 'cleared', 'cleared', 'cleared'];

const TABLE: [Site, Meetup, Decided, Row][] = [
  ['no-show', 'no-show', 'open', NO],
  ['no-show', 'yes', 'open', NO],
  ['no-show', 'none', 'open', NO],
  ['none', 'no-show', 'open', NO],
  // They disagree: it counts at once, and leadership is asked.
  ['no-show', 'attended', 'open', ASKS],
  ['no-show', 'attended', 'count', COUNTED],
  ['no-show', 'attended', 'were-there', CLEARED],
  ...CAME.flatMap((site): [Site, Meetup, Decided, Row][] => [
    [site, 'no-show', 'open', ASKS],
    [site, 'no-show', 'count', COUNTED],
    [site, 'no-show', 'were-there', CLEARED],
    [site, 'yes', 'open', NOTHING],
    [site, 'none', 'open', NOTHING],
    [site, 'attended', 'open', NOTHING],
  ]),
  ['none', 'yes', 'open', NOTHING],
  ['none', 'none', 'open', NOTHING],
  ['none', 'attended', 'open', NOTHING],
  // A mark that says forgiven: only leadership's taking back undoes it.
  ...(['no-show', 'yes', 'none'] as const).map(
    (meetup): [Site, Meetup, Decided, Row] => [
      'forgiven',
      meetup,
      'open',
      ['forgiven', 'forgiven', 'forgiven', 'forgiven', 'counts'],
    ],
  ),
  [
    'forgiven',
    'attended',
    'open',
    ['forgiven', 'forgiven', 'forgiven', 'forgiven', 'asks'],
  ],
  // Excused on Meetup.
  ...(['none', 'no-show', 'forgiven'] as const).map(
    (site): [Site, Meetup, Decided, Row] => [
      site,
      'excused',
      'open',
      ['forgiven', 'forgiven', 'forgiven', 'forgiven', 'counts'],
    ],
  ),
  ...CAME.map((site): [Site, Meetup, Decided, Row] => [
    site,
    'excused',
    'open',
    ['forgiven', 'forgiven', 'forgiven', 'forgiven', 'asks'],
  ]),
];

const CASES = TABLE.flatMap(([site, meetup, decided, row]) =>
  row.map((result, i) => [site, meetup, decided, FORGAVE[i], result] as const),
);

describe('a no-show on either side counts', () => {
  it('the table has every pair of marks', () => {
    const open = TABLE.filter(([, , decided]) => decided === 'open');
    expect(new Set(open.map(([s, m]) => `${s}/${m}`)).size).toBe(7 * 5);
    expect(open).toHaveLength(7 * 5);
  });

  it.each(CASES)(
    'site %s, Meetup %s, leadership %s, forgiven by %s: %s',
    (site, meetup, decided, forgave, result) => {
      const decision: NoShowDecision | undefined =
        decided === 'open'
          ? undefined
          : {
              ...AT,
              counts: decided === 'count',
              meetupSaid: meetup === 'none' ? 'unmarked' : meetup,
              siteSaid: site === 'none' ? 'unmarked' : site,
            };
      // Counting it corrects our own mark.
      const answer = (decision ? recordAfter(decision) : site) as Site;
      const forgiveness: NoShowForgiveness | undefined =
        forgave === 'nobody'
          ? undefined
          : {
              ...AT,
              forgiven: !forgave.endsWith('back'),
              role: forgave.startsWith('host') ? 'host' : 'leadership',
            };
      const known = {
        meetup: meetup === 'none' ? undefined : meetup,
        site: answer === 'none' ? undefined : answer,
        decision,
        forgiveness,
      };
      const merged = mergeNoShows(
        known.meetup ? [{ ...AT, status: known.meetup }] : [],
        known.site ? [{ ...AT, answer: known.site }] : [],
        [],
        decision ? [decision] : [],
        forgiveness ? [forgiveness] : [],
      );
      expect({
        counted: merged.counted.length,
        asks: merged.differences.filter((d) => !d.decision).length,
        forgiven: merged.forgiven.length,
      }).toEqual({
        counted: result === 'counts' || result === 'asks' ? 1 : 0,
        asks: result === 'asks' ? 1 : 0,
        forgiven: result === 'forgiven' ? 1 : 0,
      });
      // Attendance starts from Meetup's yes and attended lists. Someone it
      // has as a no-show is on neither until Meetup itself is corrected.
      const onList = meetup === 'yes' || meetup === 'attended';
      expect(onList && !wasNotThere(known)).toBe(
        onList && (result === 'came' || result === 'cleared'),
      );
    },
  );
});
