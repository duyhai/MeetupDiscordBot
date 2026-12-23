/* eslint-disable no-await-in-loop -- one app and one form at a time */
import { afterEach, describe, expect, it } from 'vitest';

import {
  HOST_ME,
  ME,
  NOW,
  cohostApp,
  cohostRequest,
  down,
  event,
  hostWith,
  inHours,
  mine,
  squash,
} from './cohostFakes.js';
import { requestViewer } from '../../../src/web/host/cohostPages.js';
import { closeServers } from './hostHarness.js';

afterEach(closeServers);

const opening = (eventId: string, spots = 1, version = 1) => ({
  eventId,
  spots,
  version,
});
const AN_HOUR_AGO = new Date(NOW.getTime() - 60 * 60 * 1000);
const NOTHING_OPEN = 'No events need a co-host right now. Check back soon.';

describe('the list of events that need a co-host', () => {
  it('lists open events, soonest first, with who hosts and the spots left', async () => {
    const { get } = await cohostApp({
      events: [
        event({ id: '2', title: 'Later hike', dateTime: inHours(24 * 20) }),
        event({ id: '1', title: '<b>Sample dinner</b>' }),
        event({ id: '3', title: 'Closed picnic' }),
        event({ id: '4', title: 'Too soon', dateTime: inHours(47) }),
      ],
      openings: [opening('1', 2), opening('2'), opening('4')],
    });
    const res = await get('/path/cohost');
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(res.text).toContain('&lt;b&gt;Sample dinner');
    expect(res.text.indexOf('Sample dinner')).toBeLessThan(
      res.text.indexOf('Later hike'),
    );
    expect(text).not.toContain('Closed picnic');
    expect(text).not.toContain('Too soon');
    expect(text).toContain('Sampleville');
    expect(text).toMatch(/Sample Host \(6 events hosted\)/);
    expect(text).toContain('2 co-host spots left');
    expect(text).toContain('1 co-host spot left');
    expect(text).toContain('Fri, Dec 11, 2026');
  });

  it('an event cancelled on Meetup is not listed, and an empty list says so', async () => {
    const { get } = await cohostApp({
      events: [event({ counted: false })],
      openings: [opening('1')],
    });
    const { text } = await get('/path/cohost');
    expect(text).not.toContain('Sample dinner');
    expect(squash(text)).toContain(NOTHING_OPEN);
  });

  it.each([
    [{ attended: 2 }, '2 of 3 events'],
    [{ quizPassed: false }, 'pass the quiz'],
  ])(
    'someone not ready (%o) sees what is missing and no list',
    async (facts, says) => {
      const { get } = await cohostApp({ facts, openings: [opening('1')] });
      const res = await get('/path/cohost');
      expect(res.status).toBe(200);
      expect(squash(res.text)).toContain(says);
      expect(res.text).not.toContain('Sample dinner');
      expect(squash(res.text)).not.toContain(NOTHING_OPEN);
    },
  );

  it('a host needs neither step', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      facts: { attended: 0, quizPassed: false },
      openings: [opening('1')],
    });
    expect((await get('/path/cohost')).text).toContain('Sample dinner');
  });

  it.each([{ attended: undefined }, { quizPassed: undefined }])(
    'a step that cannot be read (%o) is a 503, not a list and not "missing"',
    async (facts) => {
      const { get } = await cohostApp({ facts, openings: [opening('1')] });
      const res = await get('/path/cohost');
      expect(res.status).toBe(503);
      expect(squash(res.text)).toContain("can't check");
      expect(res.text).not.toContain('Sample dinner');
    },
  );

  it('Meetup or the store unavailable is a 503, never "nothing open"', async () => {
    for (const options of [{ events: down }, { deps: { store: down } }]) {
      const { get } = await cohostApp(options);
      const res = await get('/path/cohost');
      expect(res.status).toBe(503);
      expect(squash(res.text)).not.toContain('No events need a co-host');
    }
  });

  it('hosted counts that cannot be read are left out, never 0', async () => {
    const { get } = await cohostApp({
      openings: [opening('1')],
      deps: { hostedCounts: down },
    });
    const text = squash((await get('/path/cohost')).text);
    expect(text).toContain('Sample Host');
    expect(text).not.toContain('events hosted)');
    expect(text).toContain("We can't load how many events");
  });
});

describe('outside the audience', () => {
  it('every new address is the normal 404', async () => {
    const { get, post, store } = await cohostApp({
      who: HOST_ME,
      audience: false,
      events: [mine()],
    });
    const gone = (await get('/nothing-here')).status;
    expect(gone).toBe(404);
    expect((await get('/path/cohost')).status).toBe(404);
    expect(
      (await post('/events/1/cohosts', { spots: '1', version: '0' })).status,
    ).toBe(404);
    expect(store.setOpening).not.toHaveBeenCalled();
  });

  it('nor do requests exist for a volunteer or a leader', async () => {
    const { get, post, store } = await cohostApp({
      who: hostWith(['leadership']),
      audience: false,
      openings: [opening('1')],
      requests: [
        cohostRequest({ meetupMemberId: ME }),
        cohostRequest({ id: '8' }),
      ],
      deps: { isLeadership: async () => true },
    });
    const body = { id: '7', version: '1', event: '1', comment: 'hi' };
    const statuses = [
      await get('/path/cohost/request?id=7'),
      await get('/path/cohost/request?id=8'),
      await post('/path/cohost/volunteer', body),
      await post('/path/cohost/withdraw', body),
      await post('/path/cohost/comment', body),
      await post('/cohost/decline', body),
    ].map((r) => r.status);
    expect(statuses).toEqual([404, 404, 404, 404, 404, 404]);
    expect(store.volunteer).not.toHaveBeenCalled();
    expect(store.close).not.toHaveBeenCalled();
    expect(store.addComment).not.toHaveBeenCalled();
  });

  it('Home is exactly what it was', async () => {
    const options = {
      who: HOST_ME,
      audience: false,
      events: [mine()],
      openings: [opening('1')],
      requests: [
        cohostRequest(),
        cohostRequest({ id: '8', meetupMemberId: ME }),
      ],
    };
    const page = async (plainHome: boolean) => {
      const { get, csrfToken } = await cohostApp({ ...options, plainHome });
      return (await get('?cohosts=saved')).text
        .replaceAll(csrfToken, 'CSRF')
        .replace(/nonce="[^"]+"/g, '');
    };
    expect(await page(false)).toBe(await page(true));
  });
});

describe('opening an event from Home', () => {
  const hosting = { who: HOST_ME, events: [mine()] };

  it('opens, changes and closes it', async () => {
    const { get, follow, open } = await cohostApp(hosting);
    expect(squash((await get('')).text)).toContain('Not open to co-hosts');
    const opened = await follow('/events/1/cohosts', {
      spots: '2',
      version: '0',
    });
    expect(squash(opened.text)).toContain('Co-host setting saved');
    expect(squash(opened.text)).toContain('Open to co-hosts: 2 spots left');
    expect(opened.text).toContain('<option value="2" selected>');
    expect(open.get('1')).toEqual(opening('1', 2, 1));
    const closed = await follow('/events/1/cohosts', {
      spots: '0',
      version: '1',
    });
    expect(squash(closed.text)).toContain('Not open to co-hosts');
  });

  it('someone who does not host the event gets a 403', async () => {
    const { post, store } = await cohostApp({
      who: HOST_ME,
      events: [event()],
    });
    for (const id of ['1', '999', 'a-b']) {
      const res = await post(`/events/${id}/cohosts`, {
        spots: '1',
        version: '0',
      });
      expect(res.status).toBe(403);
    }
    expect(store.setOpening).not.toHaveBeenCalled();
  });

  it('spots above the cap are refused with the allowed number', async () => {
    const { follow, store } = await cohostApp({
      who: HOST_ME,
      events: [
        mine({
          hosts: [ME, '2', '3'].map((id) => ({ id, name: 'Sample Host' })),
        }),
      ],
    });
    const res = await follow('/events/1/cohosts', { spots: '3', version: '0' });
    expect(squash(res.text)).toContain('up to 2 co-host spots');
    expect(store.setOpening).not.toHaveBeenCalled();
    expect(res.text).not.toContain('<option value="3"');
  });

  it('a stale page is told the setting changed, and changes nothing', async () => {
    const { follow, open } = await cohostApp({
      ...hosting,
      openings: [opening('1', 1, 4)],
    });
    const res = await follow('/events/1/cohosts', { spots: '3', version: '3' });
    expect(squash(res.text)).toContain('Someone changed this setting');
    expect(open.get('1')?.spots).toBe(1);
  });

  it('nothing opens within 2 days of the start, or on a cancelled event', async () => {
    for (const over of [{ dateTime: inHours(47) }, { counted: false }]) {
      const { get, follow, store } = await cohostApp({
        who: HOST_ME,
        events: [mine(over)],
      });
      expect((await get('')).text).not.toContain('/events/1/cohosts');
      const res = await follow('/events/1/cohosts', {
        spots: '1',
        version: '0',
      });
      expect(squash(res.text)).toContain("can't be opened to co-hosts");
      expect(store.setOpening).not.toHaveBeenCalled();
    }
  });

  it('a value that is not a number of spots changes nothing', async () => {
    const { follow, store } = await cohostApp(hosting);
    for (const spots of ['', '-1', '1.5', 'x']) {
      const res = await follow('/events/1/cohosts', { spots, version: '0' });
      expect(squash(res.text)).toContain('Pick a number of spots');
    }
    expect(store.setOpening).not.toHaveBeenCalled();
  });

  it('a store that cannot be read: Home says so and offers no form; saving is a 503', async () => {
    const { get, post } = await cohostApp({
      ...hosting,
      deps: { store: down },
    });
    const home = await get('');
    expect(home.status).toBe(200);
    expect(squash(home.text)).toContain(
      "Co-host settings can't be loaded right now",
    );
    expect(home.text).not.toContain('/events/1/cohosts');
    expect(squash(home.text)).not.toContain('Not open to co-hosts');
    expect(
      (await post('/events/1/cohosts', { spots: '1', version: '0' })).status,
    ).toBe(503);
  });

  it('needs the CSRF token', async () => {
    const { post, store } = await cohostApp(hosting);
    const res = await post(
      '/events/1/cohosts',
      { spots: '1', version: '0' },
      'wrong',
    );
    expect(res.status).toBe(403);
    expect(store.setOpening).not.toHaveBeenCalled();
  });
});

describe('requestViewer', () => {
  const viewer = (
    over: Partial<{
      userId: string;
      role: 'host' | 'member';
      event: ReturnType<typeof event> | undefined;
      leader: boolean;
    }>,
  ) => {
    const o = {
      userId: ME,
      role: 'host' as const,
      event: mine(),
      leader: false,
      ...over,
    };
    return requestViewer(
      cohostRequest(),
      o.event,
      { userId: o.userId, role: o.role },
      o.leader,
    );
  };

  it('is the volunteer, a host with the host role, a leader, or nobody', () => {
    expect(viewer({ userId: '5001', role: 'member' })).toBe('volunteer');
    expect(viewer({})).toBe('host');
    expect(viewer({ role: 'member' })).toBeUndefined();
    expect(viewer({ event: event() })).toBeUndefined();
    expect(viewer({ event: undefined })).toBeUndefined();
    expect(viewer({ event: undefined, leader: true })).toBe('leader');
    // A host list for some other event proves nothing.
    expect(viewer({ event: mine({ id: '2' }) })).toBeUndefined();
    // Never the judge of their own request.
    expect(
      viewer({
        userId: '5001',
        event: event({ hosts: [{ id: '5001', name: 'A' }] }),
      }),
    ).toBe('volunteer');
  });
});

describe('volunteering', () => {
  const open = { openings: [opening('1')] };

  it('saves the note and opens the request', async () => {
    const { get, follow, rows, store } = await cohostApp(open);
    expect((await get('/path/cohost')).text).toContain(
      'action="/host/path/cohost/volunteer"',
    );
    const res = await follow('/path/cohost/volunteer', {
      event: '1',
      note: '  I can bring\r\nsnacks. ',
    });
    expect(rows[0]).toMatchObject({
      eventId: '1',
      meetupMemberId: ME,
      note: 'I can bring\nsnacks.',
    });
    const text = squash(res.text);
    expect(text).toContain('Your request was sent');
    expect(text).toContain('Waiting for an answer');
    expect(text).toContain('I can bring snacks.');
    expect(store.volunteer).toHaveBeenCalledTimes(1);
    // The list now leads to the request instead of offering a second one.
    const list = await get('/path/cohost');
    expect(list.text).toContain('/host/path/cohost/request?id=100');
    expect(list.text).not.toContain('action="/host/path/cohost/volunteer"');
  });

  it.each([
    [{ suspended: true }, "can't volunteer while you are suspended"],
    [{ banned: true }, "can't volunteer"],
    [{ attended: 1 }, '1 of 3 events'],
    [{ quizPassed: false }, 'pass the quiz'],
  ])('refuses %o, read again at that moment', async (facts, says) => {
    const { get, follow, store } = await cohostApp({ ...open, facts });
    expect((await get('/path/cohost')).text).not.toContain(
      'action="/host/path/cohost/volunteer"',
    );
    const res = await follow('/path/cohost/volunteer', { event: '1' });
    expect(squash(res.text)).toContain(says);
    expect(store.volunteer).not.toHaveBeenCalled();
  });

  it.each([
    { suspended: undefined },
    { banned: undefined },
    { attended: undefined },
    { quizPassed: undefined },
  ])('%o: a 503, and nothing saved', async (facts) => {
    const { get, post, store } = await cohostApp({ ...open, facts });
    const res = await post('/path/cohost/volunteer', { event: '1' });
    expect(res.status).toBe(503);
    expect(squash(res.text)).toContain('Nothing was sent');
    expect(store.volunteer).not.toHaveBeenCalled();
    expect((await get('/path/cohost')).text).not.toContain(
      'action="/host/path/cohost/volunteer"',
    );
  });

  it('refuses an event that is not open, unknown, or theirs', async () => {
    for (const [events, openings, says] of [
      [[event()], [], 'no longer open'],
      [[event({ id: '2' })], [opening('1')], 'no longer open'],
      [[event({ dateTime: inHours(47) })], [opening('1')], 'no longer open'],
      [[event({ counted: false })], [opening('1')], 'no longer open'],
      [[mine()], [opening('1')], 'already a host'],
    ] as const) {
      const { follow, store } = await cohostApp({
        who: HOST_ME,
        events: [...events],
        openings: [...openings],
      });
      const res = await follow('/path/cohost/volunteer', { event: '1' });
      expect(squash(res.text)).toContain(says);
      expect(store.volunteer).not.toHaveBeenCalled();
    }
  });

  it('says why when the store refuses', async () => {
    for (const [code, says] of [
      ['already', 'already volunteered'],
      ['too-many', '3 requests waiting'],
      ['declined-before', 'said no'],
    ] as const) {
      const { follow, store } = await cohostApp(open);
      store.volunteer.mockResolvedValue({ code });
      const res = await follow('/path/cohost/volunteer', { event: '1' });
      expect(squash(res.text)).toContain(says);
    }
  });

  it('tells the store which waiting requests closed on their own', async () => {
    const { post, store } = await cohostApp({
      ...open,
      events: [event(), event({ id: '2', dateTime: inHours(23) })],
      requests: [
        cohostRequest({
          id: '7',
          eventId: '2',
          meetupMemberId: ME,
          updatedAt: AN_HOUR_AGO,
        }),
        cohostRequest({
          id: '8',
          eventId: 'gone',
          meetupMemberId: ME,
          updatedAt: AN_HOUR_AGO,
        }),
        // Moved to a recreated event the events list does not have yet.
        cohostRequest({ id: '9', eventId: 'new', meetupMemberId: ME }),
      ],
    });
    await post('/path/cohost/volunteer', { event: '1' });
    expect(store.volunteer.mock.calls[0][0].lapsedIds?.sort()).toEqual([
      '7',
      '8',
    ]);
  });

  it.each(['withdrawn', 'lapsed'] as const)(
    'offers the form again after a request that is %s',
    async (status) => {
      const { get } = await cohostApp({
        ...open,
        requests: [cohostRequest({ meetupMemberId: ME, status })],
      });
      expect((await get('/path/cohost')).text).toContain(
        'action="/host/path/cohost/volunteer"',
      );
    },
  );

  it('a note over 1,000 characters is refused, and kept', async () => {
    const { post, store } = await cohostApp(open);
    const note = `${'é'.repeat(1000)}Z`;
    const res = await post('/path/cohost/volunteer', { event: '1', note });
    expect(res.status).toBe(422);
    expect(res.text).toContain(note);
    expect(squash(res.text)).toContain('up to 1000 characters');
    expect(store.volunteer).not.toHaveBeenCalled();
    // 1,000 emoji are 2,000 UTF-16 units, and still 1,000 characters.
    const emoji = await post('/path/cohost/volunteer', {
      event: '1',
      note: '🍜'.repeat(1000),
    });
    expect(emoji.status).toBe(303);
  });
});

/** Someone else's request on an event I host. */
const asHost = {
  who: HOST_ME,
  events: [mine()],
  requests: [cohostRequest({ note: 'I love board games.' })],
};
/** My own request, as a member who never hosted. */
const asVolunteer = {
  requests: [cohostRequest({ meetupMemberId: ME, memberName: 'Dee' })],
};
const PAGE = '/path/cohost/request?id=7';

describe('the request page', () => {
  it('someone else’s request is exactly the page of an unknown id', async () => {
    const { get, post } = await cohostApp({ requests: [cohostRequest()] });
    const clean = (text: string) => text.replace(/nonce="[^"]+"/g, '');
    const other = await get(PAGE);
    const unknown = await get('/path/cohost/request?id=999');
    expect([other.status, unknown.status]).toEqual([404, 404]);
    expect(clean(other.text)).toBe(clean(unknown.text));
    expect((await get('/path/cohost/request')).status).toBe(404);
    expect((await get('/path/cohost/request?id=x')).status).toBe(404);
    for (const path of ['/path/cohost/withdraw', '/path/cohost/comment']) {
      const [a, b] = [
        await post(path, { id: '7', version: '1', comment: 'hi' }),
        await post(path, { id: '999', version: '1', comment: 'hi' }),
      ];
      expect([a.status, b.status]).toEqual([404, 404]);
    }
  });

  it('while Meetup is down, both are the same 503', async () => {
    const { get } = await cohostApp({
      requests: [cohostRequest()],
      events: down,
    });
    const clean = (text: string) => text.replace(/nonce="[^"]+"/g, '');
    const other = await get(PAGE);
    const unknown = await get('/path/cohost/request?id=999');
    expect([other.status, unknown.status]).toEqual([503, 503]);
    expect(clean(other.text)).toBe(clean(unknown.text));
  });

  it('a first-time co-host sees their own request, and no host page', async () => {
    const { get } = await cohostApp({
      requests: [cohostRequest({ meetupMemberId: ME, status: 'accepted' })],
    });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(squash(res.text)).toContain('Accepted');
    expect(res.text).not.toContain('/host/cohost/decline');
    expect(res.text).not.toContain('Events attended');
    expect((await get('/calendar')).status).toBe(403);
    expect((await get('/create')).status).toBe(403);
  });

  it('a volunteer sees their request while Meetup is down', async () => {
    const { get } = await cohostApp({ ...asVolunteer, events: down });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(squash(res.text)).toContain("event can't be loaded");
    expect(squash(res.text)).not.toContain('Closed');
  });

  it('a host sees who asks, with events attended and hosted, and can answer', async () => {
    const { get } = await cohostApp(asHost);
    const res = await get(PAGE);
    const text = squash(res.text);
    expect(text).toContain('Sample Ann');
    expect(text).toContain('I love board games.');
    expect(text).toMatch(/Events attended: 11/);
    expect(text).toMatch(/Events hosted: 6/);
    expect(res.text).toContain('action="/host/cohost/accept"');
    expect(res.text).toContain('formaction="/host/cohost/decline"');
    expect(res.text).toContain('href="https://www.meetup.com/members/5001/"');
    expect(res.text).not.toContain('/withdraw"');
  });

  it('a host never sees no-shows or suspensions', async () => {
    let asked = false;
    const { get } = await cohostApp({
      ...asHost,
      deps: {
        facts: async () => {
          asked = true;
          return {
            isHost: false,
            attended: 11,
            quizPassed: true,
            suspended: true,
            banned: true,
          };
        },
      },
    });
    const text = squash((await get(PAGE)).text);
    expect(text).not.toMatch(/suspen|no.show|banned/i);
    // Not even read for this page.
    expect(asked).toBe(false);
  });

  it('counts that cannot be read say so, never 0', async () => {
    const { get } = await cohostApp({
      ...asHost,
      deps: { attended: down, hostedCounts: down },
    });
    const text = squash((await get(PAGE)).text);
    expect(text).toMatch(/Events attended: can't be loaded/);
    expect(text).toMatch(/Events hosted: can't be loaded/);
  });

  it('an unreadable store is a 503', async () => {
    const { get } = await cohostApp({ ...asHost, deps: { store: down } });
    expect((await get(PAGE)).status).toBe(503);
  });
});

describe('leadership', () => {
  const leader = (isLeadership: () => Promise<boolean>, badge = true) => ({
    who: hostWith(badge ? ['leadership'] : []),
    requests: [cohostRequest()],
    deps: { isLeadership },
  });

  it('can read and comment, not answer', async () => {
    const { get, post, thread } = await cohostApp(leader(async () => true));
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(squash(res.text)).toMatch(/Events attended: 11/);
    expect(res.text).not.toContain('/host/cohost/decline');
    expect(
      (await post('/path/cohost/comment', { id: '7', comment: 'Hello' }))
        .status,
    ).toBe(303);
    expect(thread).toHaveLength(1);
    expect(
      (await post('/cohost/decline', { id: '7', version: '1' })).status,
    ).toBe(403);
  });

  it('is checked live: a badge alone is a 404, a failed check a 503', async () => {
    const stale = await cohostApp(leader(async () => false));
    expect((await stale.get(PAGE)).status).toBe(404);
    const failed = await cohostApp(leader(down));
    expect((await failed.get(PAGE)).status).toBe(503);
    // Without the badge there is nothing to check, and nothing to reveal.
    const nobody = await cohostApp(leader(down, false));
    expect((await nobody.get(PAGE)).status).toBe(404);
  });
});

describe('declining', () => {
  const answer = { id: '7', version: '1' };

  it('saves the note, and the volunteer reads it', async () => {
    const { follow, rows } = await cohostApp(asHost);
    const res = await follow('/cohost/decline', {
      ...answer,
      note: 'Next time!',
    });
    expect(squash(res.text)).toContain('You declined this request');
    expect(squash(res.text)).toContain('Next time!');
    expect(rows[0]).toMatchObject({ status: 'declined', decidedBy: ME });
    const { get } = await cohostApp({
      requests: [{ ...rows[0], meetupMemberId: ME }],
    });
    expect(squash((await get(PAGE)).text)).toContain('Next time!');
  });

  it('twice says it was already answered', async () => {
    const { follow, rows } = await cohostApp(asHost);
    await follow('/cohost/decline', { ...answer, note: 'First' });
    const again = await follow('/cohost/decline', {
      ...answer,
      note: 'Second',
    });
    expect(squash(again.text)).toContain('already answered');
    expect(rows[0].decisionNote).toBe('First');
  });

  it('a request on an event within a day reads "Closed" and cannot be answered', async () => {
    const { get, follow, rows } = await cohostApp({
      ...asHost,
      events: [mine({ dateTime: inHours(23) })],
    });
    const page = await get(PAGE);
    expect(squash(page.text)).toContain('Closed');
    expect(page.text).not.toContain('action="/host/cohost/decline"');
    const res = await follow('/cohost/decline', answer);
    expect(squash(res.text)).toContain('closed, so nothing changed');
    expect(rows[0].status).toBe('pending');
  });

  it('a host outside the audience can open, comment and decline', async () => {
    const { get, follow, rows } = await cohostApp({
      ...asHost,
      audience: false,
    });
    expect((await get(PAGE)).status).toBe(200);
    await follow('/path/cohost/comment', { id: '7', comment: 'Hi' });
    const res = await follow('/cohost/decline', answer);
    expect(res.status).toBe(200);
    expect(rows[0].status).toBe('declined');
  });

  it('a member cannot reach it, and another host gets a 404', async () => {
    const member = await cohostApp(asVolunteer);
    expect((await member.post('/cohost/decline', answer)).status).toBe(403);
    const other = await cohostApp({
      who: HOST_ME,
      requests: [cohostRequest()],
    });
    expect((await other.post('/cohost/decline', answer)).status).toBe(404);
    expect(other.rows[0].status).toBe('pending');
  });

  it('a note over 1,000 characters is refused, and kept', async () => {
    const { post, rows } = await cohostApp(asHost);
    const note = `${'a'.repeat(1000)}Z`;
    const res = await post('/cohost/decline', { ...answer, note });
    expect(res.status).toBe(422);
    expect(res.text).toContain(note);
    expect(rows[0].status).toBe('pending');
  });
});

describe('withdrawing', () => {
  it('is the volunteer’s, once', async () => {
    const { get, follow, rows } = await cohostApp(asVolunteer);
    expect((await get(PAGE)).text).toContain(
      'action="/host/path/cohost/withdraw"',
    );
    const res = await follow('/path/cohost/withdraw', {
      id: '7',
      version: '1',
    });
    expect(squash(res.text)).toContain('You withdrew your request');
    expect(rows[0].status).toBe('withdrawn');
    expect(res.text).not.toContain('/withdraw"');
  });

  it('after a decline changes nothing', async () => {
    const { follow, rows } = await cohostApp({
      requests: [
        cohostRequest({ meetupMemberId: ME, status: 'declined', version: 2 }),
      ],
    });
    for (const version of ['1', '2', 'x']) {
      const res = await follow('/path/cohost/withdraw', { id: '7', version });
      expect(squash(res.text)).toContain('already answered');
    }
    expect(rows[0].status).toBe('declined');
  });

  it('a host cannot withdraw for the volunteer', async () => {
    const { post, rows } = await cohostApp(asHost);
    const res = await post('/path/cohost/withdraw', { id: '7', version: '1' });
    expect(res.status).toBe(404);
    expect(rows[0].status).toBe('pending');
  });
});

describe('comments', () => {
  it('shows HTML as text, with the writer’s name', async () => {
    const { follow, thread } = await cohostApp(asVolunteer);
    const res = await follow('/path/cohost/comment', {
      id: '7',
      comment: '<img src=x onerror=alert(1)>\u0000 hi',
    });
    expect(res.text).not.toContain('<img src=x');
    expect(res.text).toContain('&lt;img src=x onerror=alert(1)&gt; hi');
    expect(thread[0]).toMatchObject({ requestId: '7', authorId: ME });
  });

  it('1,001 characters are refused with the text kept; empty is refused', async () => {
    const { post, follow, thread } = await cohostApp(asVolunteer);
    const comment = `${'a'.repeat(1000)}Z`;
    const long = await post('/path/cohost/comment', { id: '7', comment });
    expect(long.status).toBe(422);
    expect(long.text).toContain(comment);
    for (const blank of ['', ' \n ']) {
      const res = await follow('/path/cohost/comment', {
        id: '7',
        comment: blank,
      });
      expect(squash(res.text)).toContain('Write something first');
    }
    expect(thread).toHaveLength(0);
  });
});

describe('Home', () => {
  it('a host sees the requests waiting for them, not the closed ones', async () => {
    const { get } = await cohostApp({
      who: HOST_ME,
      events: [mine(), mine({ id: '2', dateTime: inHours(20) })],
      requests: [
        cohostRequest({ id: '7', memberName: 'Sample Ann' }),
        cohostRequest({
          id: '8',
          memberName: 'Sample Ben',
          status: 'declined',
        }),
        cohostRequest({ id: '9', memberName: 'Sample Cat', eventId: '2' }),
      ],
    });
    const { text } = await get('');
    expect(text).toContain('/host/path/cohost/request?id=7');
    expect(text).toContain('Sample Ann');
    expect(text).not.toContain('Sample Ben');
    expect(text).not.toContain('Sample Cat');
  });

  it('says when requests that can still be answered cannot be read', async () => {
    const note = "Co-host settings can't be loaded right now";
    const at = async (hours: number) => {
      const { get } = await cohostApp({
        who: HOST_ME,
        events: [mine({ dateTime: inHours(hours) })],
        deps: { store: down },
      });
      return squash((await get('')).text);
    };
    // Too late to open the event, but requests wait until a day before.
    expect(await at(30)).toContain(note);
    expect(await at(23)).not.toContain(note);
  });

  it('a member sees their own requests, and nothing when there are none', async () => {
    const { get } = await cohostApp(asVolunteer);
    const { text } = await get('');
    expect(text).toContain('Your co-host requests');
    expect(text).toContain('/host/path/cohost/request?id=7');
    const none = await cohostApp();
    expect((await none.get('')).text).not.toContain('Your co-host requests');
  });

  it('requests that cannot be read say so', async () => {
    for (const options of [{ deps: { store: down } }, { events: down }]) {
      const { get } = await cohostApp({ ...asVolunteer, ...options });
      const res = await get('');
      expect(res.status).toBe(200);
      expect(squash(res.text)).toContain(
        "Your co-host requests can't be loaded right now",
      );
    }
  });
});
