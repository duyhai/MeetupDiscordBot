/* eslint-disable no-await-in-loop -- one app and one form at a time */
import { afterEach, describe, expect, it } from 'vitest';

import {
  HOST_ME,
  ME,
  cohostApp,
  cohostRequest,
  down,
  event,
  inHours,
  mine,
  squash,
} from './cohostFakes.js';
import { closeServers } from './hostHarness.js';

afterEach(closeServers);

const opening = (eventId: string, spots = 1, version = 1) => ({
  eventId,
  spots,
  version,
});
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
