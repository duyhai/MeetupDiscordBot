import { describe, expect, it } from 'vitest';

import {
  CheckinPageContext,
  checkinBody,
} from '../../../src/web/host/checkinPage.js';
import {
  ALL_MARKS,
  DAY,
  END,
  HOST_ID,
  HOUR,
  MID_MARKS,
  PEOPLE,
  Person,
  START,
  idOf,
  markOf,
  sampleEvent,
  sampleView,
} from './checkinFakes.js';
import { El, windowOf } from './checkinDom.js';

// What leadership sees after closing, and about someone who left the list.
// Invented people only.

const LEADER = '8001';
const CLOSED = new Date(END.getTime() + 8 * DAY);
const AFTER = new Date(END.getTime() + HOUR);
const BAO = idOf('Bao');
const withoutBao = sampleEvent({ going: PEOPLE.filter((n) => n !== 'Bao') });
const names = new Map([[BAO, 'Sample Bao']]);
const squash = (el: El | null | undefined) =>
  (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

function page(
  view: Parameters<typeof sampleView>[0],
  over: Partial<CheckinPageContext> = {},
) {
  const { document } = windowOf(
    checkinBody(sampleView(view), {
      csrfToken: 'tok',
      viewerId: LEADER,
      via: 'leadership',
      corrects: 'yes',
      ...over,
    }).value,
  );
  const row = (name: Person) =>
    document.getElementById(`p-${idOf(name)}`)?.parentElement ?? null;
  return {
    row,
    all: (selector: string) => [...document.querySelectorAll(selector)],
    /** Not the boxes only the page script opens. */
    pressable: () =>
      [...document.querySelectorAll('form, a, button')].filter(
        (el) => !el.closest('[hidden]'),
      ),
    words: squash(document.body),
    buttons: (name: Person) =>
      [...(row(name)?.querySelectorAll('button') ?? [])].map(squash),
    change: (name: Person) => row(name)?.querySelector('a[data-ci-change]'),
  };
}

describe('the closed page for leadership', () => {
  it('says they can correct a mark, and has a Change link on each mark that is there', () => {
    const p = page({ marks: MID_MARKS, now: CLOSED });
    expect(p.words).toContain(
      'It closed on Sat, Dec 19 at 8:00 PM, seven days after the event. Hosts cannot change a mark any more. You can, as leadership.',
    );
    expect(p.words).toContain(
      'It is saved as a late correction, with who changed it, when, and what it said before. Someone who was not marked stays that way.',
    );
    expect(p.words).not.toContain('message leadership');
    expect(p.all('a[data-ci-change]')).toHaveLength(MID_MARKS.length);
    expect(p.change('Linh')?.getAttribute('href')).toBe(
      `/host/events/900/checkin?change=${idOf('Linh')}#p-${idOf('Linh')}`,
    );
    expect(p.change('Jun')).toBeNull();
    expect(p.all('form')).toHaveLength(0);
  });

  it('Change opens Here and No-show for that person, saying what the page shows', () => {
    const p = page({ marks: MID_MARKS, now: CLOSED }, { change: idOf('Linh') });
    expect(p.buttons('Linh')).toEqual(['Here', 'No-show']);
    const form = p.row('Linh')?.querySelector('form');
    expect(form?.getAttribute('action')).toBe('/host/events/900/checkin/mark');
    expect(form?.querySelector('input[name=seen]')?.value).toBe('no-show');
    expect(form?.querySelector('input[name=_csrf]')?.value).toBe('tok');
    expect(p.all('form')).toHaveLength(1);
  });

  it('for a photo match it says that either answer takes the match back', () => {
    const ana = page(
      { marks: MID_MARKS, now: CLOSED },
      { change: idOf('Ana') },
    );
    expect(ana.buttons('Ana')).toEqual(['Here', 'No-show']);
    expect(squash(ana.row('Ana'))).toContain(
      'Either answer takes back the photo match made at this event.',
    );
    const kai = page(
      { marks: MID_MARKS, now: CLOSED },
      { change: idOf('Kai') },
    );
    expect(squash(kai.row('Kai'))).not.toContain('takes back');
  });

  it('a mark made after closing is tagged for everyone, and the one just made is said', () => {
    const late = { ...markOf('Linh', 'here', LEADER), markedAt: CLOSED };
    const marks = [
      ...MID_MARKS.filter((m) => m.memberId !== idOf('Linh')),
      late,
    ];
    const p = page({ marks, now: CLOSED }, { marked: idOf('Linh') });
    expect(squash(p.row('Linh')?.querySelector('[role=status]'))).toBe(
      'Sample Linh is marked here. This is saved as a late correction.',
    );
    expect(
      p
        .all('.badge')
        .map(squash)
        .filter((t) => t === 'Late correction'),
    ).toHaveLength(1);
    // A host sees the tag too, and nothing to press.
    const host = page(
      { marks, now: CLOSED },
      { viewerId: HOST_ID, via: 'host', corrects: undefined },
    );
    expect(host.words).toContain('Late correction');
    expect(host.words).toContain(
      'To correct a mark, message the Leadership Team on Discord.',
    );
    expect(host.pressable()).toHaveLength(0);
  });

  it("their own mark is somebody else's to correct", () => {
    const p = page(
      { marks: MID_MARKS, now: CLOSED },
      { viewerId: BAO, change: BAO },
    );
    expect(p.change('Bao')).toBeNull();
    expect(p.buttons('Bao')).toEqual([]);
    expect(squash(p.row('Bao'))).toContain(
      'This is you. Someone else on the Leadership Team can change your mark.',
    );
  });

  it('when Discord cannot say who they are: nothing to press, and why', () => {
    const p = page(
      { marks: MID_MARKS, now: CLOSED },
      { viewerId: HOST_ID, via: 'host', corrects: 'unsure', change: BAO },
    );
    expect(p.words).toContain(
      'Discord did not answer, so we cannot check that you are on the Leadership Team.',
    );
    expect(p.words).toContain(
      'You cannot change this now. Please try again in a minute.',
    );
    expect(p.pressable()).toHaveLength(0);
  });
});

describe('someone who left the list, for leadership', () => {
  it.each([
    ['during the event', START, false],
    ['after Finish', AFTER, true],
    ['after closing', CLOSED, true],
  ])('has a Change link %s', (_when, now, finished) => {
    const view = { event: withoutBao, marks: ALL_MARKS, names, now, finished };
    const p = page(view);
    expect(p.change('Bao')).not.toBeNull();
    expect(p.words).toContain('You can correct their mark, as leadership.');
    const open = page(view, { change: BAO });
    expect(open.buttons('Bao')).toEqual(['Here', 'No-show', 'Remove the mark']);
    expect(squash(open.row('Bao'))).toContain(
      'Removing the mark takes them off this page. It cannot be put back.',
    );
    const [answer, remove] = [
      ...(open.row('Bao')?.querySelectorAll('form') ?? []),
    ];
    expect(answer.querySelector('input[name=seen]')?.value).toBe('here');
    expect(remove.querySelector('input[name=answer]')?.value).toBe('');
    expect(remove.querySelector('input[name=seen]')?.value).toBe('here');
    // Sent as a plain form, so a refusal is a page that says why.
    expect(answer.hasAttribute('data-ci-mark')).toBe(false);
    expect(remove.hasAttribute('data-ci-mark')).toBe(false);
  });

  it('is shown when nobody else is on the list either, but not before check-in opens', () => {
    const view = { event: sampleEvent({ going: [] }), names };
    const marks = [markOf('Bao', 'no-show')];
    expect(page({ ...view, marks }).change('Bao')).not.toBeNull();
    const early = page({
      ...view,
      marks,
      now: new Date(START.getTime() - 2 * HOUR),
    });
    expect(early.words).not.toContain('No longer on the list');
  });

  it('after a change it says so, and after a removal too', () => {
    const view = { event: withoutBao, marks: MID_MARKS, names };
    expect(
      squash(
        page(view, { marked: BAO }).row('Bao')?.querySelector('[role=status]'),
      ),
    ).toBe('Sample Bao is marked here.');
    const gone = page(
      { event: withoutBao, marks: MID_MARKS.filter((m) => m.memberId !== BAO) },
      { removed: BAO },
    );
    expect(squash(gone.row('Bao'))).toContain('The mark was removed.');
    // Not when a mark is there (again).
    expect(page(view, { removed: BAO }).words).not.toContain('was removed');
  });

  it('a plain host still has nothing to press there', () => {
    const p = page(
      {
        event: withoutBao,
        marks: ALL_MARKS,
        names,
        now: AFTER,
        finished: true,
      },
      { viewerId: HOST_ID, via: 'host', corrects: undefined, change: BAO },
    );
    expect(p.row('Bao')).toBeNull();
    expect(p.words).toContain('No longer on the list (1)');
    expect(p.words).not.toContain('as leadership');
    const unsure = page(
      { event: withoutBao, marks: ALL_MARKS, names },
      { viewerId: HOST_ID, via: 'host', corrects: 'unsure' },
    );
    expect(unsure.words).toContain('Discord did not answer');
  });
});
