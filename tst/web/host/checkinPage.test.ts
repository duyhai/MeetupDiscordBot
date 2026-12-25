import { describe, expect, it } from 'vitest';

import {
  CheckinPageContext,
  checkinBody,
} from '../../../src/web/host/checkinPage.js';
import type { CheckinNoteRecord } from '../../../src/lib/checkin/types.js';
import { STYLE } from '../../../src/web/pages.js';
import {
  ALL_MARKS,
  DAY,
  END,
  COHOST_ID,
  HOST_ID,
  HOUR,
  MID_MARKS,
  PEOPLE,
  START,
  idOf,
  markOf,
  sampleEvent,
  sampleView,
} from './checkinFakes.js';
import { windowOf } from './checkinDom.js';

const ctx = (over: Partial<CheckinPageContext> = {}): CheckinPageContext => ({
  csrfToken: 'tok',
  viewerId: HOST_ID,
  via: 'host',
  ...over,
});
const AFTER = new Date(END.getTime() + HOUR);
const CLOSED = new Date(END.getTime() + 8 * DAY);

function page(
  view: Parameters<typeof sampleView>[0] = {},
  context: Partial<CheckinPageContext> = {},
) {
  const text = checkinBody(sampleView(view), ctx(context)).value;
  const { document } = windowOf(text);
  const all = (selector: string) => [...document.querySelectorAll(selector)];
  return {
    text,
    document,
    all,
    words: (document.body.textContent ?? '').replace(/\s+/g, ' '),
    labels: () =>
      all('button[aria-label]').map((b) => b.getAttribute('aria-label')),
    card: (name: (typeof PEOPLE)[number]) =>
      document.getElementById(`p-${idOf(name)}`)?.parentElement ?? null,
  };
}

describe('checkinBody at the door (C2)', () => {
  it('shows every going person exactly once, photo check first', () => {
    const p = page();
    for (const name of PEOPLE) {
      expect(p.all(`#p-${idOf(name)}`)).toHaveLength(1);
    }
    const headings = p
      .all('h2')
      .map((h) => h.textContent?.replace(/\s+/g, ' ').trim());
    expect(headings).toEqual([
      'Photo check (3)',
      'Everyone else (9)',
      'Finish',
    ]);
    expect(p.words).toContain('0 of 12 marked');
    expect(p.words).toContain(
      'We have not checked these people against their photo yet. When they arrive, see if they look like it.',
    );
    expect(p.words).toContain(
      'Mark each person Here or No-show. Only a host who opens this page is counted automatically.',
    );
  });

  it('every person has a Here and a No-show named with the person', () => {
    const labels = page().labels();
    for (const name of PEOPLE) {
      expect(labels).toContain(`Mark Sample ${name} as a no-show`);
    }
    expect(labels).toContain('Mark Sample Bao as here');
    expect(labels).toContain('Sample Ana is here and matches the photo');
    expect(labels).toContain('Sample Ana is here, not sure about the photo');
    // No photo on Meetup: no photo question, a plain Here.
    expect(labels).toContain('Mark Sample Riya as here');
    expect(labels).not.toContain('Sample Riya is here and matches the photo');
  });

  it('each button is a plain form post with the CSRF token and the member', () => {
    const p = page();
    const form = p.card('Bao')?.querySelector('form');
    expect(form?.getAttribute('method')).toBe('post');
    expect(form?.getAttribute('action')).toBe('/host/events/900/checkin/mark');
    expect(
      form?.querySelector('input[name=_csrf]')?.getAttribute('value'),
    ).toBe('tok');
    expect(
      form?.querySelector('input[name=memberId]')?.getAttribute('value'),
    ).toBe(idOf('Bao'));
    expect(
      [...(form?.querySelectorAll('button') ?? [])].map((b) => [
        b.getAttribute('type'),
        b.getAttribute('name'),
        b.getAttribute('value'),
        b.getAttribute('aria-pressed'),
      ]),
    ).toEqual([
      ['submit', 'answer', 'here', 'false'],
      ['submit', 'answer', 'no-show', 'false'],
    ]);
  });

  it('the photo is asked for from this event only, and a missing one says so', () => {
    const p = page();
    expect(p.card('Ana')?.querySelector('img')?.getAttribute('src')).toBe(
      `/host/events/900/checkin/photo/${idOf('Ana')}`,
    );
    expect(p.card('Ana')?.querySelector('img')?.getAttribute('alt')).toBe(
      'Meetup photo of Sample Ana',
    );
    expect(p.card('Riya')?.querySelector('img')).toBeNull();
    expect(p.card('Riya')?.textContent).toContain('No photo on Meetup');
    expect(p.card('Riya')?.textContent).toContain(
      'There is no photo to compare. Mark them like anyone else.',
    );
    expect(p.labels()).toContain('Tell leadership quietly about Sample Riya');
  });

  it('the header gives the day, the time and the venue; no venue is left out cleanly', () => {
    const squash = (el: { textContent: string | null } | null) =>
      (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
    expect(squash(page().document.querySelector('.ci-event'))).toBe(
      'Sample Dumpling NightSat, Dec 12 · 6:00 PM · Sample Noodle House',
    );
    const none = page({ event: sampleEvent({ venue: null }) });
    expect(squash(none.document.querySelector('.ci-event'))).toBe(
      'Sample Dumpling NightSat, Dec 12 · 6:00 PM',
    );
    const odd = page({ event: sampleEvent({ venue: '<b>Hall</b> & co' }) });
    expect(odd.text).not.toContain('<b>Hall');
    expect(squash(odd.document.querySelector('.ci-event'))).toContain(
      '· <b>Hall</b> & co',
    );
  });

  it('guests are a tag on the member', () => {
    expect(page().card('Dao')?.textContent).toContain('+1 guest');
  });

  it('Finish is closed until the event ends, and says when', () => {
    const p = page();
    const finish = p.all('section.ci-finish button');
    expect(finish).toHaveLength(1);
    expect(finish[0].textContent?.trim()).toBe('Finish opens at 8:00 PM');
    expect(finish[0].hasAttribute('disabled')).toBe(true);
    expect(p.all('form[action$="/finish"]')).toHaveLength(0);
  });

  it('the section about people who dropped out is not on the page', () => {
    const p = page({ marks: MID_MARKS });
    expect(p.words).not.toMatch(/dropped out|forgive/i);
  });

  it('never mentions bans, and never tells the host anything about Meetup marks', () => {
    for (const view of [
      {},
      { marks: MID_MARKS },
      { marks: ALL_MARKS, now: AFTER, finished: true },
      { now: CLOSED },
    ]) {
      const { words, text } = page(view);
      expect(text).not.toMatch(/\bban/i);
      expect(words).not.toMatch(/marked on Meetup|Copy these|attendance/i);
    }
  });

  it('escapes a name wherever it goes', () => {
    const p = page({
      event: sampleEvent({ rename: { Bao: '<b>"Bao"</b> & co' } }),
    });
    expect(p.text).not.toContain('<b>"Bao"');
    expect(p.card('Bao')?.querySelector('.ci-name')?.textContent).toBe(
      '<b>"Bao"</b> & co',
    );
    expect(p.labels()).toContain('Mark <b>"Bao"</b> & co as a no-show');
  });

  it("the viewer's own row has no buttons at all, and says who can mark them", () => {
    const p = page({ event: sampleEvent({ hostsGoing: true }) });
    const own = p.document.getElementById(`p-${HOST_ID}`)?.parentElement;
    expect([...(own?.querySelectorAll('button, a') ?? [])]).toEqual([]);
    expect(own?.textContent?.replace(/\s+/g, ' ')).toContain(
      'This is you. You cannot mark yourself: a co-host or leadership can.',
    );
    // The co-host, on the same page, is marked like anyone else.
    const other = p.document.getElementById(`p-${COHOST_ID}`)?.parentElement;
    expect(
      [...(other?.querySelectorAll('button') ?? [])].map((b) =>
        b.textContent?.trim(),
      ),
    ).toEqual(['Here', 'No-show']);
    // A host is never on the photo check of their own event.
    expect(p.all('h2')[0].textContent).toContain('Photo check (3)');
  });

  it('a mark someone else gave the viewer shows with no Change and no Undo', () => {
    const mine = {
      ...markOf('Bao', 'here', COHOST_ID),
      memberId: HOST_ID,
    };
    const p = page(
      { event: sampleEvent({ hostsGoing: true }), marks: [mine] },
      { marked: HOST_ID, change: HOST_ID },
    );
    const own = p.document.getElementById(`p-${HOST_ID}`)?.parentElement;
    expect(own?.textContent).toContain('Here');
    expect([...(own?.querySelectorAll('button, a') ?? [])]).toEqual([]);
  });

  describe('a host counted as here when they opened check-in', () => {
    const counted = {
      ...markOf('Bao', 'here', HOST_ID),
      memberId: HOST_ID,
      automatic: true as const,
    };
    const event = sampleEvent({ hostsGoing: true });
    const rowOf = (p: ReturnType<typeof page>, id = HOST_ID) =>
      p.document.getElementById(`p-${id}`)?.parentElement;
    const said = (p: ReturnType<typeof page>, id = HOST_ID) =>
      rowOf(p, id)?.textContent?.replace(/\s+/g, ' ');

    it('their own row says so, and who can change it, with nothing to press', () => {
      const p = page({ event, marks: [counted] });
      expect(said(p)).toContain(
        'This is you. You were counted as here when you opened check-in. A co-host or leadership can change it.',
      );
      expect(said(p)).not.toContain('You cannot mark yourself');
      expect([...(rowOf(p)?.querySelectorAll('button, a') ?? [])]).toEqual([]);
      expect(p.words).toContain('1 of 14 marked');
    });

    it('a co-host reads the same and can change it', () => {
      const p = page({ event, marks: [counted] }, { viewerId: COHOST_ID });
      expect(said(p)).toContain('Counted as here when they opened check-in.');
      expect(rowOf(p)?.querySelector('a')?.getAttribute('aria-label')).toBe(
        'Change the mark for Sample Dee',
      );
    });

    it('a mark a person gave says nothing of the kind', () => {
      const given = {
        ...markOf('Bao', 'here', COHOST_ID),
        memberId: HOST_ID,
      };
      for (const viewerId of [HOST_ID, COHOST_ID]) {
        const p = page({ event, marks: [given] }, { viewerId });
        expect(p.words).not.toContain('opened check-in');
      }
    });

    it('is still said once closed, and when they left the list since', () => {
      const closed = page(
        { event, marks: [counted], now: CLOSED },
        { viewerId: COHOST_ID },
      );
      expect(closed.words).toContain(
        'Counted as here when they opened check-in.',
      );
      const left = page({ marks: [counted] }, { viewerId: COHOST_ID });
      expect(left.words).toContain('No longer on the list (1)');
      expect(left.words).toContain(
        'Counted as here when they opened check-in.',
      );
    });
  });

  it("someone in the photo check who is the viewer (leadership at another host's event) gets no buttons either", () => {
    const p = page({}, { viewerId: idOf('Ana'), via: 'leadership' });
    expect([...(p.card('Ana')?.querySelectorAll('button') ?? [])]).toEqual([]);
    expect(p.card('Ana')?.textContent).toContain('This is you.');
    expect(p.card('Kai')?.querySelectorAll('button')).toHaveLength(3);
  });

  it('with nobody to photo-check there is one list, called Everyone', () => {
    const p = page({ event: sampleEvent({ going: ['Bao', 'Dao'] }) });
    expect(
      p.all('h2').map((h) => h.textContent?.replace(/\s+/g, ' ').trim()),
    ).toEqual(['Everyone (2)', 'Finish']);
  });
});

describe('checkinBody once people are marked', () => {
  it('a marked person shows the answer and a Change link named with the person', () => {
    const p = page({ marks: MID_MARKS });
    expect(p.words).toContain('7 of 12 marked');
    expect(p.document.querySelector('progress')?.getAttribute('value')).toBe(
      '7',
    );
    const bao = p.card('Bao');
    expect(bao?.querySelector('form')).toBeNull();
    expect(bao?.querySelector('.badge')?.textContent).toBe('Here');
    const change = bao?.querySelector('a');
    expect(change?.getAttribute('aria-label')).toBe(
      'Change the mark for Sample Bao',
    );
    expect(change?.getAttribute('href')).toBe(
      `/host/events/900/checkin?change=${idOf('Bao')}#p-${idOf('Bao')}`,
    );
    expect(p.card('Linh')?.querySelector('.badge')?.textContent).toBe(
      'No-show',
    );
    expect(p.card('Ana')?.querySelector('.badge')?.textContent).toBe(
      'Here, photo matched',
    );
    // Still listed once each.
    for (const name of PEOPLE) {
      expect(p.all(`#p-${idOf(name)}`)).toHaveLength(1);
    }
  });

  it('after "not sure" the host is told there is nothing else to do, when the note went', () => {
    const p = page({
      marks: MID_MARKS,
      notes: [{ id: '1', kind: 'not-sure', memberId: idOf('Kai') }],
    });
    expect(p.card('Kai')?.textContent).toContain('Here, not sure');
    expect(p.card('Kai')?.textContent?.replace(/\s+/g, ' ')).toContain(
      'Checked in. Leadership knows you were not sure. Nothing else for you to do.',
    );
    expect(p.card('Kai')?.querySelector('form')).toBeNull();
  });

  it('a "not sure" note that is still on its way is not said to be there', () => {
    const p = page({
      marks: MID_MARKS,
      notes: [
        { id: '1', kind: 'not-sure', memberId: idOf('Kai'), sending: true },
      ],
    });
    expect(p.card('Kai')?.textContent).not.toContain('Leadership knows');
  });

  it('the box about a note says which person, on its way or told', () => {
    const said = (over: Partial<CheckinNoteRecord>) =>
      page(
        {
          notes: [{ id: '4', kind: 'not-on-list', memberId: null, ...over }],
        },
        { noted: 'sent', note: '4' },
      ).words;
    expect(said({ person: 2 })).toContain(
      'Thanks. Leadership has been told about person 2.',
    );
    expect(said({ person: 2 })).toContain(
      'A short note about person 2 (optional)',
    );
    expect(said({ person: 2, sending: true })).toContain(
      'Thanks. The note about person 2 is on its way to leadership.',
    );
    // From before numbers were kept.
    expect(said({})).toContain('Thanks. Leadership has been told. Carry');
    expect(said({})).toContain('A short note (optional)');
  });

  describe('a note that did not go', () => {
    const NOT_SENT = 'The note was not sent. Please try again.';
    const TOLD = 'Leadership has been told';
    const mine = (id: string, over: Partial<CheckinNoteRecord> = {}) => ({
      id,
      kind: 'not-on-list' as const,
      memberId: null,
      person: Number(id),
      by: HOST_ID,
      ...over,
    });
    const failed = { failed: true as const };
    const sending = { sending: true as const };

    it.each(['sent', 'failed', undefined] as const)(
      'is never said to be there, whatever the address says (%s)',
      (noted) => {
        const p = page({ notes: [mine('4', failed)] }, { noted, note: '4' });
        expect(p.words).toContain(NOT_SENT);
        expect(p.words).not.toContain(TOLD);
        expect(
          p.document
            .querySelector('.ci-extra input[name=note]')
            ?.getAttribute('value'),
        ).toBe('4');
      },
    );

    it('is not hidden by one its host sent later, nor said of another note', () => {
      const notes = [mine('1', failed), mine('2')];
      expect(page({ notes }).words).toContain(NOT_SENT);
      expect(page({ notes }, { noted: 'sent', note: '2' }).words).toContain(
        'Thanks. Leadership has been told about person 2.',
      );
    });

    it('an address with a note nobody knows says neither', () => {
      for (const noted of ['sent', 'failed'] as const) {
        const p = page({}, { noted, note: '4' });
        expect(p.words).not.toContain(TOLD);
        expect(p.words).not.toContain(NOT_SENT);
        expect(p.words).toContain('Someone is here who is not on the list');
      }
    });

    it('with five others there, says so and does not offer to send it again', () => {
      const five = ['1', '2', '3', '4', '5'].map((id) => mine(id));
      const p = page({ notes: [...five, mine('6', failed)] });
      expect(p.words).toContain(
        'The note was not sent. Please message leadership.',
      );
      expect(p.words).not.toContain('Leadership already has your notes.');
      const last = page(
        { notes: [...five.slice(0, 4), mine('5', sending)] },
        { noted: 'sent', note: '5' },
      );
      expect(last.words).toContain(
        'Thanks. The note about person 5 is on its way to leadership.',
      );
      expect(last.words).not.toContain('Leadership already has your notes.');
      expect(last.all('.ci-extra form')).toHaveLength(0);
    });

    it('added words too: on their way, or not sent', () => {
      const words = (over: Partial<CheckinNoteRecord>) =>
        page(
          {
            notes: [
              mine('4', { person: 1 }),
              mine('5', { kind: 'not-on-list-add', person: 1, ...over }),
            ],
          },
          { noted: 'sent', note: '4' },
        ).words;
      expect(words(sending)).toContain(
        'Thanks. The note about person 1 is on its way to leadership.',
      );
      expect(words(failed)).toContain(NOT_SENT);
      expect(words({})).not.toContain(NOT_SENT);
      // Somebody else's words are theirs.
      expect(words({ ...failed, by: '4343' })).not.toContain(NOT_SENT);
    });
  });

  it('names, for its script, only those this host was not sure about and whose note went', () => {
    const told = (over: Partial<CheckinNoteRecord>) =>
      page({
        now: new Date(END.getTime() + 8 * 24 * 60 * 60 * 1000),
        notes: [
          {
            id: '1',
            kind: 'not-sure',
            memberId: idOf('Kai'),
            by: HOST_ID,
            ...over,
          },
        ],
      })
        .document.querySelector('[data-ci-root]')
        ?.getAttribute('data-ci-knows');
    expect(told({})).toBe(idOf('Kai'));
    expect(told({ sending: true })).toBe('');
    expect(told({ by: '4343' })).toBe('');
    expect(told({ kind: 'pass-on' })).toBe('');
  });

  it('Try again keeps its room but is not seen or pressed once it is gone', () => {
    expect(STYLE.value).toContain(
      '.ci-note-box button[data-ci-gone]{visibility:hidden}',
    );
  });

  it('after "not sure" whose note did not go, the row says so and offers to send it again', () => {
    const p = page({ marks: MID_MARKS });
    const said = p.card('Kai')?.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(said).toContain(
      'Checked in. The note to leadership has not gone yet. This site keeps trying.',
    );
    expect(said).not.toContain('Leadership knows');
    const form = p.card('Kai')?.querySelector('form');
    expect(form?.getAttribute('action')).toBe('/host/events/900/checkin/note');
    expect(form?.querySelector('input[name=kind]')?.getAttribute('value')).toBe(
      'not-sure',
    );
    expect(
      form?.querySelector('input[name=memberId]')?.getAttribute('value'),
    ).toBe(idOf('Kai'));
    expect(form?.querySelector('input[name=_csrf]')).not.toBeNull();
    expect(form?.querySelector('button')?.getAttribute('aria-label')).toBe(
      'Send the note to leadership about Sample Kai again',
    );
  });

  it('a long unbroken name cannot push Undo out of reach: the name wraps and Undo keeps its size', () => {
    // 43 letters and no space.
    const long = 'Sampleabcdefghijklmnopqrstuvwxyzabcdefghijk';
    expect(long).toHaveLength(43);
    const p = page(
      {
        event: sampleEvent({ rename: { Bao: long } }),
        marks: [markOf('Bao', 'here')],
      },
      { marked: idOf('Bao') },
    );
    const said = p.document.querySelector('[data-ci-confirm]');
    expect(said?.querySelector('span')?.textContent).toBe(
      `${long} is marked here.`,
    );
    expect(said?.querySelector('form button')?.textContent?.trim()).toBe(
      'Undo',
    );
    // What makes that true in a browser (measured at 320 px in the previews):
    const css = STYLE.value;
    const rule = (selector: string) =>
      new RegExp(`${selector.replace(/[.>]/g, '\\$&')}\\{([^}]*)\\}`).exec(
        css,
      )?.[1] ?? '';
    expect(rule('.ci-confirm')).toContain('display:flex');
    expect(rule('.ci-confirm>span')).toContain('min-width:0');
    expect(rule('.ci-confirm>span')).toContain('overflow-wrap:anywhere');
    expect(rule('.ci-confirm form')).toContain('flex:none');
    expect(rule('.ci-confirm button')).toContain('min-height:var(--tap)');
  });

  it('Change shows the buttons again with the current answer pressed', () => {
    const p = page({ marks: MID_MARKS }, { change: idOf('Linh') });
    const buttons = [...(p.card('Linh')?.querySelectorAll('button') ?? [])];
    expect(
      buttons.map((b) => [
        b.getAttribute('value'),
        b.getAttribute('aria-pressed'),
      ]),
    ).toEqual([
      ['here', 'false'],
      ['no-show', 'true'],
    ]);
    // Nobody else's row opened.
    expect(p.card('Bao')?.querySelector('form')).toBeNull();
  });

  it("confirms the last mark in that person's own row, with an Undo that is also a plain form", () => {
    const p = page(
      { marks: [markOf('Ana', 'matched')] },
      { marked: idOf('Ana') },
    );
    const said = p.all('[data-ci-confirm]');
    expect(said).toHaveLength(1);
    // In the flow of the page, inside the row: it can cover nothing.
    expect(said[0].closest('.ci-card')).toBe(p.card('Ana'));
    expect(said[0].getAttribute('role')).toBe('status');
    expect(said[0].textContent?.replace(/\s+/g, ' ')).toContain(
      'Sample Ana is marked here.',
    );
    const undo = said[0].querySelector('form');
    expect(
      undo?.querySelector('input[name=answer]')?.getAttribute('value'),
    ).toBe('');
    expect(
      undo?.querySelector('input[name=memberId]')?.getAttribute('value'),
    ).toBe(idOf('Ana'));
    expect(undo?.querySelector('button')?.getAttribute('aria-label')).toBe(
      'Undo the mark for Sample Ana',
    );
    const linh = page(
      { marks: [markOf('Linh', 'no-show')] },
      { marked: idOf('Linh') },
    );
    expect(linh.words).toContain('Sample Linh is marked as a no-show.');
    expect(
      linh.document.querySelector('[data-ci-confirm]')?.closest('li'),
    ).toBe(linh.card('Linh'));
  });

  it('nothing on the page floats over it but the line about a refused mark', () => {
    for (const view of [
      { marks: MID_MARKS },
      { marks: ALL_MARKS, now: AFTER },
      { marks: ALL_MARKS, now: AFTER, finished: true },
    ]) {
      const p = page(view, { marked: idOf('Bao'), noted: 'sent' });
      expect(p.all('.ci-toast')).toHaveLength(0);
    }
    // One check-in rule keeps something in sight while the page scrolls: the
    // line that names a refused mark, hidden until there is one.
    const rules = STYLE.value.match(/[^{}]*\.ci-[^{}]*\{[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThan(40);
    expect(
      rules
        .filter((rule) => /position:\s*(fixed|sticky)/.test(rule))
        .map((rule) => /[^{]*/.exec(rule)?.[0].trim()),
    ).toEqual(['.ci-told']);
    const calm = page({ marks: MID_MARKS }).all('[data-ci-told]');
    expect(calm).toHaveLength(1);
    expect(calm[0].hasAttribute('hidden')).toBe(true);
  });

  it('no confirmation for someone who is not marked or not on the list', () => {
    expect(
      page({}, { marked: idOf('Ana') }).all('[data-ci-confirm]'),
    ).toHaveLength(0);
    expect(page({}, { marked: '7777' }).all('[data-ci-confirm]')).toHaveLength(
      0,
    );
  });

  it('a note about a no-photo person is offered once', () => {
    const p = page({
      notes: [{ id: '1', kind: 'pass-on', memberId: idOf('Riya') }],
    });
    expect(p.labels()).not.toContain(
      'Tell leadership quietly about Sample Riya',
    );
    expect(p.card('Riya')?.textContent).toContain('Leadership has been told.');
  });
});

describe('checkinBody: someone not on the list', () => {
  it('offers the quiet note, and says the host need not say anything', () => {
    const p = page();
    const form = p.document.querySelector('.ci-extra form');
    expect(form?.getAttribute('action')).toBe('/host/events/900/checkin/note');
    expect(form?.querySelector('input[name=kind]')?.getAttribute('value')).toBe(
      'not-on-list',
    );
    expect(form?.querySelector('button')?.textContent?.trim()).toBe(
      'Someone is here who is not on the list',
    );
    expect(p.words).toContain(
      'This sends a quiet note to leadership. You do not need to say anything to the person.',
    );
  });

  const note = { id: '7', kind: 'not-on-list' as const, memberId: null };
  const add = { id: '8', kind: 'not-on-list-add' as const, memberId: null };

  it('after sending: thanks, an optional short note, and another person', () => {
    const p = page({ notes: [note] }, { noted: 'sent', note: '7' });
    expect(p.words).toContain('Thanks. Leadership has been told.');
    expect(p.words).toContain(
      'Carry on with the event. You do not need to say anything to the person.',
    );
    const input = p.document.querySelector('.ci-extra input[name=text]');
    expect(input?.getAttribute('maxlength')).toBe('200');
    expect(input?.closest('label')?.textContent).toContain(
      'A short note (optional)',
    );
    // The words say which note they are for.
    expect(
      input
        ?.closest('form')
        ?.querySelector('input[name=note]')
        ?.getAttribute('value'),
    ).toBe('7');
    expect(p.all('.ci-extra button').map((b) => b.textContent?.trim())).toEqual(
      ['Add to the note', 'Tell leadership about another person'],
    );
  });

  it('words can be added to a note three times; then the field is gone', () => {
    const sent = { noted: 'sent' as const, note: '7' };
    const two = page({ notes: [note, add, add] }, sent);
    expect(two.all('.ci-extra input[name=text]')).toHaveLength(1);
    const three = page({ notes: [note, add, add, add] }, sent);
    expect(three.all('.ci-extra input[name=text]')).toHaveLength(0);
    expect(three.words).toContain('Thanks. Leadership has been told.');
    expect(
      three.all('.ci-extra button').map((b) => b.textContent?.trim()),
    ).toEqual(['Tell leadership about another person']);
    // A new note starts a new count, and additions never use up the five.
    const next = page(
      { notes: [note, add, add, add, { ...note, id: '9' }] },
      { noted: 'sent', note: '9' },
    );
    expect(next.all('.ci-extra input[name=text]')).toHaveLength(1);
    const many = page({ notes: [note, add, add, add, note, add, add, add] });
    expect(many.words).not.toContain('Leadership already has your notes.');
    expect(many.all('.ci-extra button')).toHaveLength(1);
  });

  it("no field when somebody else's note came after this one, or it is not known which note this is", () => {
    const notes = [note, { ...note, id: '9' }];
    const older = page({ notes }, { noted: 'sent', note: '7' });
    expect(older.all('.ci-extra input[name=text]')).toHaveLength(0);
    expect(older.words).toContain(
      'Another person was reported after this one, so no words can be added to this note.',
    );
    expect(
      older.all('.ci-extra button').map((b) => b.textContent?.trim()),
    ).toEqual(['Tell leadership about another person']);
    const unknown = page({ notes }, { noted: 'sent' });
    expect(unknown.all('.ci-extra input[name=text]')).toHaveLength(0);
    expect(unknown.words).not.toContain('Another person was reported');
  });

  it('Change keeps the note the page is about', () => {
    const p = page(
      { notes: [note], marks: MID_MARKS },
      { noted: 'sent', note: '7' },
    );
    expect(
      p.document.querySelector('[data-ci-change]')?.getAttribute('href'),
    ).toContain('noted=1&note=7');
  });

  it('past the limit it says leadership already has the notes, and offers no button', () => {
    const five = Array.from({ length: 5 }, (_, i) => ({
      id: String(i + 1),
      kind: 'not-on-list' as const,
      memberId: null,
    }));
    for (const p of [page({ notes: five }), page({}, { noted: 'limit' })]) {
      expect(p.words).toContain('Leadership already has your notes.');
      expect(p.all('.ci-extra button')).toHaveLength(0);
    }
  });
});

describe('checkinBody after the event', () => {
  it('names who is not marked yet and keeps Finish closed', () => {
    const p = page({
      marks: [...MID_MARKS, markOf('Riya', 'here'), markOf('Theo', 'no-show')],
      now: AFTER,
    });
    expect(p.words).toContain(
      '3 people are not marked yet. Nobody is counted as here or as a no-show until you mark them.',
    );
    expect(
      p
        .all('ul.ci-names a')
        .map((a) => [a.textContent, a.getAttribute('href')]),
    ).toEqual([
      ['Sample Jun', `#p-${idOf('Jun')}`],
      ['Sample Mei', `#p-${idOf('Mei')}`],
      ['Sample Yuki', `#p-${idOf('Yuki')}`],
    ]);
    const button = p.document.querySelector('section.ci-finish button');
    expect(button?.textContent?.trim()).toBe('Finish when everyone is marked');
    expect(button?.hasAttribute('disabled')).toBe(true);
    expect(p.card('Jun')?.className).toBe('todo');
    expect(p.card('Jun')?.textContent).toContain('Not marked yet');
    expect(p.all('form[action$="/finish"]')).toHaveLength(0);
  });

  it('one person left is "1 person is"', () => {
    const p = page({ marks: ALL_MARKS.slice(0, -1), now: AFTER });
    expect(p.words).toContain('1 person is not marked yet.');
  });

  it('with everyone marked, Finish is a form post', () => {
    const p = page({ marks: ALL_MARKS, now: AFTER });
    const form = p.document.querySelector(
      'form[action="/host/events/900/checkin/finish"]',
    );
    expect(form?.getAttribute('method')).toBe('post');
    expect(
      form?.querySelector('input[name=_csrf]')?.getAttribute('value'),
    ).toBe('tok');
    expect(form?.querySelector('button')?.textContent?.trim()).toBe(
      'Finish check-in',
    );
    expect(p.words).toContain('All 12 are marked.');
  });
});

describe('checkinBody once finished', () => {
  const finished = { marks: ALL_MARKS, now: AFTER, finished: true };

  it('says what was recorded and until when a mark can change, and nothing about Meetup', () => {
    const p = page(finished);
    expect(p.words).toContain('Check-in finished. Thank you.');
    expect(p.all('.ci-sum .badge').map((b) => b.textContent)).toEqual([
      '10 here',
      '2 no-shows',
    ]);
    expect(p.words).toContain(
      'This is saved on this site. You can change a mark until Sat, Dec 19 at 8:00 PM.',
    );
    expect(p.words).not.toContain('Meetup for you');
    expect(p.words).toContain('What you answered.');
    expect(p.words).toContain('What was marked.');
  });

  it('is locked: no mark forms, no notes, no Finish; one way back in', () => {
    const p = page(finished);
    expect(p.all('form')).toHaveLength(0);
    expect(p.all('a.ci-link')).toHaveLength(0);
    const edit = p.document.querySelector('a.button');
    expect(edit?.textContent).toBe('Change a mark');
    expect(edit?.getAttribute('href')).toBe('/host/events/900/checkin?edit=1');
    for (const name of PEOPLE) {
      expect(p.all(`#p-${idOf(name)}`)).toHaveLength(1);
    }
  });

  it('"Change a mark" brings the Change links back, and a change cannot leave someone unmarked', () => {
    const p = page(finished, { edit: true });
    expect(p.all('a[data-ci-change]')).toHaveLength(12);
    const changing = page(finished, {
      change: idOf('Bao'),
      marked: idOf('Jun'),
    });
    expect(changing.card('Bao')?.querySelectorAll('button')).toHaveLength(2);
    // The confirmation has no Undo once finished.
    expect(changing.all('[data-ci-confirm]')).toHaveLength(1);
    expect(changing.all('[data-ci-confirm] form')).toHaveLength(0);
  });

  it('someone who joined the list after Finish is named as not marked', () => {
    const p = page({ ...finished, marks: ALL_MARKS.slice(0, -1) });
    expect(p.words).toContain('1 person is on the list and not marked:');
    expect(p.all('.ci-sum .badge').map((b) => b.textContent)).toContain(
      '1 not marked',
    );
    expect(p.card('Yuki')?.querySelector('form')).not.toBeNull();
  });
});

describe('checkinBody: nothing to mark', () => {
  it('before check-in opens: when it opens, and no list', () => {
    const p = page({ now: new Date(START.getTime() - 3 * HOUR) });
    expect(p.words).toContain(
      'Check-in opens Sat, Dec 12 at 5:00 PM, one hour before the start.',
    );
    expect(p.words).toContain('12 people are going so far.');
    expect(p.all('form')).toHaveLength(0);
    expect(p.words).not.toContain('Sample Bao');
    expect(p.document.querySelector('a.button')?.getAttribute('href')).toBe(
      'https://www.meetup.com/sample-group/events/900/',
    );
  });

  it('nobody on the list yet', () => {
    const p = page({ event: sampleEvent({ going: [] }) });
    expect(p.words).toContain('No one is on the list yet.');
    expect(p.words).toContain('People who RSVP on Meetup show up here.');
    expect(p.all('form')).toHaveLength(0);
  });

  it('closed: one read-only list with what was marked, and no forms or links to change', () => {
    const p = page({ marks: ALL_MARKS, now: CLOSED, finished: true });
    expect(p.words).toContain('This check-in is closed.');
    expect(p.words).toContain(
      'It closed on Sat, Dec 19 at 8:00 PM, seven days after the event. You ' +
        'can still see what was marked, but not change it. To correct a mark, ' +
        'message the Leadership Team on Discord.',
    );
    expect(p.all('form')).toHaveLength(0);
    expect(p.all('a')).toHaveLength(0);
    expect(p.all('ul.ci-list > li')).toHaveLength(12);
    expect(p.all('.ci-sum .badge').map((b) => b.textContent)).toEqual([
      '10 here',
      '2 no-shows',
    ]);
  });
});

describe('checkinBody: the rest', () => {
  it('a marked person who left the going list is shown apart, with no buttons', () => {
    const p = page({
      event: sampleEvent({ going: PEOPLE.filter((n) => n !== 'Bao') }),
      marks: MID_MARKS,
      names: new Map([[idOf('Bao'), 'Sample Bao']]),
    });
    expect(p.words).toContain('No longer on the list (1)');
    expect(p.all(`#p-${idOf('Bao')}`)).toHaveLength(0);
    expect(p.words).toContain('6 of 11 marked');
  });

  it('the closed page still lists who was marked and then left the list', () => {
    const p = page({
      event: sampleEvent({ going: PEOPLE.filter((n) => n !== 'Bao') }),
      marks: ALL_MARKS,
      names: new Map([[idOf('Bao'), 'Sample Bao']]),
      now: CLOSED,
      finished: true,
    });
    expect(p.words).toContain('This check-in is closed.');
    expect(p.words).toContain('No longer on the list (1)');
    expect(p.words).toContain(
      'They were marked, and then left the going list on Meetup. They are not counted above.',
    );
    expect(p.words).toContain('Sample Bao');
    // Read only, like the rest of the closed page.
    expect(p.all('form')).toHaveLength(0);
    expect(p.all('button').filter((b) => !b.closest('[hidden]'))).toEqual([]);
    // And nothing extra when nobody left.
    const nobody = page({ marks: ALL_MARKS, now: CLOSED, finished: true });
    expect(nobody.words).not.toContain('No longer on the list');
  });

  it('when photos cannot be read it says so once, and never that someone has no photo on Meetup', () => {
    const down = sampleView({ marks: MID_MARKS });
    const text = checkinBody(
      {
        ...down,
        photosDown: true,
        photoCheck: down.photoCheck.map((p) => ({ ...p, hasPhoto: false })),
        others: down.others.map((p) => ({ ...p, hasPhoto: false })),
      },
      ctx(),
    ).value;
    const { document } = windowOf(text);
    const lines = [...document.querySelectorAll('[data-ci-photos-down]')];
    expect(lines).toHaveLength(1);
    expect(lines[0].getAttribute('role')).toBe('status');
    expect(lines[0].textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Photos cannot be shown right now. You can still mark everyone; nobody is recorded as photo-checked until photos are back.',
    );
    const words = (document.body.textContent ?? '').replace(/\s+/g, ' ');
    expect(words).not.toContain('No photo on Meetup');
    expect(words).not.toContain('There is no photo to compare');
    expect(words).toContain(
      'Their photo cannot be shown right now. Mark them like anyone else.',
    );
    expect(text).not.toContain('<img');
    expect(text).toContain('photo not available right now');
    // Everyone can still be marked.
    expect(document.querySelectorAll('button[value="here"]')).not.toHaveLength(
      0,
    );
    // Up: no such line.
    expect(page().all('[data-ci-photos-down]')).toHaveLength(0);
  });

  it('a note that was not sent is said where the host pressed', () => {
    const riya = idOf('Riya');
    const general = page({}, { noted: 'failed' });
    expect(
      general.document
        .querySelector('.ci-extra [role=alert]')
        ?.textContent?.trim(),
    ).toBe('The note was not sent. Please try again.');
    expect(general.card('Riya')?.querySelector('[role=alert]')).toBeNull();
    const about = page({}, { noted: 'failed', about: riya });
    expect(
      about.card('Riya')?.querySelector('[role=alert]')?.textContent?.trim(),
    ).toBe('The note was not sent. Please try again.');
    expect(about.all('.ci-extra [role=alert]')).toHaveLength(0);
    expect(page().all('[role=alert]:not([hidden])')).toHaveLength(0);
  });

  it('carries the marker the script keeps marks under, and nothing else about the viewer', () => {
    const p = page({}, { queueMarker: 'who-1' });
    const root = p.document.querySelector('[data-ci-root]');
    expect(root?.getAttribute('data-ci-who')).toBe('who-1');
    expect(p.text).not.toContain(`"${HOST_ID}"`);
  });

  it('tells a leadership viewer why they can see it', () => {
    expect(page({}, { via: 'leadership' }).words).toContain(
      'You are not a host of this event. You can see and change its check-in as leadership.',
    );
    expect(page().words).not.toContain('as leadership');
  });

  it('has the unsaved notice ready but hidden, for the page script', () => {
    const p = page();
    expect(
      p.document.querySelector('[data-ci-offline]')?.hasAttribute('hidden'),
    ).toBe(true);
    expect(
      p.document.querySelector('[data-ci-unsaved]')?.hasAttribute('hidden'),
    ).toBe(true);
    expect(p.document.querySelector('[data-ci-saved]')?.textContent).toContain(
      'Saved',
    );
    const root = p.document.querySelector('[data-ci-root]');
    expect(root?.getAttribute('data-ci-event')).toBe('900');
    expect(root?.getAttribute('data-ci-mark-url')).toBe(
      '/host/events/900/checkin/mark',
    );
  });

  it('has no inline style or script anywhere', () => {
    for (const view of [
      {},
      { marks: MID_MARKS },
      { marks: ALL_MARKS, now: AFTER, finished: true },
      { now: CLOSED },
    ]) {
      const { text } = page(view, { noted: 'sent', marked: idOf('Ana') });
      expect(text).not.toMatch(/\sstyle=|<script|\son[a-z]+=/i);
    }
  });
});

describe('checkinBody: what the script and a stale page need', () => {
  const HELP = 'Only a host who opens this page is counted automatically.';

  it('every mark form, and Undo, says which answer the page shows', () => {
    const page = windowOf(
      checkinBody(
        sampleView({
          marks: [markOf('Bao', 'here'), markOf('Dao', 'no-show')],
        }),
        {
          csrfToken: 'tok',
          viewerId: HOST_ID,
          via: 'host',
          marked: idOf('Bao'),
          change: idOf('Dao'),
        },
      ).value,
    ).document;
    const shows = (selector: string) =>
      page.querySelector(`${selector} input[name=seen]`)?.value;
    expect(shows('[data-ci-confirm] form')).toBe('here');
    expect(shows(`form[data-ci-member="${idOf('Dao')}"]`)).toBe('no-show');
    expect(shows(`form[data-ci-member="${idOf('Hana')}"]`)).toBe('');
    expect(shows(`form[data-ci-member="${idOf('Ana')}"]`)).toBe('');
    expect([...page.querySelectorAll('form[data-ci-mark]')].length).toBe(
      [...page.querySelectorAll('input[name=seen]')].length,
    );
  });

  it('only while check-in is open does it say that opening the page counts a host', () => {
    const at = (over: Parameters<typeof sampleView>[0]) =>
      checkinBody(sampleView(over), {
        csrfToken: 'tok',
        viewerId: HOST_ID,
        via: 'host',
        edit: true,
      }).value.replace(/\s+/g, ' ');
    expect(at({})).toContain(HELP);
    for (const over of [
      { now: new Date(END.getTime() + HOUR) },
      { finished: true, marks: ALL_MARKS },
      { finished: true, marks: ALL_MARKS, now: new Date(END.getTime() + HOUR) },
    ]) {
      expect(at(over)).not.toContain('counted automatically');
      expect(at(over)).toContain('Mark each person Here or No-show.');
    }
  });

  it('the notice is ready on a finished page too', () => {
    const page = windowOf(
      checkinBody(sampleView({ finished: true, marks: ALL_MARKS }), {
        csrfToken: 'tok',
        viewerId: HOST_ID,
        via: 'host',
      }).value,
    ).document;
    expect(page.querySelector('[data-ci-offline]')?.hidden).toBe(true);
    expect(page.querySelector('[data-ci-retry]')).not.toBeNull();
  });

  it('a long unbroken name wraps in the Finish card', () => {
    expect(STYLE.value).toMatch(/ul\.ci-names a\{[^}]*overflow-wrap:anywhere/);
  });
});
