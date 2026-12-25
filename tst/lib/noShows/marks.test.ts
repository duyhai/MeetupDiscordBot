import { describe, expect, it } from 'vitest';

import {
  LiveDecision,
  LiveForgiveness,
  LiveSide,
  MarkEntry,
  caseNow,
  countToDecide,
  markEntries,
  markEventIds,
} from '../../../src/lib/noShows/marks.js';
import type { SiteAnswer } from '../../../src/lib/noShows/merge.js';
import type {
  CountedEventRef,
  NoShowDifferencePayload,
  NoShowForgivenPayload,
  NoShowPayload,
} from '../../../src/lib/reports/types.js';
import { noShowCase, noShowPayload } from '../../web/routes/pageFakes.js';

const LEAD = '223456789012345678';
const AT = new Date('2026-10-06T23:10:00Z');

const event = (id: string) => ({
  id,
  title: `Sample ${id}`,
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
  dateTime: '2026-09-13T19:00:00-07:00',
});
const member = (id: string) => ({ id, name: `Sample ${id}`, memberUrl: '' });
const difference = (
  over: Partial<NoShowDifferencePayload> = {},
): NoShowDifferencePayload => ({
  event: event('9005'),
  member: member('1001'),
  meetupSays: 'no-show',
  siteSays: 'here',
  ...over,
});
const forgivenRow = (
  over: Partial<NoShowForgivenPayload> = {},
): NoShowForgivenPayload => ({
  event: event('9005'),
  member: member('1001'),
  by: 'leadership',
  meetupSays: 'no-show',
  siteSays: 'unmarked',
  ...over,
});
const report = (over: Partial<NoShowPayload> = {}) =>
  noShowPayload({ cases: [], ...over });
const counted = (source: CountedEventRef['source']) =>
  report({
    cases: [
      noShowCase(1, {
        member: member('1001'),
        counted: [{ ...event('9005'), source }],
      }),
    ],
  });
const who = { eventId: '9005', memberId: '1001' };
const decision = (over: Partial<LiveDecision> = {}): LiveDecision => ({
  ...who,
  counts: true,
  meetupSaid: 'no-show',
  siteSaid: 'here',
  by: LEAD,
  at: AT,
  version: 7,
  ...over,
});
const forgiveness = (over: Partial<LiveForgiveness> = {}): LiveForgiveness => ({
  ...who,
  forgiven: true,
  role: 'leadership',
  by: LEAD,
  at: AT,
  version: 3,
  ...over,
});
/** `answer`: our mark now; null for none. */
const live = (
  answer: SiteAnswer | null = 'here',
  over: Partial<LiveSide> = {},
): LiveSide => ({
  since: new Date('2026-01-01T00:00:00Z'),
  marks: answer ? [{ ...who, answer }] : [],
  decisions: [],
  forgiveness: [],
  ...over,
});
const only = (payload: NoShowPayload, side: LiveSide): MarkEntry => {
  const entries = markEntries(payload, side);
  expect(entries).toHaveLength(1);
  return entries[0];
};

describe('a difference, as it is now', () => {
  it('nobody decided it: it counts, and leadership is asked', () => {
    expect(only(report({ differences: [difference()] }), live())).toEqual({
      event: event('9005'),
      member: member('1001'),
      now: 'counted',
      inReport: 'counted',
      undecided: true,
      wasUndecided: true,
      behind: false,
      changed: false,
      meetupSays: 'no-show',
      siteSays: 'here',
      siteNow: 'here',
      differs: true,
      again: false,
      version: 0,
    });
  });

  it.each([
    [undefined, true, 'counted', false],
    [undefined, false, 'were-there', true],
    ['count', true, 'counted', false],
    ['count', false, 'were-there', true],
    ['were-there', false, 'were-there', false],
    ['were-there', true, 'counted', true],
  ] as [NoShowDifferencePayload['decision'], boolean, string, boolean][])(
    'the report has %s, the answer is count=%s: %s, behind %s',
    (inReport, counts, now, behind) => {
      const entry = only(
        report({ differences: [difference({ decision: inReport })] }),
        // Counting it corrected our record.
        live(counts ? 'no-show' : 'here', {
          decisions: [decision({ counts })],
        }),
      );
      expect(entry).toMatchObject({
        now,
        behind,
        undecided: false,
        changed: false,
        again: false,
        siteSays: 'here',
        siteNow: counts ? 'no-show' : 'here',
        version: 7,
      });
      expect(entry.decision?.by).toBe(LEAD);
    },
  );

  it('the host changed our mark after leadership counted it: it stands, and is asked again', () => {
    expect(
      only(
        report({ differences: [difference({ decision: 'count' })] }),
        live('matched', { decisions: [decision()] }),
      ),
    ).toMatchObject({ now: 'counted', again: true, siteSays: 'matched' });
  });

  it('our mark changed since the report: settled without anybody, or still asked', () => {
    const payload = report({ differences: [difference()] });
    expect(only(payload, live('no-show'))).toMatchObject({
      now: 'counted',
      behind: false,
      undecided: false,
      changed: true,
    });
    expect(only(payload, live('not-sure'))).toMatchObject({
      now: 'counted',
      undecided: true,
      changed: false,
      siteSays: 'not-sure',
    });
  });

  it('one that dropped out late still differs from Meetup, and waits', () => {
    expect(
      only(
        report({
          differences: [
            difference({ meetupSays: 'attended', siteSays: 'late-drop' }),
          ],
        }),
        live(null),
      ),
    ).toMatchObject({ now: 'waiting', undecided: true, siteNow: 'late-drop' });
  });
});

describe('a counted one, as it is now', () => {
  it.each<[CountedEventRef['source'], SiteAnswer | null, string, string]>([
    ['meetup', null, 'unmarked', 'no-show'],
    ['site', 'no-show', 'no-show', 'unmarked'],
    ['both', 'no-show', 'no-show', 'no-show'],
    ['late-drop', null, 'late-drop', 'unmarked'],
  ])(
    'from %s: counts, and can be forgiven',
    (source, answer, siteNow, meetupSays) => {
      expect(only(counted(source), live(answer))).toMatchObject({
        now: 'counted',
        behind: false,
        differs: false,
        siteNow,
        meetupSays,
      });
      for (const role of ['host', 'leadership'] as const) {
        expect(
          only(
            counted(source),
            live(answer, { forgiveness: [forgiveness({ role })] }),
          ),
        ).toMatchObject({
          now: 'forgiven',
          behind: true,
          changed: false,
          forgivenBy: role,
          version: 3,
        });
      }
    },
  );

  it('the host marked them here since: it still counts, and leadership is asked', () => {
    expect(only(counted('meetup'), live('here'))).toMatchObject({
      now: 'counted',
      differs: true,
      undecided: true,
      behind: false,
      changed: false,
    });
  });

  it('our mark was taken away since: nobody has a no-show there', () => {
    expect(only(counted('site'), live(null))).toMatchObject({
      now: 'none',
      changed: true,
    });
  });

  it('an event from before the switch: our mark does not count, and is still told', () => {
    const since = new Date('2026-09-20T00:00:00Z');
    expect(
      only(
        counted('meetup'),
        live('here', { since, decisions: [decision({ counts: false })] }),
      ),
    ).toMatchObject({ now: 'counted', siteSays: 'unmarked', siteNow: 'here' });
    expect(
      only(
        counted('meetup'),
        live('here', { since, forgiveness: [forgiveness()] }),
      ),
    ).toMatchObject({ now: 'forgiven' });
  });

  it('without a source (a report from Meetup alone) it is no entry', () => {
    expect(markEntries(counted(undefined), live())).toEqual([]);
  });
});

describe('a forgiven one, as it is now', () => {
  it('is in the report, taken back since, or excused on Meetup', () => {
    const payload = report({ forgiven: [forgivenRow()] });
    expect(
      only(payload, live(null, { forgiveness: [forgiveness()] })),
    ).toMatchObject({ now: 'forgiven', behind: false });
    expect(
      only(
        payload,
        live(null, { forgiveness: [forgiveness({ forgiven: false })] }),
      ),
    ).toMatchObject({ now: 'counted', behind: true, changed: false });
    expect(
      only(
        report({
          forgiven: [forgivenRow({ by: 'meetup', meetupSays: 'excused' })],
        }),
        live(null),
      ),
    ).toMatchObject({ now: 'forgiven', forgivenBy: 'meetup' });
  });

  it('a host who forgave at check-in, taken back by leadership', () => {
    const payload = report({
      forgiven: [forgivenRow({ by: 'host', siteSays: 'forgiven' })],
    });
    expect(only(payload, live('forgiven'))).toMatchObject({
      now: 'forgiven',
      forgivenBy: 'host',
    });
    expect(
      only(
        payload,
        live('forgiven', { forgiveness: [forgiveness({ forgiven: false })] }),
      ),
    ).toMatchObject({ now: 'counted' });
  });
});

describe('the lists', () => {
  it('names each person at an event once, and asks for each event once', () => {
    const payload = report({
      differences: [difference({ decision: 'count' })],
      forgiven: [forgivenRow({ event: event('9019') })],
      cases: counted('both').cases,
    });
    expect(markEntries(payload, live()).map((e) => e.event.id)).toEqual([
      '9005',
      '9019',
    ]);
    expect(markEventIds(payload)).toEqual(['9005', '9019']);
  });

  it('leaves out a stored entry without its ids', () => {
    const payload = report({
      differences: [null, {}, { event: event('1') }] as never,
      forgiven: 'x' as never,
    });
    expect(markEntries(payload, live())).toEqual([]);
  });

  it('counts what leadership is asked: no answer yet, or a newer mark', () => {
    const list = [difference()];
    expect(countToDecide(list, live())).toBe(1);
    expect(
      countToDecide(list, live('no-show', { decisions: [decision()] })),
    ).toBe(0);
    expect(countToDecide(list, live('here', { decisions: [decision()] }))).toBe(
      1,
    );
    expect(
      countToDecide(list, live('here', { forgiveness: [forgiveness()] })),
    ).toBe(0);
    expect(countToDecide(undefined, live())).toBe(0);
  });
});

describe('a case, as it is now', () => {
  const three = noShowCase(1, {
    member: member('1001'),
    classification: 'suspension',
    counted: ['9005', '9019', '9026'].map((id) => ({
      ...event(id),
      source: 'meetup' as const,
    })),
  });
  /** The report's own month has all three events, unless told otherwise. */
  let month = ['9005', '9019', '9026'];
  const after = (...ids: string[]) =>
    caseNow(
      three,
      markEntries(
        report({ cases: [three] }),
        live(null, {
          forgiveness: ids.map((eventId) => forgiveness({ eventId })),
        }),
      ),
      month,
    );

  it('loses what is forgiven, and is a warning with fewer than two', () => {
    expect(after()).toBe(three);
    expect(after('9005')).toMatchObject({
      classification: 'suspension',
      counted: [{ id: '9019' }, { id: '9026' }],
    });
    expect(after('9005', '9026')).toMatchObject({
      classification: 'warning',
      counted: [{ id: '9019' }],
    });
    expect(after('9005', '9019', '9026').counted).toEqual([]);
  });

  it('is gone when nothing of the month itself counts, however many older ones do', () => {
    month = ['9026'];
    expect(after('9005').counted).toHaveLength(2);
    expect(after('9026')).toMatchObject({
      classification: 'warning',
      counted: [],
    });
    expect(after('9005', '9026').counted).toEqual([]);
  });

  it('is only about that person', () => {
    const other = { ...three, member: member('1002') };
    const entries = markEntries(
      report({ cases: [three] }),
      live(null, { forgiveness: [forgiveness()] }),
    );
    expect(caseNow(other, entries, ['9005'])).toBe(other);
  });
});
