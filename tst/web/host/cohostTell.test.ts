import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CohostRequest } from '../../../src/lib/repositories/postgresCohostRepository.js';
import {
  HOST_ME,
  ME,
  MEMBER,
  cohostApp,
  cohostRequest,
  down,
  event,
  hostWith,
  squash,
} from './cohostFakes.js';
import { closeServers } from './hostHarness.js';

afterEach(closeServers);

const FORM = { id: '7', version: '1' };
const OPEN = [{ eventId: '1', spots: 3, version: 1 }];
const ANN = '5001';
const TWO_HOSTS = [
  { id: '900', name: 'Sample Host' },
  { id: '901', name: 'Sample Second' },
];
const MY_EVENT = event({ hosts: [{ id: ME, name: 'Dee' }, ...TWO_HOSTS] });

const asHost = (over: Partial<CohostRequest> = {}) => ({
  who: HOST_ME,
  events: [MY_EVENT],
  openings: OPEN,
  requests: [cohostRequest(over)],
});
const asVolunteer = (over: Partial<CohostRequest> = {}) => ({
  who: MEMBER,
  events: [event({ hosts: TWO_HOSTS })],
  openings: OPEN,
  requests: [cohostRequest({ meetupMemberId: ME, ...over })],
});
type App = Awaited<ReturnType<typeof cohostApp>>;

/** What was told, to whom: without the actor, and never the words written. */
async function told({ tell }: App) {
  await vi.waitFor(() => {
    expect(tell).toHaveBeenCalled();
  });
  expect(tell).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(tell.mock.calls)).not.toContain('secret');
  const [news, on, id, to, actor] = tell.mock.calls[0];
  expect(on).toEqual({ id: '1', title: 'Sample dinner' });
  expect(actor).toBe(ME);
  return [news, id, to];
}

describe('who is told', () => {
  it.each([
    ['/cohost/accept', 'accepted', {}],
    ['/cohost/decline', 'declined', {}],
    ['/cohost/retry', 'accepted', { status: 'needs_hand' as const }],
    ['/cohost/remove', 'removed', { status: 'accepted' as const }],
  ])('%s: the volunteer', async (path, news, over) => {
    const app = await cohostApp(asHost(over));
    await app.follow(path, { ...FORM, note: 'secret' });
    expect(await told(app)).toEqual([news, '7', [ANN]]);
  });

  it('volunteering: the hosts of the event', async () => {
    const app = await cohostApp({ ...asVolunteer(), requests: [] });
    await app.follow('/path/cohost/volunteer', { event: '1', note: 'secret' });
    expect(await told(app)).toEqual(['volunteered', '100', ['900', '901']]);
  });

  it('withdrawing and stepping down: the hosts', async () => {
    const back = await cohostApp(asVolunteer());
    await back.follow('/path/cohost/withdraw', FORM);
    expect(await told(back)).toEqual(['withdrawn', '7', ['900', '901']]);
    const down1 = await cohostApp({
      ...asVolunteer({ status: 'accepted' }),
      events: [event({ hosts: [...TWO_HOSTS, { id: ME, name: 'Dee' }] })],
    });
    await down1.follow('/path/cohost/step-down', FORM);
    expect(await told(down1)).toEqual(['stepped-down', '7', ['900', '901']]);
  });

  it('a comment: everyone in the thread but its author', async () => {
    const comment = { id: '7', comment: 'secret' };
    const host = await cohostApp(asHost());
    await host.follow('/path/cohost/comment', comment);
    expect(await told(host)).toEqual(['commented', '7', [ANN, '900', '901']]);
    const own = await cohostApp(asVolunteer());
    await own.follow('/path/cohost/comment', comment);
    expect(await told(own)).toEqual(['commented', '7', ['900', '901']]);
    const leader = await cohostApp({
      ...asHost(),
      who: hostWith(['leadership']),
      events: [event({ hosts: TWO_HOSTS })],
      deps: { isLeadership: async () => true },
    });
    await leader.follow('/path/cohost/comment', comment);
    expect(await told(leader)).toEqual(['commented', '7', [ANN, '900', '901']]);
  });

  it('a co-host added here who never hosted cannot open requests, so is not told', async () => {
    const joined = [
      cohostRequest({ id: '8', meetupMemberId: '900', status: 'accepted' }),
      cohostRequest({ id: '9', meetupMemberId: '901', status: 'accepted' }),
    ];
    const base = asVolunteer();
    const app = await cohostApp({
      ...base,
      requests: [...base.requests, ...joined],
      deps: {
        hostedCounts: async () =>
          new Map([
            ['900', 0],
            ['901', 2],
          ]),
      },
    });
    await app.follow('/path/cohost/withdraw', FORM);
    expect(await told(app)).toEqual(['withdrawn', '7', ['901']]);
  });
});

describe('when nobody is told', () => {
  it('nothing changed, or it still needs a hand', async () => {
    const old = await cohostApp(asHost({ version: 2 }));
    await old.follow('/cohost/accept', FORM);
    await old.follow('/cohost/decline', FORM);
    const failed = await cohostApp(asHost());
    failed.hosts.write.mockRejectedValue(new Error('no'));
    await failed.follow('/cohost/accept', FORM);
    expect(old.tell).not.toHaveBeenCalled();
    expect(failed.tell).not.toHaveBeenCalled();
  });
});

describe('messages never change the page', () => {
  it('one that fails, or hangs, leaves the result as it is', async () => {
    const failing = await cohostApp(asHost());
    failing.tell.mockRejectedValue(new Error('discord down'));
    const hanging = await cohostApp(asHost());
    hanging.tell.mockReturnValue(new Promise(() => {}));
    const says = async (app: App) =>
      squash((await app.follow('/cohost/accept', FORM)).text);
    expect(await says(failing)).toContain('now a co-host on Meetup');
    expect(await says(hanging)).toContain('now a co-host on Meetup');
  });

  it('nor does not knowing whom to tell', async () => {
    const base = asVolunteer();
    const { follow, tell } = await cohostApp({
      ...base,
      requests: [
        ...base.requests,
        cohostRequest({ id: '8', meetupMemberId: '900', status: 'accepted' }),
      ],
      deps: { hostedCounts: down },
    });
    const res = await follow('/path/cohost/withdraw', FORM);
    expect(squash(res.text)).toContain('You withdrew your request');
    expect(tell).not.toHaveBeenCalled();
  });

  it('a slow accept is told when it is done', async () => {
    const app = await cohostApp(asHost());
    let release = () => {};
    const write = app.hosts.write.getMockImplementation();
    app.hosts.write.mockImplementation(async (id, hostIds) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return write?.(id, hostIds);
    });
    await app.follow('/cohost/accept', FORM);
    expect(app.tell).not.toHaveBeenCalled();
    release();
    expect(await told(app)).toEqual(['accepted', '7', [ANN]]);
  });
});
