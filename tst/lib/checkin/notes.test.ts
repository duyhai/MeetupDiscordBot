import { describe, expect, it, vi } from 'vitest';

import {
  CheckinNote,
  NOTE_LAST_LINE,
  checkinNoteEntry,
  plainForDiscord,
  sendCheckinNote,
} from '../../../src/lib/checkin/notes.js';

const base = {
  eventId: '900',
  eventTitle: 'Sample Dumpling Night',
  eventUrl: 'https://www.meetup.com/sample/events/900/',
  hostId: '4242',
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
      description: NOTE_LAST_LINE,
      fields: [
        {
          name: 'Event',
          value:
            '[Sample Dumpling Night](https://www.meetup.com/sample/events/900/)',
        },
        { name: 'Host', value: 'Meetup member 4242', inline: true },
        { name: 'Attendee', value: 'Meetup member 1002', inline: true },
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
    ]);
  });

  it('a not-on-the-list note has no attendee, and the host words only when given', () => {
    expect(checkinNoteEntry(notOnList()).fields?.map((f) => f.name)).toEqual([
      'Event',
      'Host',
    ]);
    const entry = checkinNoteEntry(notOnList('  red jacket, came with Bao  '));
    expect(entry.title).toBe('Check-in: someone not on the list');
    expect(entry.fields?.[2]).toEqual({
      name: 'What the host saw',
      value: 'red jacket, came with Bao',
    });
  });

  it('added words are their own note: the event, the host and the words', () => {
    const entry = checkinNoteEntry({
      ...base,
      kind: 'not-on-list-add',
      text: ' red jacket ',
    });
    expect(entry.title).toBe('Check-in: more about someone not on the list');
    expect(entry.fields?.map((f) => [f.name, f.value]).slice(1)).toEqual([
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
      '[Night\\]\\(https://evil.example\\) \\[x](https://www.meetup.com/sample/events/900/)',
    );
  });
});

describe('plainForDiscord', () => {
  it('@everyone, a user mention and a channel mention are shown as typed and name nobody', () => {
    expect(plainForDiscord('@everyone <@123456789012345678> <#42>', 200)).toBe(
      '@\u200beveryone <\u200b@\u200b123456789012345678\\> <\u200b\\#42\\>',
    );
  });

  it('backticks become quotes, new lines become spaces, markdown is escaped', () => {
    expect(plainForDiscord('`code`\n**bold** _x_', 200)).toBe(
      "'code' \\*\\*bold\\*\\* \\_x\\_",
    );
  });
});

describe('sendCheckinNote', () => {
  const deps = (claimed: 'claimed' | 'already' | 'limit' = 'claimed') => ({
    post: vi.fn().mockResolvedValue(true),
    claim: vi.fn().mockResolvedValue(claimed),
  });

  it('claims, then posts the entry', async () => {
    const d = deps();
    expect(await sendCheckinNote(d, notSure)).toBe('sent');
    expect(d.claim).toHaveBeenCalledWith({
      eventId: '900',
      kind: 'not-sure',
      memberId: '1002',
      sentBy: '4242',
    });
    expect(d.post).toHaveBeenCalledWith(checkinNoteEntry(notSure));
  });

  it('a second not-sure for the same member is already-sent and posts nothing', async () => {
    const d = deps('already');
    expect(await sendCheckinNote(d, notSure)).toBe('already-sent');
    expect(d.post).not.toHaveBeenCalled();
  });

  it('a not-on-the-list note past the limit is limit and posts nothing', async () => {
    const d = deps('limit');
    expect(await sendCheckinNote(d, notOnList('x'))).toBe('limit');
    expect(d.claim).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'not-on-list', memberId: null }),
    );
    expect(d.post).not.toHaveBeenCalled();
  });

  it('added words are claimed as an addition, never as a note', async () => {
    const d = deps();
    const add: CheckinNote = { ...base, kind: 'not-on-list-add', text: 'x' };
    expect(await sendCheckinNote(d, add)).toBe('sent');
    expect(d.claim).toHaveBeenCalledWith({
      eventId: '900',
      kind: 'not-on-list-add',
      memberId: null,
      sentBy: '4242',
    });
    const full = deps('limit');
    expect(await sendCheckinNote(full, add)).toBe('limit');
    expect(full.post).not.toHaveBeenCalled();
  });

  it('a post that fails or throws is still sent for the host', async () => {
    const failed = { ...deps(), post: vi.fn().mockResolvedValue(false) };
    const threw = {
      ...deps(),
      post: vi.fn().mockRejectedValue(new Error('x')),
    };
    expect(await sendCheckinNote(failed, notSure)).toBe('sent');
    expect(await sendCheckinNote(threw, notSure)).toBe('sent');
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
