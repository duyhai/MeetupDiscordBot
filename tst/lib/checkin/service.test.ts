import { describe, expect, it } from 'vitest';

import {
  CheckinEvent,
  acceptedAnswers,
  allowedAnswers,
  buildCheckinView,
  canFinish,
  leftToMark,
  canUndo,
  countsOnOpening,
  phaseOf,
} from '../../../src/lib/checkin/service.js';
import type {
  CheckinAnswer,
  CheckinMark,
} from '../../../src/lib/checkin/types.js';
import { buildEventRsvps } from '../../../src/lib/fees/rsvpRead.js';

// Invented people. 4242 hosts; 4343 co-hosts.
const START = new Date('2026-12-13T02:00:00Z');
const END = new Date('2026-12-13T04:00:00Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const HOST = '4242';
const NAMES = ['Ana', 'Bao', 'Dao', 'Hana', 'Jun', 'Kai', 'Linh', 'Mei'];
const id = (name: string) => String(1001 + NAMES.indexOf(name));

function event(
  over: { going?: string[]; guests?: Record<string, number> } = {},
): CheckinEvent {
  const going = over.going ?? NAMES;
  return {
    ...buildEventRsvps({
      title: 'Sample Dumpling Night',
      startsAt: START,
      eventUrl: 'https://www.meetup.com/sample/events/900/',
      hosts: [
        { meetupMemberId: HOST, name: 'Sample Dee' },
        { meetupMemberId: '4343', name: 'Sample Cho' },
      ],
      rsvps: [
        {
          meetupMemberId: HOST,
          name: 'Sample Dee',
          status: 'going',
          guests: 0,
        },
        ...going.map((name) => ({
          meetupMemberId: id(name),
          name: `Sample ${name}`,
          status: 'going' as const,
          guests: over.guests?.[name] ?? 0,
        })),
        {
          meetupMemberId: '1999',
          name: 'Sample Waiting',
          status: 'waitlist',
          guests: 0,
        },
      ],
    }),
    eventId: '900',
    endsAt: END,
    venue: null,
  };
}

const mark = (name: string, answer: CheckinAnswer): CheckinMark => ({
  eventId: '900',
  memberId: name === 'Dee' ? HOST : id(name),
  answer,
  markedBy: HOST,
  markedAt: START,
});

function view(
  over: {
    marks?: CheckinMark[];
    unchecked?: string[];
    noPhoto?: string[];
    finished?: boolean;
    now?: Date;
    event?: CheckinEvent;
    notes?: Parameters<typeof buildCheckinView>[0]['notes'];
    names?: Map<string, string>;
  } = {},
) {
  const unchecked = over.unchecked ?? ['Ana', 'Kai', 'Mei'];
  return buildCheckinView({
    eventId: '900',
    event: over.event ?? event(),
    marks: over.marks ?? [],
    checked: new Set([
      HOST,
      ...NAMES.filter((n) => !unchecked.includes(n)).map(id),
    ]),
    state: {
      eventId: '900',
      finishedAt: over.finished ? END : null,
      finishedBy: over.finished ? HOST : null,
    },
    photos: new Set(
      NAMES.filter((n) => !(over.noPhoto ?? []).includes(n)).map(id),
    ),
    notes: over.notes,
    names: over.names,
    now: over.now ?? START,
  });
}
const names = (people: { name: string }[]) =>
  people.map((p) => p.name.replace('Sample ', ''));

describe('phaseOf', () => {
  it.each([
    [-HOUR - 1, 'before'],
    [-HOUR, 'open'],
    [0, 'open'],
    [2 * HOUR - 1, 'open'],
    [2 * HOUR, 'after'],
    [2 * HOUR + 7 * DAY - 1, 'after'],
    [2 * HOUR + 7 * DAY, 'closed'],
  ])('%i ms from the start is %s', (offset, phase) => {
    expect(phaseOf(START, END, new Date(START.getTime() + offset))).toBe(phase);
  });
});

describe('buildCheckinView', () => {
  it('splits the going list: not yet photo-checked first, everyone else after, each by name', () => {
    const v = view();
    expect(names(v.photoCheck)).toEqual(['Ana', 'Kai', 'Mei']);
    expect(names(v.others)).toEqual([
      'Bao',
      'Dao',
      'Dee',
      'Hana',
      'Jun',
      'Linh',
    ]);
    expect(v.total).toBe(9);
    expect(v.marked).toBe(0);
    expect(names(v.unmarked)).toHaveLength(9);
    expect(v.opensAt).toEqual(new Date(START.getTime() - HOUR));
    expect(v.closesAt).toEqual(new Date(END.getTime() + 7 * DAY));
  });

  it('a host is never on the photo check of their own event, and the waitlist is not on the page', () => {
    const v = buildCheckinView({
      eventId: '900',
      event: event(),
      marks: [],
      checked: new Set(),
      state: { eventId: '900', finishedAt: null, finishedBy: null },
      photos: new Set(),
      now: START,
    });
    expect(names(v.others)).toEqual(['Dee']);
    expect(v.photoCheck).toHaveLength(8);
    expect(JSON.stringify(v)).not.toContain('Sample Waiting');
  });

  it('someone answered "matches" here stays in the photo check, though they are now photo-checked', () => {
    const v = view({
      marks: [mark('Ana', 'matched')],
      unchecked: ['Kai', 'Mei'],
    });
    expect(names(v.photoCheck)).toEqual(['Ana', 'Kai', 'Mei']);
    expect(v.photoCheck[0].mark?.answer).toBe('matched');
  });

  it('counts guests as a tag on the member, not as people to mark', () => {
    const v = view({ event: event({ guests: { Dao: 2 } }) });
    expect(v.others.find((p) => p.name === 'Sample Dao')?.guests).toBe(2);
    expect(v.total).toBe(9);
  });

  it('counts here and no-shows from marks only: nobody is assumed to have come', () => {
    const v = view({
      marks: [
        mark('Ana', 'matched'),
        mark('Kai', 'not-sure'),
        mark('Bao', 'here'),
        mark('Linh', 'no-show'),
      ],
      finished: true,
    });
    expect(v.here).toBe(3);
    expect(v.noShows).toBe(1);
    expect(v.marked).toBe(4);
    expect(names(v.unmarked)).toEqual(['Mei', 'Dao', 'Dee', 'Hana', 'Jun']);
    expect(v.finished).toBe(true);
  });

  it('a marked member who left the going list is shown apart and not counted', () => {
    const v = view({
      event: event({ going: NAMES.filter((n) => n !== 'Bao') }),
      marks: [mark('Bao', 'here'), mark('Jun', 'here')],
      names: new Map([[id('Bao'), 'Sample Bao']]),
    });
    expect(names(v.leftList)).toEqual(['Bao']);
    expect(names([...v.photoCheck, ...v.others])).not.toContain('Bao');
    expect(v.total).toBe(8);
    expect(v.here).toBe(1);
  });

  it('a member who left with no stored name is "A member"', () => {
    const v = view({
      event: event({ going: ['Ana'] }),
      marks: [mark('Bao', 'no-show')],
    });
    expect(v.leftList[0].name).toBe('A member');
  });

  it('knows who has no photo, who a note was sent about, and how many not-on-the-list notes went', () => {
    const v = view({
      noPhoto: ['Mei'],
      notes: [
        { id: '1', kind: 'not-sure', memberId: id('Kai') },
        { id: '2', kind: 'not-on-list', memberId: null },
        { id: '3', kind: 'not-on-list', memberId: null },
        { id: '4', kind: 'not-on-list-add', memberId: null },
      ],
    });
    expect(v.photoCheck.map((p) => [p.name, p.hasPhoto, p.noted])).toEqual([
      ['Sample Ana', true, false],
      ['Sample Kai', true, true],
      ['Sample Mei', false, false],
    ]);
    expect(v.notOnListNotes).toBe(2);
    // The only one words can be added to.
    expect(v.newestNote).toBe('3');
    expect(view().newestNote).toBeNull();
  });
});

describe('allowedAnswers', () => {
  it('photo check with a photo: matches, not sure, no-show', () => {
    expect(allowedAnswers(view(), id('Ana'), HOST)).toEqual([
      'matched',
      'not-sure',
      'no-show',
    ]);
  });

  it('photo check with no photo, and everyone else: here or no-show', () => {
    const v = view({ noPhoto: ['Mei'] });
    expect(allowedAnswers(v, id('Mei'), HOST)).toEqual(['here', 'no-show']);
    expect(allowedAnswers(v, id('Bao'), HOST)).toEqual(['here', 'no-show']);
  });

  it('nobody marks themself, as here or as a no-show; someone else can', () => {
    expect(allowedAnswers(view(), HOST, HOST)).toEqual([]);
    expect(allowedAnswers(view(), HOST, '4343')).toEqual(['here', 'no-show']);
    // The same when their own row is in the photo check.
    expect(allowedAnswers(view(), id('Ana'), id('Ana'))).toEqual([]);
  });

  it('nothing before check-in opens, after it closes, or for someone not on the list', () => {
    const early = view({ now: new Date(START.getTime() - 2 * HOUR) });
    const late = view({ now: new Date(END.getTime() + 8 * DAY) });
    expect(allowedAnswers(early, id('Ana'), HOST)).toEqual([]);
    expect(allowedAnswers(late, id('Ana'), HOST)).toEqual([]);
    expect(allowedAnswers(view(), '1999', HOST)).toEqual([]);
  });

  it('the same answers after the event, until it closes', () => {
    const after = view({ now: new Date(END.getTime() + DAY) });
    expect(allowedAnswers(after, id('Bao'), HOST)).toEqual(['here', 'no-show']);
  });
});

describe('acceptedAnswers', () => {
  const all = ['here', 'matched', 'not-sure', 'no-show'];

  it('takes the other answers too for someone with a photo: the page may be older than their photo check', () => {
    expect(acceptedAnswers(view(), id('Bao'), HOST)).toEqual(all);
    expect(acceptedAnswers(view(), id('Ana'), HOST)).toEqual(all);
  });

  it('never a photo answer with no photo, or about a host of the event', () => {
    const v = view({ noPhoto: ['Mei', 'Bao'] });
    expect(acceptedAnswers(v, id('Mei'), HOST)).toEqual(['here', 'no-show']);
    expect(acceptedAnswers(v, id('Bao'), HOST)).toEqual(['here', 'no-show']);
    expect(acceptedAnswers(view(), HOST, '4343')).toEqual(['here', 'no-show']);
  });

  it('nothing where the page offers nothing: themself, too early, closed, not on the list', () => {
    const early = view({ now: new Date(START.getTime() - 2 * HOUR) });
    const late = view({ now: new Date(END.getTime() + 8 * DAY) });
    expect(acceptedAnswers(view(), id('Ana'), id('Ana'))).toEqual([]);
    expect(acceptedAnswers(early, id('Ana'), HOST)).toEqual([]);
    expect(acceptedAnswers(late, id('Ana'), HOST)).toEqual([]);
    expect(acceptedAnswers(view(), '1999', HOST)).toEqual([]);
  });
});

describe('countsOnOpening', () => {
  it("only a host's own unmarked row, from an hour before the start until the end", () => {
    const at = (now: Date) => countsOnOpening(view({ now }), HOST);
    expect(at(new Date(START.getTime() - HOUR - 1))).toBe(false);
    expect(at(new Date(START.getTime() - HOUR))).toBe(true);
    expect(at(new Date(END.getTime() - 1))).toBe(true);
    // Opened after the event, or a week later: not proof of being there.
    expect(at(END)).toBe(false);
    expect(at(new Date(END.getTime() + 8 * DAY))).toBe(false);
  });

  it('nobody else: a person going, a co-host who is not on the list, someone unknown', () => {
    expect(countsOnOpening(view(), id('Bao'))).toBe(false);
    expect(countsOnOpening(view(), '4343')).toBe(false);
    expect(countsOnOpening(view(), '8001')).toBe(false);
  });

  it('not when they are marked already, nor once check-in is finished', () => {
    expect(
      countsOnOpening(view({ marks: [mark('Dee', 'no-show')] }), HOST),
    ).toBe(false);
    expect(countsOnOpening(view({ finished: true }), HOST)).toBe(false);
  });
});

describe('canUndo', () => {
  it('a mark can be taken away until Finish; after that only changed', () => {
    expect(canUndo(view(), id('Ana'))).toBe(true);
    expect(canUndo(view({ finished: true }), id('Ana'))).toBe(false);
    expect(
      canUndo(view({ now: new Date(END.getTime() + 8 * DAY) }), id('Ana')),
    ).toBe(false);
    expect(canUndo(view(), '1999')).toBe(false);
  });
});

describe('canFinish', () => {
  const everyone = [...NAMES, 'Dee'].map((n) => mark(n, 'here'));
  const after = new Date(END.getTime() + HOUR);

  it('is too early until the event ends', () => {
    expect(canFinish(view({ marks: everyone }), HOST)).toEqual({
      ok: false,
      reason: 'too-early',
    });
  });

  it('needs everyone marked', () => {
    expect(
      canFinish(view({ marks: everyone.slice(1), now: after }), HOST),
    ).toEqual({
      ok: false,
      reason: 'unmarked',
    });
    expect(canFinish(view({ marks: everyone, now: after }), HOST)).toEqual({
      ok: true,
    });
  });

  it("the viewer's own unmarked row does not hold Finish back; anyone else's does", () => {
    const allButDee = NAMES.map((n) => mark(n, 'here'));
    const v = view({ marks: allButDee, now: after });
    expect(v.unmarked.map((p) => p.memberId)).toEqual([HOST]);
    expect(canFinish(v, HOST)).toEqual({ ok: true });
    expect(leftToMark(v, HOST)).toEqual([]);
    // The co-host can mark the host, so for them it is still to do.
    expect(canFinish(v, '4343')).toEqual({ ok: false, reason: 'unmarked' });
    expect(leftToMark(v, '4343').map((p) => p.memberId)).toEqual([HOST]);
    // And the host is still counted as neither.
    expect(v.here).toBe(NAMES.length);
    expect(v.marked).toBe(NAMES.length);
  });

  it('is refused once closed, and when nobody is on the list', () => {
    expect(
      canFinish(
        view({ marks: everyone, now: new Date(END.getTime() + 8 * DAY) }),
        HOST,
      ),
    ).toEqual({ ok: false, reason: 'closed' });
    const empty = buildCheckinView({
      eventId: '900',
      event: {
        ...buildEventRsvps({
          title: 'T',
          startsAt: START,
          eventUrl: 'https://www.meetup.com/e/',
          hosts: [],
          rsvps: [],
        }),
        eventId: '900',
        endsAt: END,
        venue: null,
      },
      marks: [],
      checked: new Set(),
      state: { eventId: '900', finishedAt: null, finishedBy: null },
      photos: new Set(),
      now: after,
    });
    expect(canFinish(empty, HOST)).toEqual({ ok: false, reason: 'nobody' });
  });
});

describe('what the view carries for the page', () => {
  it('knows whose "not sure" note is on record, and when photos cannot be read', () => {
    const marks = [mark('Ana', 'not-sure'), mark('Kai', 'not-sure')];
    const v = buildCheckinView({
      eventId: '900',
      event: event(),
      marks,
      checked: new Set(),
      state: { eventId: '900', finishedAt: null, finishedBy: null },
      photos: new Set(),
      notes: [
        { id: '1', kind: 'not-sure', memberId: id('Ana') },
        { id: '2', kind: 'pass-on', memberId: id('Kai') },
      ],
      photosDown: true,
      now: START,
    });
    const told = (name: string) =>
      [...v.photoCheck, ...v.others].find((p) => p.memberId === id(name))
        ?.notSureTold;
    expect(told('Ana')).toBe(true);
    expect(told('Kai')).toBe(false);
    expect(v.photosDown).toBe(true);
    expect(view().photosDown).toBe(false);
  });
});
