/* eslint-disable no-await-in-loop -- one case after another */
/** The ways in to check-in on Home and My hosting, through the real pages. */
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CheckinEntryDeps } from '../../../src/lib/checkin/entry.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import { createHostRouter } from '../../../src/web/host/hostRouter.js';
import { STYLE } from '../../../src/web/pages.js';
import { clientFor, listen } from '../../setup/loopbackServer.js';
import {
  ALL_MARKS,
  DAY,
  END,
  HOST_ID,
  HOUR,
  MID_MARKS,
  START,
  sampleEvent,
} from './checkinFakes.js';
import {
  DISCORD_USER,
  HOST,
  closeServers,
  makeHostDeps,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

const at = (ms: number) => new Date(START.getTime() + ms);
const listed = (over: Partial<HostEvent> = {}): HostEvent => ({
  id: '900',
  title: 'Sample Dumpling Night',
  dateTime: START.toISOString(),
  eventUrl: 'https://www.meetup.com/sample-group/events/900/',
  type: 'food',
  counted: true,
  hosts: [{ id: HOST_ID, name: 'Sample Dee' }],
  ...over,
});
const MEMBER = {
  kind: 'member' as const,
  meetupMemberId: HOST_ID,
  discordUserId: DISCORD_USER.id,
};

async function open(
  path: string,
  now: Date,
  options: {
    checkin?: Partial<CheckinEntryDeps> | null;
    member?: boolean;
    events?: HostEvent[];
    marks?: typeof MID_MARKS;
    staffRoles?: 'leadership'[];
  } = {},
) {
  const events = options.events ?? [listed()];
  const fetchGroupEvents = vi.fn(async (filter: { status?: string[] }) =>
    events.filter((e) => {
      // As Meetup does: ended events leave ACTIVE and join PAST.
      const ended = now.getTime() >= new Date(e.dateTime).getTime() + 2 * HOUR;
      return filter.status?.includes(ended ? 'PAST' : 'ACTIVE') ?? true;
    }),
  );
  const decide = vi.fn(async () => true);
  const checkin: CheckinEntryDeps = {
    features: { decide },
    groupEvents: fetchGroupEvents,
    event: async () => sampleEvent(),
    store: async () => ({
      stateOf: async (eventId: string) => ({
        eventId,
        finishedAt: null,
        finishedBy: null,
      }),
      marksOf: async () => options.marks ?? MID_MARKS,
    }),
    countedSince: async () => undefined,
    now: () => now,
    deadlineMs: 50,
    ...options.checkin,
  };
  const { deps } = makeHostDeps({
    resolve: vi
      .fn()
      .mockResolvedValue(
        options.member
          ? MEMBER
          : { ...HOST, staffRoles: options.staffRoles ?? [] },
      ),
    pages: (router) =>
      registerHostPages(router, {
        events: { fetchGroupEvents, now: () => now },
        ...(options.checkin === null ? {} : { checkin }),
      }),
  });
  const app = express();
  app.use('/host', createHostRouter(deps));
  const req = clientFor(await listen(app));
  const sid = await signInWithDiscord(req);
  const res = await req.get(path).set('Cookie', sid);
  expect(res.status).toBe(200);
  // One line per run of white space, as a browser shows it.
  const text = res.text
    .slice(res.text.indexOf('<main'))
    .replace(/<svg[\s\S]*?<\/svg\s*>/g, '')
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');
  return { page: res.text, text, decide, fetchGroupEvents };
}
const LINK = 'href="/host/events/900/checkin"';
const count = (page: string, what: string) => page.split(what).length - 1;

describe('Home', () => {
  it('days ahead: the card has the button and says when check-in opens; no strip', async () => {
    const { page, text } = await open('/host', at(-3 * DAY));
    expect(count(page, LINK)).toBe(1);
    expect(page).toMatch(
      /<a class="button ghost" href="\/host\/events\/900\/checkin"\s*>Check-in/,
    );
    expect(text).toContain('Check-in opens Sat, Dec 12 at 5 PM.');
    expect(page).not.toContain('ci-strip');
  });

  it('on the day, before it opens: the strip says when, with no button', async () => {
    const { page, text } = await open('/host', at(-9 * HOUR));
    expect(text).toContain(
      'Check-in opens at 5 PM Sample Dumpling Night , today at 6 PM',
    );
    expect(text).not.toContain('Open check-in');
    expect(count(page, LINK)).toBe(1);
  });

  it('when it is open: the strip first, then the card, both to the page', async () => {
    const { page, text } = await open('/host', at(-HOUR));
    expect(text).toContain(
      'Check-in is open Sample Dumpling Night , today at 6 PM Open check-in',
    );
    expect(text).toContain('Check-in is open now.');
    expect(count(page, LINK)).toBe(2);
    expect(page.indexOf('ci-strip"')).toBeLessThan(
      page.indexOf('id="hosting"'),
    );
    expect(page).toMatch(
      /<a class="button" href="\/host\/events\/900\/checkin"\s*>Check-in/,
    );
  });

  it('the moment the event ends: the Finish card takes over from the strip and the upcoming card', async () => {
    const { page, text } = await open('/host', END, {
      // The kept list still says it is upcoming.
      checkin: { groupEvents: async () => [listed()] },
    });
    expect(page).not.toContain('ci-strip');
    expect(text).toContain('Finish check-in');
    expect(text).toContain('Ended Food');
    expect(text).toContain(
      '5 people still need a mark. You can change marks until Sat, Dec 19.',
    );
    expect(text).toContain(
      'Please mark no-shows on Meetup too. For now, only those count in the staff numbers.',
    );
    expect(page).toContain('/events/900/attendees/"');
    expect(count(page, LINK)).toBe(1);
    expect(text).toContain("You're not hosting any upcoming events.");
  });

  it('says it in the singular, and what is left when everyone is marked', async () => {
    const one = await open('/host', END, { marks: ALL_MARKS.slice(1) });
    expect(one.text).toContain('1 person still needs a mark.');
    const none = await open('/host', END, { marks: ALL_MARKS });
    expect(none.text).toContain(
      'Everyone has a mark. Open check-in and press Finish.',
    );
  });

  it('says nothing about Meetup marks once ours count too', async () => {
    const { text } = await open('/host', END, {
      checkin: { countedSince: async () => at(-DAY) },
    });
    expect(text).not.toContain('Please mark no-shows on Meetup too');
  });

  it('two events on one day: a strip each, the open one first, each button naming its event', async () => {
    const { page, text } = await open('/host', at(-HOUR), {
      events: [
        listed({
          id: '901',
          title: 'Sample Late Karaoke',
          dateTime: at(3.5 * HOUR).toISOString(),
        }),
        listed(),
      ],
    });
    expect(count(page, 'ci-strip"')).toBe(2);
    expect(text.indexOf('Check-in is open')).toBeLessThan(
      text.indexOf('Check-in opens at 8:30 PM'),
    );
    expect(text).toContain('Open check-in for Sample Dumpling Night');
  });

  it('past midnight it says the event started yesterday', async () => {
    const late = { ...sampleEvent(), endsAt: at(9 * HOUR) };
    const { text } = await open('/host', at(7 * HOUR), {
      checkin: { event: async () => late, groupEvents: async () => [listed()] },
    });
    expect(text).toContain('Sample Dumpling Night , started yesterday at 6 PM');
  });

  it('is exactly as before when the switch leaves them out, cannot be read, or check-in is not wired', async () => {
    const plain = await open('/host', at(-HOUR), { checkin: null });
    const steady = (page: string) =>
      page
        .replace(/nonce="[^"]*"/g, '')
        .replace(/name="_csrf" value="[^"]*"/g, '');
    for (const decide of [
      async () => false,
      async () => Promise.reject(new Error('down')),
    ]) {
      const out = await open('/host', at(-HOUR), {
        checkin: { features: { decide } },
      });
      expect(steady(out.page)).toBe(steady(plain.page));
    }
    expect(plain.page).not.toContain('/checkin"');
  });

  it('asks the switch as the check-in page does, with the leadership badge', async () => {
    const { decide } = await open('/host', at(-HOUR), {
      staffRoles: ['leadership'],
    });
    expect(decide).toHaveBeenCalledWith('check-in', {
      meetupMemberId: HOST_ID,
      leadership: true,
    });
  });

  it('escapes the title', async () => {
    const { page } = await open('/host', at(-HOUR), {
      events: [listed({ title: '<img src=x>' })],
    });
    expect(page).not.toContain('<img src=x>');
  });
});

describe('Home for someone who has not hosted before', () => {
  it('shows the strip and their event above the greeting', async () => {
    const { page, text } = await open('/host', at(-HOUR), { member: true });
    expect(text).toMatch(/^.{0,40}Check-in is open/);
    expect(text).toContain(
      'Your event No picture on Meetup yet Sat, Dec 12 · 6 PM',
    );
    expect(page.indexOf('Your event')).toBeLessThan(page.indexOf('Hi, '));
    expect(count(page, LINK)).toBe(2);
  });

  it('shows the Finish card after it', async () => {
    const { text } = await open('/host', END, { member: true });
    expect(text).toContain('Finish check-in');
    expect(text).toContain('5 people still need a mark.');
    expect(text).not.toContain('Your event');
  });

  it('shows Home without it when the read fails or is slow, or the event is not theirs', async () => {
    for (const groupEvents of [
      () => new Promise<never>(() => undefined),
      async () => Promise.reject(new Error('Meetup is down')),
      async () => [listed({ hosts: [{ id: '7', name: 'Sample Other' }] })],
    ]) {
      const { page, text } = await open('/host', at(-HOUR), {
        member: true,
        checkin: { groupEvents },
      });
      expect(text).toContain('Your Wrapped');
      expect(page).not.toContain('/checkin"');
    }
  });
});

describe('My hosting', () => {
  it('our button first, then Meetup’s under its own name, and why both', async () => {
    const { page, text } = await open('/host/history', at(DAY));
    expect(page.indexOf(LINK)).toBeGreaterThan(-1);
    expect(page.indexOf(LINK)).toBeLessThan(page.indexOf('/attendees/"'));
    expect(text).toContain('Attendance on Meetup');
    expect(text).not.toContain('Take attendance');
    expect(text).toContain(
      '"Check-in" opens our own check-in page. You can change marks there for 7 days after an event.',
    );
    expect(text).toContain('Mark no-shows on Meetup too.');
    expect(text).toContain(
      'Please mark no-shows on Meetup too. For now, only those count in the staff numbers.',
    );
  });

  it('an older event has Meetup’s button alone', async () => {
    const { page, text } = await open('/host/history', at(8 * DAY));
    expect(page).not.toContain(LINK);
    expect(text).toContain('Attendance on Meetup');
    expect(text).not.toContain('Mark no-shows on Meetup too.');
  });

  it('drops the Meetup line for an event whose marks count here', async () => {
    const { text } = await open('/host/history', at(DAY), {
      checkin: { countedSince: async () => at(-DAY) },
    });
    expect(text).toContain('Check-in');
    expect(text).not.toContain('Mark no-shows on Meetup too.');
  });

  it('is as before for someone the switch leaves out', async () => {
    const { page, text } = await open('/host/history', at(DAY), {
      checkin: { features: { decide: async () => false } },
    });
    expect(page).not.toContain('/checkin"');
    expect(text).toContain('Take attendance');
    expect(text).toContain(
      '"Take attendance" opens the event\'s attendee list',
    );
  });
});

describe('style', () => {
  it('has the strip’s and the note’s rules', () => {
    expect(STYLE.value).toContain('.ci-strip{');
    expect(STYLE.value).toContain('.ci-when{');
  });
});
