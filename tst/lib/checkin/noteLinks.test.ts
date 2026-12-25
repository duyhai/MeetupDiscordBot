import { describe, expect, it } from 'vitest';

import { PUBLIC_APP_ORIGIN } from '../../../src/constants.js';
import {
  CheckinNote,
  checkinNoteEntry,
} from '../../../src/lib/checkin/notes.js';
import { checkinPageUrl } from '../../../src/web/host/checkinKit.js';

const base = {
  eventId: '900',
  eventTitle: 'Sample Dumpling Night',
  eventUrl: 'https://www.meetup.com/sample/events/900/',
  sentBy: '4242',
  via: 'host' as const,
};
const openOf = (note: CheckinNote) =>
  checkinNoteEntry(note).fields?.find((field) => field.name === 'Open')?.value;
const linksOf = (note: CheckinNote) =>
  [...(openOf(note) ?? '').matchAll(/\[([^\]]*)\]\(([^)]*)\)/g)].map(
    ([, label, url]) => [label, url],
  );

describe('the links in a check-in note', () => {
  it.each(['not-sure', 'pass-on'] as const)(
    'a %s note opens the person in check-in and both Meetup profiles',
    (kind) => {
      expect(linksOf({ ...base, kind, memberId: '1002' })).toEqual([
        [
          'This person in check-in',
          'https://1.5genasians.org/host/events/900/checkin?person=1002#p-1002',
        ],
        ["Attendee's Meetup profile", 'https://www.meetup.com/members/1002/'],
        ["Host's Meetup profile", 'https://www.meetup.com/members/4242/'],
      ]);
    },
  );

  it.each(['not-on-list', 'not-on-list-add'] as const)(
    'a %s note has no person to open: the event and the host only',
    (kind) => {
      expect(linksOf({ ...base, kind, text: 'red jacket' })).toEqual([
        [
          'Check-in for this event',
          'https://1.5genasians.org/host/events/900/checkin',
        ],
        ["Host's Meetup profile", 'https://www.meetup.com/members/4242/'],
      ]);
    },
  );

  it("leadership's own note opens the sender's profile, not a host's", () => {
    const [, , last] = linksOf({
      ...base,
      via: 'leadership',
      kind: 'not-sure',
      memberId: '1002',
    });
    expect(last).toEqual([
      "Sender's Meetup profile",
      'https://www.meetup.com/members/4242/',
    ]);
  });

  it('the addresses are the ones the site itself uses', () => {
    const [[, person]] = linksOf({
      ...base,
      kind: 'not-sure',
      memberId: '1002',
    });
    expect(person).toBe(
      `${PUBLIC_APP_ORIGIN}${checkinPageUrl('900', { person: '1002' }, '1002').href}`,
    );
    const [[, event]] = linksOf({ ...base, kind: 'not-on-list', text: '' });
    expect(event).toBe(`${PUBLIC_APP_ORIGIN}${checkinPageUrl('900').href}`);
  });

  it('an id that is not one gives no line, and no link at all gives no field', () => {
    expect(
      linksOf({ ...base, kind: 'not-sure', memberId: '1)[x](https://e' }),
    ).toEqual([
      [
        'Check-in for this event',
        'https://1.5genasians.org/host/events/900/checkin',
      ],
      ["Host's Meetup profile", 'https://www.meetup.com/members/4242/'],
    ]);
    expect(
      openOf({
        ...base,
        eventId: 'x',
        sentBy: '../x',
        kind: 'not-on-list',
        text: '',
      }),
    ).toBeUndefined();
  });

  it('the longest note stays inside the limits of a Discord embed', () => {
    const id = '9'.repeat(20);
    const worst = {
      eventId: id,
      eventTitle: '@'.repeat(400),
      eventUrl: `https://www.meetup.com/${'g'.repeat(100)}/events/${id}/`,
      sentBy: id,
      via: 'leadership' as const,
    };
    for (const note of [
      { ...worst, kind: 'pass-on', memberId: id },
      { ...worst, kind: 'not-on-list-add', text: '\u{1F600}@'.repeat(300) },
    ] as CheckinNote[]) {
      const { title, description = '', fields = [] } = checkinNoteEntry(note);
      expect(title.length).toBeLessThanOrEqual(256);
      for (const { name, value } of fields) {
        expect(name.length).toBeLessThanOrEqual(256);
        expect(value.length).toBeLessThanOrEqual(1024);
      }
      const all = fields.reduce(
        (sum, { name, value }) => sum + name.length + value.length,
        title.length + description.length,
      );
      expect(all).toBeLessThanOrEqual(6000);
    }
  });

  it('says nothing about the person but their id, and pings nobody', () => {
    const text = JSON.stringify(
      checkinNoteEntry({ ...base, kind: 'not-sure', memberId: '1002' }),
    );
    expect(text).not.toMatch(/<@|@everyone|@here|photo\/|\bban/i);
  });
});
