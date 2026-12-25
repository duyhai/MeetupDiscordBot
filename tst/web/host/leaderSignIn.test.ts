/**
 * Check-in for leadership who never hosted and are not linked: from the link
 * in a note to a mark, behind the real host router, the real resolveHost and
 * the real check-in routes. Invented people; Meetup and Discord are fakes.
 */
import type { RequestHandler } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GUEST_HOST_BLACKLIST } from '../../../src/constants.js';
import type { CheckinMark } from '../../../src/lib/checkin/types.js';
import {
  HostIdentity,
  HostResolveDeps,
  resolveHost,
} from '../../../src/lib/hosts/eligibility.js';
import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import {
  CheckinStore,
  registerCheckinRoutes,
} from '../../../src/web/host/checkinRoutes.js';
import {
  BAN_CHECK_MS,
  HostRouterDeps,
} from '../../../src/web/host/hostRouter.js';
import { ROLE_RECHECK_MS } from '../../../src/web/session.js';
import { LoopbackResponse } from '../../setup/loopbackServer.js';
import {
  COHOST_ID,
  EVENT_ID,
  END,
  HOUR,
  PEOPLE,
  START,
  idOf,
  sampleEvent,
} from './checkinFakes.js';
import {
  DISCORD_USER,
  MEETUP_SELF,
  ORIGIN,
  closeServers,
  makeHostApp,
} from './hostHarness.js';

afterEach(closeServers);

const KAI = idOf('Kai');
const PAGE = `/host/events/${EVENT_ID}/checkin`;
const FROM_NOTE = `${PAGE}?person=${KAI}`;
const STEP = '<h1>One more step</h1>';
const OTHER_MEETUP = '5151';
const ME = MEETUP_SELF.id;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** A browser: keeps cookies by name, as sent for /host. */
function browser(req: Awaited<ReturnType<typeof makeHostApp>>['req']) {
  const jar = new Map<string, string>();
  const keep = (res: LoopbackResponse) => {
    for (const line of (res.headers['set-cookie'] ??
      []) as unknown as string[]) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      if (/Max-Age=0/.test(line)) {
        jar.delete(pair.slice(0, at));
      } else {
        jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
    }
    return res;
  };
  const cookies = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  return {
    jar,
    get: async (path: string) =>
      keep(await req.get(path).set('Cookie', cookies())),
    post: async (path: string, body: Record<string, string>) =>
      keep(
        await req
          .post(path)
          .set('Cookie', cookies())
          .set('Origin', ORIGIN)
          .type('form')
          .send(body),
      ),
  };
}

async function world(over: Partial<HostRouterDeps> = {}) {
  const state = {
    t: Date.now(),
    /** Discord id to Meetup id. */
    links: new Map<string, string>(),
    banned: new Set<string>(),
    leaders: new Set<string>([DISCORD_USER.id]),
    hosted: 0,
    flag: true as boolean | Error,
    discordDown: false,
    event: sampleEvent({ hostsGoing: true }),
    at: START,
  };
  const isBanned: HostResolveDeps['isBanned'] = async (ids) =>
    [...ids.meetupIds, ...ids.discordIds].some((id) => state.banned.has(id));
  const isLeadership = vi.fn(async (id: string) => {
    if (state.discordDown) throw new Error('discord down');
    return state.leaders.has(id);
  });
  const sources: HostResolveDeps = {
    isBanned,
    discordIdForMeetup: async (id) => {
      return [...state.links].find(([, meetup]) => meetup === id)?.[0];
    },
    meetupIdForDiscord: async (id) => state.links.get(id),
    hasGuestHostRole: async () => false,
    pastHostedCount: async () => state.hosted,
    isPromoted: async () => false,
    staffRoles: async (id) => {
      return state.leaders.has(id) ? ['leadership'] : [];
    },
  };
  const marks = new Map<string, CheckinMark>();
  const mark = vi.fn(async (input: Parameters<CheckinStore['mark']>[0]) => {
    const made = { ...input, markedAt: START } as CheckinMark;
    marks.set(input.memberId, made);
    return made;
  });
  const countHereOnOpening = vi.fn(async () => null);
  const claimNote = vi.fn(async () => ({ state: 'claimed' as const, id: '1' }));
  const store = {
    photoChecked: async () => new Set<string>(),
    marksOf: async () => [...marks.values()],
    stateOf: async () => ({
      eventId: EVENT_ID,
      finishedAt: null,
      finishedBy: null,
    }),
    notesOf: async () => [],
    finish: vi.fn(async () => true),
    releaseNote: async () => undefined,
    mark,
    countHereOnOpening,
    claimNote,
  } satisfies CheckinStore;
  const flag = async () => {
    if (state.flag instanceof Error) throw state.flag;
    return state.flag;
  };
  const audit = vi.fn(async (_entry: LogEntry) => true);
  const alert = vi.fn(async (_entry: LogEntry) => true);
  const fetchIdentity = vi.fn(async () => DISCORD_USER);
  const { req, deps } = await makeHostApp({
    now: () => state.t,
    isBanned,
    resolve: (who: HostIdentity) => resolveHost(sources, who),
    isLeadership,
    checkin: flag,
    audit,
    discord: {
      buildLoginUrl: (s) => `https://discord.com/oauth2/authorize?state=${s}`,
      exchangeCode: async () => 'discord-access',
      fetchIdentity,
    },
    pages: (router) => {
      registerCheckinRoutes(router, {
        features: { decide: flag },
        event: async () => state.event,
        store: async () => store,
        photos: async () => ({
          facts: async () =>
            new Map(
              PEOPLE.map((n) => [
                idOf(n),
                { name: `Sample ${n}`, hasPhoto: true },
              ]),
            ),
          thumb: async () => PNG,
        }),
        isLeadership,
        alert,
        now: () => state.at,
      });
      router.get(['/', '/calendar', '/wrapped'], ((_req, res) => {
        res.send('some other page');
      }) as RequestHandler);
    },
    ...over,
  });
  const audits = () => audit.mock.calls.map(([entry]) => entry);
  return {
    state,
    req,
    deps,
    mark,
    marks,
    store,
    alert,
    audits,
    isLeadership,
    fetchIdentity,
    phone: browser(req),
  };
}
type World = Awaited<ReturnType<typeof world>>;
type Browser = World['phone'];

/** From a check-in address, signed out, to where the Meetup sign-in ends. */
async function meetupStep(phone: Browser, address = FROM_NOTE) {
  const out = await phone.get(address);
  const login = await phone.get(out.headers.location);
  const [, start] = /href="(\/host\/auth\/meetup\/start[^"]*)"/.exec(
    login.text,
  ) ?? [undefined, ''];
  const away = await phone.get(start.replaceAll('&amp;', '&'));
  const meetupState = new URL(away.headers.location).searchParams.get('state');
  return phone.get(`/host/auth/meetup/complete?state=${meetupState}&code=m`);
}
const discordState = (page: LoopbackResponse) =>
  /https:\/\/discord\.com\/oauth2\/authorize\?state=([^"&]+)/.exec(
    page.text,
  )?.[1] ?? '';
const discordStep = (
  phone: Browser,
  page: LoopbackResponse,
  query = '&code=d',
) =>
  phone.get(`/host/auth/discord/callback?state=${discordState(page)}${query}`);

async function signIn(phone: Browser, address = FROM_NOTE) {
  const step = await meetupStep(phone, address);
  expect(step.text).toContain(STEP);
  return discordStep(phone, step);
}
const csrfOf = (page: LoopbackResponse) =>
  /name="_csrf" value="([^"]+)"/.exec(page.text)?.[1] ?? '';

describe('leadership, never hosted, not linked', () => {
  it('goes from the link in a note to that person, and marks them under their own Meetup id', async () => {
    const w = await world();
    const { phone } = w;
    const done = await signIn(phone);
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(`${FROM_NOTE}#p-${KAI}`);
    // The step's cookies are used up.
    expect([...phone.jar.keys()]).toEqual(['host_sid']);

    const page = await phone.get(FROM_NOTE);
    expect(page.status).toBe(200);
    expect(page.text).toContain(`id="p-${KAI}"`);
    expect(page.text.replace(/\s+/g, ' ')).toContain(
      'You can see and change its check-in as leadership.',
    );
    // No menu of a host's or a member's pages.
    expect(page.text).not.toContain('aria-label="Host pages"');

    const marked = await phone.post(`${PAGE}/mark`, {
      _csrf: csrfOf(page),
      memberId: KAI,
      answer: 'matched',
    });
    expect(marked.status).toBe(303);
    expect(w.mark).toHaveBeenCalledWith(
      expect.objectContaining({ memberId: KAI, markedBy: ME }),
    );
    // The staff log says whose Meetup id that is.
    expect(w.audits()).toContainEqual({
      title: 'Check-in sign-in, leadership',
      description:
        `<@${DISCORD_USER.id}> signed in to check-in with Meetup member ${ME}. ` +
        'The two accounts are not linked.',
    });
    // A photo, a note and signing out work as well.
    expect((await phone.get(`${PAGE}/photo/${KAI}`)).status).toBe(200);
    const noted = await phone.post(`${PAGE}/note`, {
      _csrf: csrfOf(page),
      kind: 'pass-on',
      memberId: KAI,
    });
    expect(noted.status).toBe(303);
    expect(w.alert).toHaveBeenCalledTimes(1);
    const out = await phone.post('/host/logout', { _csrf: csrfOf(page) });
    expect(out.headers.location).toBe('/host/login');
    expect((await phone.get(PAGE)).status).toBe(302);
  });

  it('cannot mark themself, and can still finish', async () => {
    const w = await world();
    w.state.event = {
      ...w.state.event,
      going: [
        ...w.state.event.going.slice(0, 1),
        { meetupMemberId: ME, name: 'Sample Ann', people: 1 },
      ],
      hostIds: [COHOST_ID],
    };
    w.state.at = new Date(END.getTime() + HOUR);
    await signIn(w.phone, PAGE);
    const page = await w.phone.get(PAGE);
    expect(page.text.replace(/\s+/g, ' ')).toContain(
      'This is you. You cannot mark yourself',
    );
    for (const answer of ['here', 'matched', 'no-show', '']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await w.phone.post(`${PAGE}/mark`, {
        _csrf: csrfOf(page),
        memberId: ME,
        answer,
      });
      expect(res.status, answer).toBe(400);
    }
    expect(w.mark).not.toHaveBeenCalled();
  });

  it('gets nothing as a host of the event, only as leadership: not counted by opening it', async () => {
    const w = await world();
    // ME is one of the sample event's hosts, and on its list.
    expect(w.state.event.hostIds).toContain(ME);
    await signIn(w.phone);
    expect((await w.phone.get(PAGE)).status).toBe(200);
    expect(w.store.countHereOnOpening).not.toHaveBeenCalled();
    w.state.leaders.clear();
    expect((await w.phone.get(PAGE)).status).toBe(404);
  });

  it('opens nothing but check-in, and can sign in again from the sign-in page', async () => {
    const w = await world();
    await signIn(w.phone);
    for (const path of ['/host', '/host/calendar', '/host/wrapped']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await w.phone.get(path);
      expect(res.status, path).toBe(403);
      expect(res.text).toContain('This sign-in opens check-in only.');
      expect(res.text).not.toContain('some other page');
    }
    expect((await w.phone.get('/host/login')).status).toBe(200);
  });

  it('a pay page sees nobody signed in', async () => {
    let seen: unknown = 'not asked';
    const w = await world({
      publicPages: (router, tools) => {
        router.get('/pay/k3x9mm', (async (req, res) => {
          seen = await tools.session(req);
          res.send('pay');
        }) as RequestHandler);
      },
    });
    await signIn(w.phone);
    await w.phone.get('/host/pay/k3x9mm');
    expect(seen).toBeUndefined();
  });

  it('with an attendee session from a pay link: check-in asks them to sign in for it', async () => {
    const w = await world({ attendees: async () => true });
    const start = await w.phone.get(
      '/host/auth/meetup/start?next=%2Fhost%2Fpay%2Fk3x9mm',
    );
    const s = new URL(start.headers.location).searchParams.get('state');
    await w.phone.get(`/host/auth/meetup/complete?state=${s}&code=m`);
    expect((await w.phone.get('/host/calendar')).status).toBe(403);
    expect((await signIn(w.phone)).headers.location).toBe(
      `${FROM_NOTE}#p-${KAI}`,
    );
    expect((await w.phone.get(PAGE)).status).toBe(200);
  });
});

describe('who does not get in this way', () => {
  const refused = async (w: World) => {
    const res = await signIn(w.phone);
    expect(res.status).toBe(403);
    expect(w.phone.jar.has('host_sid')).toBe(false);
    return res.text;
  };

  it('someone without the badge, or not in our server: told to link, and logged', async () => {
    const w = await world();
    w.state.leaders.clear();
    expect(await refused(w)).toContain(
      'Your Meetup account is not linked to Discord yet.',
    );
    expect(w.audits().at(-1)?.description).toContain(
      '(not on the Leadership Team)',
    );
  });

  it.each([
    ['the Discord account', DISCORD_USER.id],
    ['the Meetup account', ME],
  ])('someone banned under %s, with the usual words', async (_which, id) => {
    const w = await world();
    const step = await meetupStep(w.phone);
    w.state.banned.add(id);
    const res = await discordStep(w.phone, step);
    expect(res.status).toBe(403);
    expect(res.text).toContain('The host dashboard is for members who have');
    expect(res.text).not.toMatch(/\bban|leadership/i);
    expect(w.phone.jar.has('host_sid')).toBe(false);
    expect(w.isLeadership).not.toHaveBeenCalled();
  });

  it('a Meetup account that is banned is never offered the step', async () => {
    const w = await world();
    w.state.banned.add(ME);
    expect((await meetupStep(w.phone)).text).not.toContain(STEP);
  });

  it('a Discord account on the blocklist', async () => {
    const w = await world();
    const [id] = GUEST_HOST_BLACKLIST;
    w.state.leaders.add(id);
    w.fetchIdentity.mockResolvedValue({ id, username: 'x' });
    expect(await refused(w)).toContain('The host dashboard is for members');
  });

  it('a Discord account linked to another Meetup account', async () => {
    const w = await world();
    w.state.links.set(DISCORD_USER.id, OTHER_MEETUP);
    await refused(w);
    expect(w.audits().at(-1)?.description).toContain(
      '(linked to another Meetup account)',
    );
  });

  it('anyone while Discord cannot say: try again, no session', async () => {
    const w = await world();
    w.state.discordDown = true;
    const res = await signIn(w.phone);
    expect(res.status).toBe(503);
    expect(w.phone.jar.has('host_sid')).toBe(false);
  });

  it('the step shows only for a check-in page, with check-in on, and where it is wired', async () => {
    const w = await world();
    expect((await meetupStep(w.phone, '/host/calendar')).text).not.toContain(
      STEP,
    );
    for (const flag of [false, new Error('down')]) {
      w.state.flag = flag;
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await meetupStep(w.phone);
      expect(res.status).toBe(403);
      expect(res.text).not.toContain(STEP);
    }
    const bare = await world({ isLeadership: undefined });
    expect((await meetupStep(bare.phone)).text).not.toContain(STEP);
  });

  it('a callback without the Meetup step, with another try’s, used twice, too late, or edited', async () => {
    const w = await world();
    const step = await meetupStep(w.phone);
    const kept = new Map(w.phone.jar);
    const tryWith = async (jar: Map<string, string>) => {
      w.phone.jar.clear();
      jar.forEach((v, k) => w.phone.jar.set(k, v));
      const res = await discordStep(w.phone, step);
      expect(res.status).toBe(400);
      expect(w.phone.jar.has('host_sid')).toBe(false);
    };
    const without = new Map(kept);
    without.delete('host_leader');
    await tryWith(without);
    const other = await world();
    await meetupStep(other.phone);
    await tryWith(
      new Map(kept).set(
        'host_leader',
        other.phone.jar.get('host_leader') ?? '',
      ),
    );
    const sealed = kept.get('host_leader') ?? '';
    await tryWith(new Map(kept).set('host_leader', `A${sealed.slice(1)}`));
    // No cookie of another kind opens as this one.
    await tryWith(
      new Map(kept).set('host_leader', kept.get('host_oauth_discord') ?? ''),
    );
    w.state.t += 11 * 60 * 1000;
    await tryWith(kept);
    expect(w.isLeadership).not.toHaveBeenCalled();
  });

  it('someone who cancels at Discord: the sign-in page, which still knows the way', async () => {
    const w = await world();
    const step = await meetupStep(w.phone);
    const res = await discordStep(w.phone, step, '&error=access_denied');
    expect(res.status).toBe(400);
    expect(res.text).toContain('Sign-in was cancelled.');
    expect(res.text).toContain(encodeURIComponent(FROM_NOTE));
  });
});

describe('a session already open', () => {
  const later = (w: World, ms = ROLE_RECHECK_MS) => {
    w.state.t += ms;
  };

  it('stays open while they are still leadership', async () => {
    const w = await world();
    await signIn(w.phone);
    later(w);
    expect((await w.phone.get(PAGE)).status).toBe(200);
  });

  it('the badge is asked on the next page, and ends the session at the re-check', async () => {
    const w = await world();
    await signIn(w.phone);
    w.state.leaders.clear();
    expect((await w.phone.get(PAGE)).status).toBe(404);
    later(w);
    expect((await w.phone.get(PAGE)).status).toBe(403);
    expect(w.phone.jar.has('host_sid')).toBe(false);
  });

  it.each([
    ['Discord', DISCORD_USER.id],
    ['Meetup', ME],
  ])('a ban on the %s account closes it within a minute', async (_w, id) => {
    const w = await world();
    await signIn(w.phone);
    w.state.banned.add(id);
    later(w, BAN_CHECK_MS);
    expect((await w.phone.get(PAGE)).status).toBe(403);
    expect((await w.phone.get(PAGE)).status).toBe(302);
  });

  it('is kept, and answered "try again", while Discord cannot say', async () => {
    const w = await world();
    await signIn(w.phone);
    later(w);
    w.state.discordDown = true;
    expect((await w.phone.get(PAGE)).status).toBe(503);
    w.state.discordDown = false;
    expect((await w.phone.get(PAGE)).status).toBe(200);
  });

  it('requests that arrive together share one re-check', async () => {
    const w = await world();
    await signIn(w.phone);
    later(w);
    w.isLeadership.mockClear();
    await Promise.all([
      w.phone.get('/host/calendar'),
      w.phone.get('/host/calendar'),
      w.phone.get('/host/calendar'),
    ]);
    expect(w.isLeadership.mock.calls.length).toBeLessThan(3);
  });

  it('once linked, they are a member with the badge like anyone linked', async () => {
    const w = await world();
    await signIn(w.phone);
    w.state.links.set(DISCORD_USER.id, ME);
    later(w);
    expect((await w.phone.get(PAGE)).status).toBe(200);
    expect((await w.phone.get('/host/wrapped')).text).toBe('some other page');
    expect((await w.phone.get('/host/calendar')).status).toBe(403);
  });

  it('with check-in turned off, nothing is open', async () => {
    const w = await world();
    await signIn(w.phone);
    w.state.flag = false;
    expect((await w.phone.get(PAGE)).status).toBe(403);
    // A phone keeps a mark that was answered 503.
    w.state.flag = new Error('down');
    expect((await w.phone.post(`${PAGE}/mark`, {})).status).toBe(403);
  });
});

describe('leadership who is linked', () => {
  it('needs no extra step, and lands at the same row', async () => {
    const w = await world();
    w.state.links.set(DISCORD_USER.id, ME);
    const done = await meetupStep(w.phone);
    expect(done.headers.location).toBe(`${FROM_NOTE}#p-${KAI}`);
    expect((await w.phone.get(PAGE)).status).toBe(200);
  });
});
