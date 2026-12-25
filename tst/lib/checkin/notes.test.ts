import { describe, expect, it, vi } from 'vitest';

import {
  CheckinNote,
  checkinNoteEntry,
  plainForDiscord,
  sendCheckinNote,
} from '../../../src/lib/checkin/notes.js';

const base = {
  eventId: '900',
  eventTitle: 'Sample Dumpling Night',
  eventUrl: 'https://www.meetup.com/sample/events/900/',
  sentBy: '4242',
  via: 'host' as const,
};
const notSure: CheckinNote = { ...base, kind: 'not-sure', memberId: '1002' };
const notOnList = (text = ''): CheckinNote => ({
  ...base,
  kind: 'not-on-list',
  text,
});

describe('checkinNoteEntry', () => {
  it('a not-sure note names the event, the host and the attendee by id only', () => {
    const entry = checkinNoteEntry(notSure);
    expect(entry).toEqual({
      title: 'Check-in: host was not sure about a photo',
      description: 'The host has been told not to confront anyone.',
      fields: [
        {
          name: 'Event',
          value:
            '[Sample Dumpling Night](https://www.meetup.com/sample/events/900/)',
        },
        { name: 'Host', value: 'Meetup member 4242', inline: true },
        { name: 'Attendee', value: 'Meetup member 1002', inline: true },
        // Its lines are tested in noteLinks.test.ts.
        { name: 'Open', value: expect.any(String) as string },
      ],
    });
  });

  it('a pass-on note has its own title and the same fields', () => {
    const entry = checkinNoteEntry({ ...notSure, kind: 'pass-on' });
    expect(entry.title).toBe('Check-in: host has something to pass on');
    expect(entry.fields?.map((f) => f.name)).toEqual([
      'Event',
      'Host',
      'Attendee',
      'Open',
    ]);
  });

  it('a not-on-the-list note has no attendee, and the host words only when given', () => {
    expect(checkinNoteEntry(notOnList()).fields?.map((f) => f.name)).toEqual([
      'Event',
      'Host',
      'Open',
    ]);
    const entry = checkinNoteEntry(notOnList('  red jacket, came with Bao  '));
    expect(entry.title).toBe('Check-in: someone not on the list');
    expect(entry.fields?.[2]).toEqual({
      name: 'What the host saw',
      value: 'red jacket, came with Bao',
    });
  });

  it('a note from leadership says so, and calls nobody the host', () => {
    const from = { via: 'leadership' as const };
    const entry = checkinNoteEntry({ ...notSure, ...from });
    expect(entry.title).toBe('Check-in: leadership was not sure about a photo');
    expect(entry.description).toBe(
      'They have been told not to confront anyone.',
    );
    expect(entry.fields?.[1]).toEqual({
      name: 'Sent by leadership',
      value: 'Meetup member 4242',
      inline: true,
    });
    for (const note of [
      { ...notSure, ...from },
      { ...notSure, ...from, kind: 'pass-on' as const },
      { ...notOnList('red jacket'), ...from },
      { ...notOnList('red jacket'), ...from, kind: 'not-on-list-add' as const },
    ] as CheckinNote[]) {
      const shown = checkinNoteEntry(note);
      // The address of the page has "/host/" in it; the words do not.
      expect(JSON.stringify(shown).replaceAll('/host/', '/')).not.toMatch(
        /\bhost\b/i,
      );
    }
  });

  it('added words are their own note: the event, the host and the words', () => {
    const entry = checkinNoteEntry({
      ...base,
      kind: 'not-on-list-add',
      text: ' red jacket ',
    });
    expect(entry.title).toBe('Check-in: more about someone not on the list');
    expect(entry.fields?.map((f) => [f.name, f.value]).slice(1, 3)).toEqual([
      ['Host', 'Meetup member 4242'],
      ['What the host saw', 'red jacket'],
    ]);
  });

  it('cuts the host words to 200 characters', () => {
    const entry = checkinNoteEntry(notOnList('a'.repeat(300)));
    expect(entry.fields?.[2].value).toBe('a'.repeat(200));
  });

  it('no note says ban, banned or pings anyone', () => {
    for (const note of [
      notSure,
      notOnList('x'),
      { ...notSure, kind: 'pass-on' as const },
    ]) {
      const text = JSON.stringify(checkinNoteEntry(note));
      expect(text).not.toMatch(/\bban/i);
      expect(text).not.toMatch(/<@|@everyone|@here/);
      expect(checkinNoteEntry(note)).not.toHaveProperty('content');
    }
  });

  it('a title with markdown cannot hide another link', () => {
    const entry = checkinNoteEntry({
      ...notSure,
      eventTitle: 'Night](https://evil.example) [x',
    });
    expect(entry.fields?.[0].value).toBe(
      '[Night\\]\\(https:\u200b//evil.\u200bexample\\) \\[x](https://www.meetup.com/sample/events/900/)',
    );
  });
});

describe('plainForDiscord', () => {
  it('@everyone, a user mention and a channel mention are shown as typed and name nobody', () => {
    expect(plainForDiscord('@everyone <@123456789012345678> <#42>', 200)).toBe(
      '@\u200beveryone <\u200b@\u200b123456789012345678\\> <\u200b\\#42\\>',
    );
  });

  it('cuts by whole characters: an emoji at the limit is kept or dropped, never split', () => {
    const cut = plainForDiscord(`${'x'.repeat(199)}\u{1F600}tail`, 200);
    expect([...cut]).toHaveLength(200);
    expect(cut.endsWith('\u{1F600}')).toBe(true);
    const short = plainForDiscord(`${'x'.repeat(200)}\u{1F600}`, 200);
    expect(short).toBe('x'.repeat(200));
    // No half of a pair is ever left at the end.
    for (let max = 1; max <= 6; max += 1) {
      const text = plainForDiscord('a\u{1F600}b\u{1F469}c', max);
      // A high half with no low half after it would be a cut pair.
      expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    }
  });

  it('direction overrides, isolates and the byte-order mark are taken out', () => {
    const text = plainForDiscord(
      'ab\u202Ecd\u2066ef\u2067gh\u2068ij\u2069kl\uFEFFmn\u061Cop\u202Aqr\u202C',
      200,
    );
    expect(text).not.toMatch(
      /[\u061c\u202a-\u202e\u2066-\u2069\ufeff\u200e\u200f]/,
    );
    expect(text.replace(/\s+/g, '')).toBe('abcdefghijklmnopqr');
  });

  it('a bare link is broken so Discord shows it as words', () => {
    const shown = (text: string) => plainForDiscord(text, 200);
    for (const link of [
      'https://evil.example/path?a=1',
      'http://evil.example',
      'www.evil.example',
      'discord.gg/abc123',
      'evil.example/login',
    ]) {
      const out = shown(`see ${link} now`);
      expect(out, link).not.toMatch(/:\/\//);
      // No dot is followed directly by a letter or digit, so no host name survives.
      expect(out, link).not.toMatch(/\.[A-Za-z0-9]/);
      // Nothing is lost to the reader.
      expect(out.replace(/[\u200b\\]/g, ''), link).toBe(`see ${link} now`);
    }
    // Ordinary sentences are untouched.
    expect(shown('Came late. Red jacket.')).toBe('Came late. Red jacket.');
  });

  it('backticks become quotes, new lines become spaces, markdown is escaped', () => {
    expect(plainForDiscord('`code`\n**bold** _x_', 200)).toBe(
      "'code' \\*\\*bold\\*\\* \\_x\\_",
    );
  });
});

it('a note says which person who is not on the list, and so do words added to it', () => {
  const title = (kind: 'not-on-list' | 'not-on-list-add', person?: number) =>
    checkinNoteEntry({ ...base, kind, text: 'red jacket', person }).title;
  expect(title('not-on-list', 2)).toBe('Check-in: person 2 is not on the list');
  expect(title('not-on-list-add', 2)).toBe(
    'Check-in: more about person 2, who is not on the list',
  );
  // From before numbers were kept.
  expect(title('not-on-list')).toBe('Check-in: someone not on the list');
  expect(title('not-on-list-add')).toBe(
    'Check-in: more about someone not on the list',
  );
  // A number and nothing else about them: the fields are the same.
  expect(
    checkinNoteEntry({
      ...base,
      kind: 'not-on-list',
      text: '',
      person: 2,
    }).fields?.map((f) => f.name),
  ).toEqual(['Event', 'Host', 'Open']);
});

describe('sendCheckinNote', () => {
  const deps = (
    state: 'claimed' | 'already' | 'sending' | 'limit' | 'moved' = 'claimed',
  ) => ({
    post: vi.fn().mockResolvedValue(true),
    claim: vi.fn().mockResolvedValue({ state, id: '7', person: 2 }),
    sent: vi.fn().mockResolvedValue(undefined),
    release: vi.fn().mockResolvedValue(undefined),
  });

  it('claims, posts the entry, then records that it went', async () => {
    const d = deps();
    expect(await sendCheckinNote(d, notSure)).toMatchObject({
      sent: 'sent',
      id: '7',
    });
    expect(d.claim).toHaveBeenCalledWith({
      eventId: '900',
      kind: 'not-sure',
      memberId: '1002',
      sentBy: '4242',
    });
    expect(d.post).toHaveBeenCalledWith({
      ...checkinNoteEntry(notSure),
      nonce: expect.any(String) as string,
    });
    expect(d.sent).toHaveBeenCalledWith('7');
    expect(d.release).not.toHaveBeenCalled();
  });

  it('posts the number the store gave, never one it was handed', async () => {
    const d = deps();
    await sendCheckinNote(d, { ...notOnList('x'), person: 9 } as CheckinNote);
    expect((d.post.mock.calls[0][0] as { title: string }).title).toBe(
      'Check-in: person 2 is not on the list',
    );
  });

  it("carries one mark for Discord however often it is sent, and never another note's", async () => {
    const nonceOf = async (note: CheckinNote, id: string, person?: number) => {
      const d = deps();
      d.claim.mockResolvedValue({ state: 'claimed', id, person });
      await sendCheckinNote(d, note);
      return (d.post.mock.calls[0][0] as { nonce: string }).nonce;
    };
    const add: CheckinNote = { ...base, kind: 'not-on-list-add', text: 'x' };
    const all = [
      await nonceOf(notSure, '1'),
      await nonceOf({ ...notSure, kind: 'pass-on' }, '2'),
      await nonceOf({ ...notSure, memberId: '1003' }, '3'),
      await nonceOf({ ...notSure, eventId: '901' }, '4'),
      await nonceOf(notOnList(), '5', 1),
      await nonceOf(notOnList(), '6', 2),
      await nonceOf(add, '7', 1),
      await nonceOf(add, '8', 1),
    ];
    expect(new Set(all).size).toBe(all.length);
    // Sent again as a new row, the same person's note is the same note.
    expect(await nonceOf(notOnList(), '9', 1)).toBe(all[4]);
    expect(await nonceOf(notSure, '1')).toBe(all[0]);
    // What Discord takes, and nothing readable in it.
    all.forEach((nonce) => {
      expect(nonce.length).toBeLessThanOrEqual(25);
      expect(nonce).not.toContain('1002');
    });
  });

  it.each([
    ['already', 'already-sent'],
    ['sending', 'sending'],
    ['limit', 'limit'],
    ['moved', 'moved'],
  ] as const)(
    'a claim that is %s is %s and posts nothing',
    async (state, sent) => {
      const d = deps(state);
      expect(await sendCheckinNote(d, notOnList('x'))).toEqual({
        sent,
        id: '7',
        person: 2,
      });
      expect(d.claim).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'not-on-list', memberId: null }),
      );
      expect(d.post).not.toHaveBeenCalled();
    },
  );

  it('added words are claimed as an addition, never as a note', async () => {
    const d = deps();
    const add: CheckinNote = { ...base, kind: 'not-on-list-add', text: 'x' };
    expect((await sendCheckinNote(d, add)).sent).toBe('sent');
    expect(d.claim).toHaveBeenCalledWith({
      eventId: '900',
      kind: 'not-on-list-add',
      memberId: null,
      sentBy: '4242',
    });
  });

  it('a post that fails or throws gives the claim back and says not-sent', async () => {
    const failed = { ...deps(), post: vi.fn().mockResolvedValue(false) };
    const threw = {
      ...deps(),
      post: vi.fn().mockRejectedValue(new Error('x')),
    };
    for (const d of [failed, threw]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await sendCheckinNote(d, notSure)).sent).toBe('not-sent');
      expect(d.release).toHaveBeenCalledWith('7');
      expect(d.sent).not.toHaveBeenCalled();
    }
    // The claim that cannot be given back is still not-sent, never a throw.
    const stuck = {
      ...deps(),
      post: vi.fn().mockResolvedValue(false),
      release: vi.fn().mockRejectedValue(new Error('down')),
    };
    expect((await sendCheckinNote(stuck, notSure)).sent).toBe('not-sent');
  });

  it('a posted note is recorded as posted, tried twice, and is sent whatever comes of that', async () => {
    const d = {
      ...deps(),
      sent: vi.fn().mockRejectedValueOnce(new Error('x')),
    };
    expect((await sendCheckinNote(d, notSure)).sent).toBe('sent');
    expect(d.sent).toHaveBeenCalledTimes(2);
    const down = { ...deps(), sent: vi.fn().mockRejectedValue(new Error('x')) };
    expect((await sendCheckinNote(down, notSure)).sent).toBe('sent');
    expect(down.release).not.toHaveBeenCalled();
  });

  it('rejects when the store cannot say', async () => {
    const d = {
      ...deps(),
      claim: vi.fn().mockRejectedValue(new Error('down')),
    };
    await expect(sendCheckinNote(d, notSure)).rejects.toThrow('down');
    expect(d.post).not.toHaveBeenCalled();
  });
});
