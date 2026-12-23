/* eslint-disable no-await-in-loop -- one app and one form at a time */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChangeCode } from '../../../src/lib/hostingPath/changeHosts.js';
import type { CohostRequest } from '../../../src/lib/repositories/postgresCohostRepository.js';
import {
  HOST_ME,
  ME,
  MEMBER,
  NOW,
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

const PAGE = '/path/cohost/request?id=7';
const OPEN = [{ eventId: '1', spots: 2, version: 1 }];
const ANN = '5001';
const STUCK = new Date(NOW.getTime() - 11 * 60 * 1000);
const FORM = { id: '7', version: '1' };

const asHost = (over: Partial<CohostRequest> = {}) => ({
  who: HOST_ME,
  events: [mine()],
  openings: OPEN,
  requests: [cohostRequest(over)],
});
/** Ann's place, taken by me: accepted, and listed on Meetup. */
const asCohost = (over: Partial<CohostRequest> = {}) => ({
  who: MEMBER,
  events: [
    event({
      hosts: [
        { id: '900', name: 'Sample Host' },
        { id: ME, name: 'Dee' },
      ],
    }),
  ],
  openings: OPEN,
  requests: [
    cohostRequest({ meetupMemberId: ME, status: 'accepted', ...over }),
  ],
});

describe('accepting', () => {
  it('adds the volunteer on Meetup, keeps the note, and says so', async () => {
    const { follow, hosts, rows } = await cohostApp(asHost());
    const res = await follow('/cohost/accept', { ...FORM, note: 'See you!' });
    expect(squash(res.text)).toContain('now a co-host on Meetup');
    expect(hosts.write.mock.calls).toEqual([['1', [ME, ANN]]]);
    expect(rows[0]).toMatchObject({
      status: 'accepted',
      decisionNote: 'See you!',
    });
  });

  it('a member is refused before anything is read', async () => {
    const { post, hosts, store } = await cohostApp({
      ...asHost(),
      who: MEMBER,
    });
    for (const path of ['accept', 'retry', 'confirm', 'remove']) {
      expect((await post(`/cohost/${path}`, FORM)).status).toBe(403);
    }
    expect(hosts.read).not.toHaveBeenCalled();
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('a host of another event, and the volunteer, cannot accept', async () => {
    const stranger = await cohostApp({ ...asHost(), events: [event()] });
    expect((await stranger.post('/cohost/accept', FORM)).status).toBe(404);
    const own = await cohostApp(asHost({ meetupMemberId: ME }));
    expect((await own.post('/cohost/accept', FORM)).status).toBe(403);
    expect(own.store.claim).not.toHaveBeenCalled();
  });

  it('needs the form token', async () => {
    const { post, store } = await cohostApp(asHost());
    expect((await post('/cohost/accept', FORM, 'wrong')).status).toBe(403);
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('someone taken off the event on Meetup a minute ago can no longer answer', async () => {
    for (const [path, status] of [
      ['accept', 'pending'],
      ['retry', 'needs_hand'],
      ['confirm', 'needs_hand'],
      ['decline', 'needs_hand'],
      ['remove', 'accepted'],
    ] as const) {
      const { post, hosts, live, store } = await cohostApp(asHost({ status }));
      // The events list still names me.
      live.set('1', { ...live.get('1'), hostIds: ['900', ANN] });
      const res = await post(`/cohost/${path}`, FORM);
      expect(res.status).toBe(403);
      expect(squash(res.text)).toContain('Not your event');
      expect(store.claim).not.toHaveBeenCalled();
      expect(hosts.write).not.toHaveBeenCalled();
    }
  });

  it('when Meetup cannot be read, nothing is claimed', async () => {
    const { follow, hosts, store } = await cohostApp(asHost());
    hosts.read.mockRejectedValue(new Error('down'));
    const res = await follow('/cohost/accept', FORM);
    expect(squash(res.text)).toContain('Nothing was changed');
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('a closed request, one already answered, or an old page changes nothing', async () => {
    const late = await cohostApp({
      ...asHost(),
      events: [mine({ dateTime: inHours(23) })],
    });
    expect(squash((await late.follow('/cohost/accept', FORM)).text)).toContain(
      'This request is closed',
    );
    const declined = await cohostApp(asHost({ status: 'declined' }));
    expect(
      squash((await declined.follow('/cohost/accept', FORM)).text),
    ).toContain('already answered');
    const old = await cohostApp(asHost({ version: 2 }));
    expect(squash((await old.follow('/cohost/accept', FORM)).text)).toContain(
      'changed since you opened the page',
    );
    for (const { hosts } of [late, declined, old]) {
      expect(hosts.write).not.toHaveBeenCalled();
    }
  });

  it('a note over 1,000 characters is refused, and kept', async () => {
    const { post, store } = await cohostApp(asHost());
    const note = 'n'.repeat(1001);
    const res = await post('/cohost/accept', { ...FORM, note });
    expect(res.status).toBe(422);
    expect(res.text).toContain(note);
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('switched off: says so, offers only Decline, and a post changes nothing', async () => {
    const { get, follow, hosts, store } = await cohostApp(asHost());
    hosts.writesAllowed.mockReturnValue(false);
    const says = "Accepting isn't switched on for this event yet.";
    const page = await get(PAGE);
    expect(squash(page.text)).toContain(says);
    expect(page.text).not.toContain('/host/cohost/accept');
    expect(page.text).toContain('action="/host/cohost/decline"');
    expect(squash((await follow('/cohost/accept', FORM)).text)).toContain(says);
    expect(hosts.read).not.toHaveBeenCalled();
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('stops waiting for a slow Meetup, and the change goes on', async () => {
    const { follow, hosts, rows } = await cohostApp(asHost());
    let release = () => {};
    const write = hosts.write.getMockImplementation();
    hosts.write.mockImplementation(async (id, hostIds) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return write?.(id, hostIds);
    });
    const res = await follow('/cohost/accept', FORM);
    expect(squash(res.text)).toContain('taking longer than usual');
    expect(rows[0].status).toBe('accepting');
    release();
    await vi.waitFor(() => {
      expect(rows[0].status).toBe('accepted');
    });
  });

  it('a store that is down is a 503', async () => {
    const { post, store } = await cohostApp(asHost());
    store.claim.mockRejectedValue(new Error('down'));
    expect((await post('/cohost/accept', FORM)).status).toBe(503);
  });
});

describe('needs a hand', () => {
  const failed = {
    status: 'needs_hand' as const,
    failure: 'Meetup does not list the co-host.',
  };

  it('tells the host what to do, and Retry finishes it without a second write', async () => {
    const { get, follow, hosts, live, rows } = await cohostApp(asHost(failed));
    const page = await get(PAGE);
    const text = squash(page.text);
    expect(text).toContain('Needs a hand');
    expect(text).toContain(failed.failure);
    expect(text).toContain("won't add them twice");
    expect(page.text).toContain('action="/host/cohost/retry"');
    expect(page.text).not.toContain('/host/cohost/accept');
    live.set('1', { ...live.get('1'), hostIds: [ME, ANN] });
    await follow('/cohost/retry', FORM);
    expect(rows[0].status).toBe('accepted');
    expect(hosts.write).not.toHaveBeenCalled();
  });

  it('a failed accept lands there', async () => {
    const { follow, hosts, rows } = await cohostApp(asHost());
    hosts.write.mockRejectedValue(new Error('no'));
    const text = squash((await follow('/cohost/accept', FORM)).text);
    expect(text).toContain('could not confirm');
    expect(rows[0].status).toBe('needs_hand');
    expect(hosts.alert).toHaveBeenCalledTimes(1);
  });

  it('Retry is only for a request that needs it', async () => {
    const { follow, store } = await cohostApp(asHost());
    const res = await follow('/cohost/retry', FORM);
    expect(squash(res.text)).toContain('already answered');
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('an accept that lost its process can be retried after 10 minutes', async () => {
    const button = 'action="/host/cohost/retry"';
    const running = await cohostApp(asHost({ status: 'accepting' }));
    expect((await running.get(PAGE)).text).not.toContain(button);
    const stuck = await cohostApp(
      asHost({ status: 'accepting', updatedAt: STUCK }),
    );
    expect((await stuck.get(PAGE)).text).toContain(button);
    await stuck.follow('/cohost/retry', FORM);
    expect(stuck.rows[0].status).toBe('accepted');
  });

  it('the volunteer is not shown the reason', async () => {
    const { get } = await cohostApp({
      requests: [cohostRequest({ ...failed, meetupMemberId: ME })],
    });
    const text = squash((await get(PAGE)).text);
    expect(text).toContain('A host said yes');
    expect(text).not.toContain(failed.failure);
    expect(text).not.toContain('Needs a hand');
  });

  it('is on the Home page of the hosts', async () => {
    const { get } = await cohostApp(asHost(failed));
    const { text } = await get('');
    expect(text).toContain('/host/path/cohost/request?id=7');
    // Home says what is stuck, on top and under the event, in the same words.
    expect(squash(text).split('as a co-host did not finish')).toHaveLength(3);
  });
});

describe('someone who may not co-host now', () => {
  const NEUTRAL =
    "The site can't add this person as a co-host right now. Ask the 1.5 Leadership Team.";

  it.each([
    ['accept', { status: 'pending' as const }],
    ['retry', { status: 'needs_hand' as const, failure: 'It broke.' }],
    ['confirm', { status: 'needs_hand' as const, failure: 'It broke.' }],
  ])(
    '%s says one neutral sentence, and the reason is nowhere',
    async (path, over) => {
      const texts: string[] = [];
      for (const facts of [{ suspended: true }, { banned: true }]) {
        const t = await cohostApp({ ...asHost(over), facts });
        const res = await t.follow(`/cohost/${path}`, FORM);
        const text = squash(res.text);
        expect(text).toContain(NEUTRAL);
        expect(text).not.toMatch(/suspen|ban(ned)?\b/i);
        texts.push(text);
        expect(t.store.claim).not.toHaveBeenCalled();
        expect(t.rows[0]).toEqual(cohostRequest(over));
        expect(t.hosts.write).not.toHaveBeenCalled();
        expect(t.hosts.alert).not.toHaveBeenCalled();
        expect(t.tell).not.toHaveBeenCalled();
        expect(squash((await t.get(PAGE)).text)).not.toMatch(/suspen|banned/i);
      }
      expect(texts[0]).toBe(texts[1]);
    },
  );

  it('when that cannot be read nothing is claimed', async () => {
    for (const facts of [{ suspended: undefined }, { banned: undefined }]) {
      const { follow, store } = await cohostApp({ ...asHost(), facts });
      const res = await follow('/cohost/accept', FORM);
      expect(squash(res.text)).toContain("can't be checked right now");
      expect(store.claim).not.toHaveBeenCalled();
    }
  });

  it('can still be removed, and step down', async () => {
    const facts = { suspended: true, banned: true };
    const host = await cohostApp({
      ...asHost({ status: 'needs_hand', failure: 'It broke.' }),
      facts,
    });
    host.live.set('1', { ...host.live.get('1'), hostIds: [ME, ANN] });
    await host.follow('/cohost/remove', FORM);
    expect(host.rows[0].status).toBe('removed');
    const own = await cohostApp({ ...asCohost(), facts });
    await own.follow('/path/cohost/step-down', FORM);
    expect(own.rows[0].status).toBe('stepped_down');
  });
});

describe('an accept that cannot go ahead', () => {
  it('keeps the note in the form', async () => {
    const { post, live, rows } = await cohostApp(asHost());
    live.set('1', { ...live.get('1'), hostIds: [ME, '1', '2', '3', '4'] });
    const res = await post('/cohost/accept', { ...FORM, note: 'See <you>!' });
    expect(res.status).toBe(409);
    expect(squash(res.text)).toContain('already has 5 hosts');
    expect(res.text).toMatch(
      /<textarea\s+name="note"[^>]*>\s*See &lt;you&gt;!</,
    );
    expect(res.text).not.toContain('Please use up to');
    // The form is for the request as it is now, so it can be sent again.
    expect(res.text).toContain(`name="version" value="${rows[0].version}"`);
    expect(rows[0]).toMatchObject({ status: 'pending', decisionNote: null });
  });
});

describe('ways out of needs a hand', () => {
  const failed = { status: 'needs_hand' as const, failure: 'It broke.' };
  const list = (t: Awaited<ReturnType<typeof cohostApp>>, ids: string[]) =>
    t.live.set('1', { ...t.live.get('1'), hostIds: ids });

  it('a host who checked the event can accept it as it is', async () => {
    const t = await cohostApp(asHost(failed));
    const page = await t.get(PAGE);
    expect(squash(page.text)).toContain("I've checked the event on Meetup");
    expect(page.text).toContain('action="/host/cohost/confirm"');
    expect(squash((await t.follow('/cohost/confirm', FORM)).text)).toContain(
      'Meetup does not list them',
    );
    expect(t.rows[0].status).toBe('needs_hand');
    list(t, [ME, ANN]);
    await t.follow('/cohost/confirm', FORM);
    expect(t.rows[0]).toMatchObject({ status: 'accepted', failure: null });
    expect(t.hosts.write).not.toHaveBeenCalled();
  });

  it('a host can decline while Meetup does not list them', async () => {
    const t = await cohostApp(asHost(failed));
    expect((await t.get(PAGE)).text).toContain('action="/host/cohost/decline"');
    list(t, [ME, ANN]);
    expect(squash((await t.follow('/cohost/decline', FORM)).text)).toContain(
      'Use Retry or Remove',
    );
    t.hosts.read.mockRejectedValueOnce(new Error('down'));
    expect(squash((await t.follow('/cohost/decline', FORM)).text)).toContain(
      "can't be checked right now",
    );
    t.hosts.read.mockReturnValueOnce(new Promise(() => {}));
    expect(squash((await t.follow('/cohost/decline', FORM)).text)).toContain(
      "can't be checked right now",
    );
    expect(t.rows[0].status).toBe('needs_hand');
    list(t, [ME]);
    await t.follow('/cohost/decline', FORM);
    expect(t.rows[0].status).toBe('declined');
  });

  it('the volunteer can withdraw while Meetup does not list them, else step down', async () => {
    const t = await cohostApp({
      ...asCohost(failed),
      requests: [cohostRequest({ ...failed, meetupMemberId: ME })],
    });
    const page = await t.get(PAGE);
    expect(page.text).toContain('action="/host/path/cohost/withdraw"');
    expect(page.text).toContain('action="/host/path/cohost/step-down"');
    expect(
      squash((await t.follow('/path/cohost/withdraw', FORM)).text),
    ).toContain('Use Step down');
    expect(t.rows[0].status).toBe('needs_hand');
    list(t, ['900']);
    await t.follow('/path/cohost/withdraw', FORM);
    expect(t.rows[0].status).toBe('withdrawn');
  });

  it('works while changes on Meetup are off', async () => {
    const t = await cohostApp(asHost(failed));
    t.hosts.writesAllowed.mockReturnValue(false);
    const page = await t.get(PAGE);
    expect(page.text).not.toContain('action="/host/cohost/retry"');
    expect(page.text).toContain('action="/host/cohost/decline"');
    await t.follow('/cohost/decline', FORM);
    expect(t.rows[0].status).toBe('declined');
  });
});

describe('a change that lost its process', () => {
  it.each(['accepting', 'removing'] as const)(
    '%s is on Home for the hosts after 10 minutes, with a way to try again',
    async (status) => {
      const link = '/host/path/cohost/request?id=7';
      const running = await cohostApp(asHost({ status }));
      expect((await running.get('')).text).not.toContain(link);
      const stuck = await cohostApp(asHost({ status, updatedAt: STUCK }));
      const home = await stuck.get('');
      expect(home.text).toContain(link);
      expect(squash(home.text)).toMatch(
        status === 'accepting'
          ? /Adding .+ as a co-host did not finish/
          : /is leaving as a co-host Did not finish/,
      );
      const page = await stuck.get(PAGE);
      expect(squash(page.text)).toContain('Did not finish');
      // The page Home's Finish opens is headed the way Home worded it.
      expect(squash(/<h1>[\s\S]*?<\/h1>/.exec(page.text)?.[0] ?? '')).toContain(
        status === 'removing' ? 'is leaving as a co-host' : 'wants to co-host',
      );
      expect(page.text).toContain('action="/host/cohost/remove"');
      await stuck.follow('/cohost/remove', FORM);
      expect(stuck.rows[0].status).toBe('removed');
    },
  );
});

describe('stepping down and removing', () => {
  it('the volunteer steps down, and only they leave the event', async () => {
    const { get, follow, hosts, rows } = await cohostApp(asCohost());
    expect((await get(PAGE)).text).toContain(
      'action="/host/path/cohost/step-down"',
    );
    const res = await follow('/path/cohost/step-down', FORM);
    expect(squash(res.text)).toContain('You are no longer a co-host');
    expect(hosts.write.mock.calls).toEqual([['1', ['900']]]);
    expect(rows[0].status).toBe('stepped_down');
  });

  it('is refused after the start, and not offered', async () => {
    const started = {
      ...asCohost(),
      events: [{ ...asCohost().events[0], dateTime: inHours(-1) }],
    };
    const { get, follow, hosts, rows } = await cohostApp(started);
    expect((await get(PAGE)).text).not.toContain('step-down"');
    const res = await follow('/path/cohost/step-down', FORM);
    expect(squash(res.text)).toContain('already started');
    expect(hosts.write).not.toHaveBeenCalled();
    expect(rows[0].status).toBe('accepted');
  });

  it('nobody steps down for someone else, or without being accepted', async () => {
    const other = await cohostApp(asHost({ status: 'accepted' }));
    expect((await other.post('/path/cohost/step-down', FORM)).status).toBe(404);
    const waiting = await cohostApp(asCohost({ status: 'pending' }));
    const res = await waiting.follow('/path/cohost/step-down', FORM);
    expect(squash(res.text)).toContain('nothing changed');
    expect(waiting.hosts.write).not.toHaveBeenCalled();
  });

  it('a host removes an accepted co-host', async () => {
    const { get, follow, live, hosts, rows } = await cohostApp(
      asHost({ status: 'accepted' }),
    );
    live.set('1', { ...live.get('1'), hostIds: [ME, ANN] });
    const page = await get(PAGE);
    expect(page.text).toContain('action="/host/cohost/remove"');
    expect(page.text).not.toContain('step-down"');
    const res = await follow('/cohost/remove', FORM);
    expect(squash(res.text)).toContain('no longer a co-host on Meetup');
    expect(hosts.write.mock.calls).toEqual([['1', [ME]]]);
    expect(rows[0].status).toBe('removed');
  });

  it('one that failed says why, to the volunteer too', async () => {
    const failure = 'Meetup still lists the co-host.';
    const own = await cohostApp(asCohost({ failure }));
    expect(squash((await own.get(PAGE)).text)).toContain(failure);
    const host = await cohostApp(asHost({ status: 'accepted', failure }));
    expect(squash((await host.get(PAGE)).text)).toContain(failure);
  });

  it('switched off: no buttons, and a post changes nothing', async () => {
    for (const [options, path] of [
      [asCohost(), '/path/cohost/step-down'],
      [asHost({ status: 'accepted' }), '/cohost/remove'],
    ] as const) {
      const { get, follow, hosts, store } = await cohostApp(options);
      hosts.writesAllowed.mockReturnValue(false);
      expect((await get(PAGE)).text).not.toContain(`action="/host${path}"`);
      expect(squash((await follow(path, FORM)).text)).toContain(
        "isn't switched on",
      );
      expect(store.claim).not.toHaveBeenCalled();
    }
  });
});

it('every outcome has its own sentence, for every button', async () => {
  const { get } = await cohostApp(asHost());
  const plain = squash((await get(PAGE)).text);
  const codes: Record<ChangeCode | 'slow', true> = {
    done: true,
    'needs-hand': true,
    busy: true,
    stale: true,
    full: true,
    started: true,
    cancelled: true,
    unavailable: true,
    'not-enabled': true,
    'not-now': true,
    'not-listed': true,
    slow: true,
  };
  for (const action of ['accept', 'retry', 'confirm', 'remove', 'step-down']) {
    const said = new Set<string>();
    for (const code of Object.keys(codes)) {
      const { text } = await get(`${PAGE}&result=${action}-${code}`);
      said.add(squash(text));
    }
    expect(said.has(plain)).toBe(false);
    expect(said.size).toBe(Object.keys(codes).length);
  }
});

describe('outside the audience', () => {
  it('a host can still accept on their own event; the volunteer cannot step down', async () => {
    const host = await cohostApp({ ...asHost(), audience: false });
    await host.follow('/cohost/accept', FORM);
    expect(host.rows[0].status).toBe('accepted');
    const own = await cohostApp({ ...asCohost(), audience: false });
    expect((await own.post('/path/cohost/step-down', FORM)).status).toBe(404);
    expect(own.hosts.write).not.toHaveBeenCalled();
  });
});

describe('names for people who cannot see the page', () => {
  it('repeated controls name their event', async () => {
    const title = 'Sample dinner';
    const name = (page: string, tag: string) =>
      [...page.matchAll(new RegExp(`<${tag}[ >][\\s\\S]*?</${tag}>`, 'g'))].map(
        (m) => squash(m[0]),
      );
    const list = await cohostApp({ openings: OPEN });
    const { text } = await list.get('/path/cohost');
    expect(
      name(text, 'button').filter((b) => b.includes('Volunteer to co-host')),
    ).toEqual([expect.stringContaining(title)]);
    expect(
      name(text, 'label').filter((l) => l.includes('Note for the hosts')),
    ).toEqual([expect.stringContaining(title)]);
    const home = await cohostApp({ who: HOST_ME, events: [mine()] });
    expect(
      name((await home.get('')).text, 'button').filter((b) =>
        b.includes('Save'),
      ),
    ).toEqual([expect.stringContaining(title)]);
  });
});

describe('the path while co-hosting', () => {
  it('step 3 names the event they are accepted for', async () => {
    const { get } = await cohostApp(asCohost());
    const page = await get('/path');
    expect(squash(page.text)).toContain("You're co-hosting Sample dinner");
    expect(page.text).toContain('/host/path/cohost/request?id=7');
    expect(squash((await get('')).text)).toContain(
      "You're co-hosting Sample dinner",
    );
  });

  it('says nothing about a request that is not accepted, or an event that is over', async () => {
    const waiting = await cohostApp(asCohost({ status: 'needs_hand' }));
    const past = await cohostApp({
      ...asCohost(),
      events: [{ ...asCohost().events[0], dateTime: inHours(-1) }],
    });
    for (const { get } of [waiting, past]) {
      expect(squash((await get('/path')).text)).not.toContain('co-hosting');
    }
  });

  it('a failed read leaves the step as it was', async () => {
    const { get } = await cohostApp({ ...asCohost(), deps: { store: down } });
    const res = await get('/path');
    expect(res.status).toBe(200);
    expect(squash(res.text)).not.toContain("You're co-hosting");
  });
});

describe('a removal that needs a hand', () => {
  const leaving = {
    status: 'needs_hand' as const,
    failure: 'It broke.',
    leaving: 'stepped_down' as const,
  };

  it('offers a host only to finish it, in words that fit', async () => {
    const t = await cohostApp(asHost(leaving));
    const page = await t.get(PAGE);
    const text = squash(page.text);
    expect(text).toContain('leaving as a co-host');
    expect(text).not.toContain('said yes');
    expect(text).not.toContain('Retry');
    expect(
      [...page.text.matchAll(/action="([^"]*cohost[^"]*)"/g)].map((m) => m[1]),
    ).toEqual(['/host/path/cohost/comment', '/host/cohost/remove']);
    await t.follow('/cohost/remove', FORM);
    // The volunteer left; a host only finished it.
    expect(t.rows[0].status).toBe('stepped_down');
  });

  it('offers the volunteer the same', async () => {
    const t = await cohostApp({
      ...asCohost(leaving),
      requests: [cohostRequest({ ...leaving, meetupMemberId: ME })],
    });
    const page = await t.get(PAGE);
    expect(squash(page.text)).toContain('You are leaving as a co-host');
    expect(page.text).toContain('action="/host/path/cohost/step-down"');
    expect(page.text).not.toContain('action="/host/path/cohost/withdraw"');
  });

  it.each(['retry', 'confirm', 'decline'])(
    'an old page cannot %s it',
    async (action) => {
      const t = await cohostApp(asHost(leaving));
      const res = await t.follow(`/cohost/${action}`, FORM);
      expect(squash(res.text)).toContain(
        'Nothing was changed. This co-host is leaving',
      );
      expect(t.rows[0]).toMatchObject(leaving);
      expect(t.hosts.write).not.toHaveBeenCalled();
    },
  );

  it('ends while changes are off, once Meetup no longer lists them', async () => {
    const t = await cohostApp(asHost(leaving));
    t.hosts.writesAllowed.mockReturnValue(false);
    const page = await t.get(PAGE);
    expect(squash(page.text)).toContain('remove them there first');
    expect(page.text).toContain('action="/host/cohost/remove"');
    await t.follow('/cohost/remove', FORM);
    expect(t.rows[0].status).toBe('stepped_down');
    expect(t.hosts.write).not.toHaveBeenCalled();
  });
});
