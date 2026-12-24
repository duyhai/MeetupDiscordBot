/**
 * The check-in routes behind the real host router: who gets in, what each
 * POST takes, and what is sent to leadership. Fakes only; invented people.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CheckinEvent } from '../../../src/lib/checkin/service.js';
import type {
  CheckinAnswer,
  CheckinMark,
  CheckinNoteKind,
  CheckinNoteRecord,
} from '../../../src/lib/checkin/types.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import type {
  HostResolution,
  StaffRole,
} from '../../../src/lib/hosts/eligibility.js';
import {
  CheckinRouteDeps,
  CheckinStore,
  registerCheckinRoutes,
} from '../../../src/web/host/checkinRoutes.js';
import { FixedWindowLimiter } from '../../../src/web/rateLimit.js';
import {
  COHOST_ID,
  DAY,
  END,
  EVENT_ID,
  HOST_ID,
  HOUR,
  PEOPLE,
  START,
  UNCHECKED,
  idOf,
  markOf,
  sampleEvent,
} from './checkinFakes.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

const PAGE = `/events/${EVENT_ID}/checkin`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const AFTER = new Date(END.getTime() + HOUR);
const squash = (text: string) => text.replace(/\s+/g, ' ');

const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: '6001',
  discordUserId: DISCORD_USER.id,
  staffRoles: [],
};
const hostAs = (
  meetupMemberId: string,
  staffRoles: StaffRole[] = [],
): HostResolution => ({
  kind: 'host',
  meetupMemberId,
  discordUserId: DISCORD_USER.id,
  tier: 'regular',
  hostedCount: 3,
  staffRoles,
});
const COHOST = hostAs(COHOST_ID);
const OTHER_HOST = hostAs('7001');
const LEADER = hostAs('8001', ['leadership']);

function fakeStore(seed: { marks?: CheckinMark[]; finished?: boolean } = {}) {
  const marks = new Map((seed.marks ?? []).map((m) => [m.memberId, m]));
  const checked = new Set([
    HOST_ID,
    COHOST_ID,
    ...PEOPLE.filter((p) => !UNCHECKED.includes(p)).map(idOf),
  ]);
  const notes: (CheckinNoteRecord & { sentBy: string })[] = [];
  let finished: { at: Date; by: string } | null = seed.finished
    ? { at: END, by: HOST_ID }
    : null;
  const store: CheckinStore = {
    photoChecked: vi.fn(
      async (ids: readonly string[]) =>
        new Set(ids.filter((id) => checked.has(id))),
    ),
    marksOf: vi.fn(async () => [...marks.values()]),
    stateOf: vi.fn(async () => ({
      eventId: EVENT_ID,
      finishedAt: finished?.at ?? null,
      finishedBy: finished?.by ?? null,
    })),
    mark: vi.fn(
      async (input: {
        eventId: string;
        memberId: string;
        answer: CheckinAnswer | null;
        markedBy: string;
        at?: Date;
      }) => {
        if (input.answer === null) {
          marks.delete(input.memberId);
          return null;
        }
        const mark: CheckinMark = {
          eventId: input.eventId,
          memberId: input.memberId,
          answer: input.answer,
          markedBy: input.markedBy,
          markedAt: input.at ?? START,
        };
        marks.set(input.memberId, mark);
        if (input.answer === 'matched') {
          checked.add(input.memberId);
        }
        return mark;
      },
    ),
    finish: vi.fn(async (_eventId: string, by: string, at?: Date) => {
      finished = finished ?? { at: at ?? END, by };
    }),
    claimNote: vi.fn(
      async (input: {
        eventId: string;
        kind: CheckinNoteKind;
        memberId: string | null;
        sentBy: string;
      }) => {
        if (
          input.memberId !== null &&
          notes.some(
            (n) => n.kind === input.kind && n.memberId === input.memberId,
          )
        ) {
          return 'already' as const;
        }
        if (input.kind === 'not-on-list-add') {
          // As the repository: up to three additions to the newest note.
          const last = notes.map((n) => n.kind).lastIndexOf('not-on-list');
          const added = notes
            .slice(last + 1)
            .filter((n) => n.kind === 'not-on-list-add').length;
          if (last === -1 || added >= 3) {
            return 'limit' as const;
          }
        } else if (
          input.memberId === null &&
          notes.filter((n) => n.kind === input.kind).length >= 5
        ) {
          return 'limit' as const;
        }
        notes.push({
          kind: input.kind,
          memberId: input.memberId,
          sentBy: input.sentBy,
        });
        return 'claimed' as const;
      },
    ),
    notesOf: vi.fn(async () =>
      notes.map(({ kind, memberId }) => ({ kind, memberId })),
    ),
  };
  return { store, marks, notes, isFinished: () => finished !== null };
}

type Who = HostResolution | 'attendee' | 'signed-out';

async function setup(
  options: {
    who?: Who;
    enabled?: boolean;
    event?: CheckinEvent | Error;
    seed?: Parameters<typeof fakeStore>[0];
    now?: Date;
    isLeadership?: boolean | Error;
    alert?: CheckinRouteDeps['alert'];
    viewLimiter?: FixedWindowLimiter;
    photoLimiter?: FixedWindowLimiter;
  } = {},
) {
  const who = options.who ?? HOST;
  const fake = fakeStore(options.seed);
  const enabled = vi.fn(async () => options.enabled ?? true);
  const alert = vi.fn(options.alert ?? (async () => true));
  const event = vi.fn(async () => {
    const value = options.event ?? sampleEvent();
    if (value instanceof Error) {
      throw value;
    }
    return value;
  });
  const facts = vi.fn(async (ids: readonly string[]) => {
    const known = new Map<string, { name: string | null; hasPhoto: boolean }>();
    PEOPLE.forEach((name) => {
      if (ids.includes(idOf(name))) {
        known.set(idOf(name), {
          name: `Sample ${name}`,
          hasPhoto: name !== 'Riya',
        });
      }
    });
    return known;
  });
  const thumb = vi.fn(async (id: string): Promise<Buffer | undefined> => {
    if (id === idOf('Riya')) {
      return undefined;
    }
    return PNG;
  });
  const isLeadership = vi.fn(async () => {
    if (options.isLeadership instanceof Error) {
      throw options.isLeadership;
    }
    return options.isLeadership ?? false;
  });
  const deps: CheckinRouteDeps = {
    features: { enabled },
    event,
    store: async () => fake.store,
    photos: async () => ({ facts, thumb }),
    isLeadership,
    alert,
    now: () => options.now ?? START,
    viewLimiter: options.viewLimiter,
    photoLimiter: options.photoLimiter,
  };
  const attendee = who === 'attendee';
  const { req, cache } = await makeHostApp({
    resolve: vi
      .fn()
      .mockResolvedValue(
        typeof who === 'string'
          ? { kind: 'refused', reason: 'not-linked' }
          : who,
      ),
    ...(attendee ? { attendees: async () => true } : {}),
    pages: (router) => registerCheckinRoutes(router, deps),
  });
  let sid = '';
  if (attendee) {
    // As someone going to an event signs in from a pay page.
    const start = await req.get(
      `/host/auth/meetup/start?next=${encodeURIComponent('/host/pay/k3x9mm')}`,
    );
    const state =
      new URL(start.headers.location).searchParams.get('state') ?? '';
    const cookies = ((start.headers['set-cookie'] ?? []) as unknown as string[])
      .map((c) => c.split(';')[0])
      .join('; ');
    const done = await req
      .get(`/host/auth/meetup/complete?state=${state}&code=m`)
      .set('Cookie', cookies);
    sid =
      ((done.headers['set-cookie'] ?? []) as unknown as string[])
        .find((c) => c.startsWith('host_sid='))
        ?.split(';')[0] ?? '';
  } else if (who !== 'signed-out') {
    sid = await signInWithDiscord(req);
  }
  const raw = [...cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const session = JSON.parse(raw ?? '{}') as {
    csrfToken?: string;
    role?: string;
  };
  const get = (path: string) => req.get(`/host${path}`).set('Cookie', sid);
  const post = (
    path: string,
    body: Record<string, string> = {},
    how: { csrf?: boolean; origin?: string; json?: boolean } = {},
  ) => {
    const sent = req
      .post(`/host${path}`)
      .set('Cookie', sid)
      .set('Origin', how.origin ?? ORIGIN)
      .type('form');
    if (how.json) {
      sent.set('Accept', 'application/json');
    }
    return sent.send(
      how.csrf === false
        ? body
        : { _csrf: session.csrfToken ?? 'none', ...body },
    );
  };
  return {
    ...fake,
    get,
    post,
    enabled,
    alert,
    event,
    facts,
    thumb,
    isLeadership,
    role: session.role,
  };
}

const ANA = idOf('Ana');
const BAO = idOf('Bao');
const GETS = [PAGE, `${PAGE}/photo/${ANA}`];
const POSTS: [string, Record<string, string>][] = [
  [`${PAGE}/mark`, { memberId: BAO, answer: 'here' }],
  [`${PAGE}/note`, { kind: 'not-on-list' }],
  [`${PAGE}/finish`, {}],
];
/** What may differ between two answers that are the same answer. */
const stable = (text: string) =>
  text
    .replace(/nonce="[^"]*"/g, 'nonce')
    .replace(/name="_csrf" value="[^"]*"/g, 'csrf')
    // Signed out: the sign-in page is told where to come back to.
    .replace(/next=[^"\s]*/g, 'next')
    .replace(/no-such-page/g, 'path')
    .replace(/events\/900\/checkin[a-z0-9/]*/g, 'path');

describe('who reaches check-in', () => {
  const ALL_MARKED = PEOPLE.map((name) => markOf(name, 'here'));

  /** Every route's status, with everyone marked and the event over. */
  async function statuses(who: Who, extra: Parameters<typeof setup>[0] = {}) {
    const app = await setup({
      who,
      seed: { marks: ALL_MARKED },
      now: AFTER,
      ...extra,
    });
    const out: number[] = [];
    for (const path of GETS) {
      // eslint-disable-next-line no-await-in-loop
      out.push((await app.get(path)).status);
    }
    for (const [path, body] of POSTS) {
      // eslint-disable-next-line no-await-in-loop
      out.push((await app.post(path, body)).status);
    }
    return { out, app };
  }

  it('signed out: sent to sign in, and nothing is read', async () => {
    const app = await setup({ who: 'signed-out' });
    for (const path of GETS) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.get(path);
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/host/login');
    }
    for (const [path, body] of POSTS) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(path, body);
      // eslint-disable-next-line no-await-in-loop
      const unknown = await app.post('/no-such-page', body);
      expect(res.status).toBe(unknown.status);
      expect([302, 401, 403]).toContain(res.status);
    }
    expect(app.enabled).not.toHaveBeenCalled();
    expect(app.event).not.toHaveBeenCalled();
    expect(app.store.mark).not.toHaveBeenCalled();
  });

  it('someone going to the event (attendee): 403 everywhere, nothing read', async () => {
    const { out, app } = await statuses('attendee');
    expect(app.role).toBe('attendee');
    expect(out).toEqual([403, 403, 403, 403, 403]);
    expect(app.enabled).not.toHaveBeenCalled();
    expect(app.event).not.toHaveBeenCalled();
    expect(app.thumb).not.toHaveBeenCalled();
  });

  it('a member who is not a host: 403 everywhere, nothing read', async () => {
    const { out, app } = await statuses(MEMBER);
    expect(app.role).toBe('member');
    expect(out).toEqual([403, 403, 403, 403, 403]);
    expect(app.enabled).not.toHaveBeenCalled();
    expect(app.event).not.toHaveBeenCalled();
  });

  it('a host of another event: 404 everywhere, the same as an event that does not exist', async () => {
    const { out, app } = await statuses(OTHER_HOST);
    expect(out).toEqual([404, 404, 404, 404, 404]);
    expect(app.store.marksOf).not.toHaveBeenCalled();
    expect(app.store.mark).not.toHaveBeenCalled();
    expect(app.store.finish).not.toHaveBeenCalled();
    expect(app.thumb).not.toHaveBeenCalled();
    expect(app.alert).not.toHaveBeenCalled();
    // No leadership badge: Discord is not even asked.
    expect(app.isLeadership).not.toHaveBeenCalled();
    const missing = await setup({
      who: OTHER_HOST,
      event: new EventNotFoundError(),
    });
    const theirs = await app.get(PAGE);
    const none = await missing.get(PAGE);
    expect(stable(theirs.text)).toBe(stable(none.text));
  });

  it("the event's host: every route", async () => {
    const { out, app } = await statuses(HOST);
    expect(out).toEqual([200, 200, 303, 303, 303]);
    expect(app.isFinished()).toBe(true);
  });

  it('a co-host may do everything the host may', async () => {
    const { out, app } = await statuses(COHOST);
    expect(out).toEqual([200, 200, 303, 303, 303]);
    expect(app.store.mark).toHaveBeenCalledWith(
      expect.objectContaining({ markedBy: COHOST_ID, memberId: BAO }),
    );
    expect(app.store.finish).toHaveBeenCalledWith(EVENT_ID, COHOST_ID, AFTER);
  });

  it('leadership may open any event, checked live', async () => {
    const { out, app } = await statuses(LEADER, { isLeadership: true });
    expect(out).toEqual([200, 200, 303, 303, 303]);
    expect(app.isLeadership).toHaveBeenCalledWith(DISCORD_USER.id);
    const page = await app.get(PAGE);
    expect(squash(page.text)).toContain(
      'You are not a host of this event. You can see and change its check-in as leadership.',
    );
  });

  it('a leadership badge that Discord no longer backs, or cannot confirm, opens nothing', async () => {
    for (const isLeadership of [false, new Error('Discord down')]) {
      // eslint-disable-next-line no-await-in-loop
      const { out, app } = await statuses(LEADER, { isLeadership });
      expect(out).toEqual([404, 404, 404, 404, 404]);
      expect(app.store.mark).not.toHaveBeenCalled();
      expect(app.thumb).not.toHaveBeenCalled();
    }
  });

  it('with the flag Off every route answers exactly as an unknown path does, for everyone, and reads nothing', async () => {
    for (const who of [
      'signed-out',
      'attendee',
      MEMBER,
      OTHER_HOST,
      HOST,
      COHOST,
      LEADER,
    ] as Who[]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ who, enabled: false, isLeadership: true });
      // eslint-disable-next-line no-await-in-loop
      const unknownGet = await app.get('/no-such-page');
      // eslint-disable-next-line no-await-in-loop
      const unknownPost = await app.post('/no-such-page', {});
      for (const path of GETS) {
        // eslint-disable-next-line no-await-in-loop
        const res = await app.get(path);
        expect(res.status).toBe(unknownGet.status);
        expect(stable(res.text)).toBe(stable(unknownGet.text));
        expect(res.headers['content-type']).toBe(
          unknownGet.headers['content-type'],
        );
      }
      for (const [path, body] of POSTS) {
        // eslint-disable-next-line no-await-in-loop
        const res = await app.post(path, body);
        expect(res.status).toBe(unknownPost.status);
        expect(stable(res.text)).toBe(stable(unknownPost.text));
      }
      expect(app.event).not.toHaveBeenCalled();
      expect(app.store.marksOf).not.toHaveBeenCalled();
      expect(app.store.mark).not.toHaveBeenCalled();
      expect(app.thumb).not.toHaveBeenCalled();
      expect(app.isLeadership).not.toHaveBeenCalled();
      expect(app.alert).not.toHaveBeenCalled();
    }
    // A host is the one case where the flag itself decides: 404.
    const host = await setup({ enabled: false });
    expect((await host.get(PAGE)).status).toBe(404);
    expect(host.enabled).toHaveBeenCalledWith('check-in', {
      meetupMemberId: HOST_ID,
      leadership: false,
    });
  });

  it('every POST needs the CSRF token and our own Origin', async () => {
    const app = await setup({
      seed: { marks: PEOPLE.map((name) => markOf(name, 'here')) },
      now: AFTER,
    });
    for (const [path, body] of POSTS) {
      // eslint-disable-next-line no-await-in-loop
      expect((await app.post(path, body, { csrf: false })).status).toBe(403);
      expect(
        // eslint-disable-next-line no-await-in-loop
        (await app.post(path, { ...body, _csrf: 'wrong' }, { csrf: false }))
          .status,
      ).toBe(403);
      expect(
        // eslint-disable-next-line no-await-in-loop
        (await app.post(path, body, { origin: 'https://evil.example' })).status,
      ).toBe(403);
    }
    expect(app.store.mark).not.toHaveBeenCalled();
    expect(app.store.finish).not.toHaveBeenCalled();
    expect(app.store.claimNote).not.toHaveBeenCalled();
    expect(app.alert).not.toHaveBeenCalled();
  });

  it('an event id that is not one, a missing event and a Meetup outage', async () => {
    const app = await setup();
    expect((await app.get('/events/abc/checkin')).status).toBe(404);
    expect(app.event).not.toHaveBeenCalled();
    const missing = await setup({ event: new EventNotFoundError() });
    expect((await missing.get(PAGE)).status).toBe(404);
    const down = await setup({ event: new Error('Meetup down') });
    expect((await down.get(PAGE)).status).toBe(503);
    const res = await down.post(`${PAGE}/mark`, {
      memberId: BAO,
      answer: 'here',
    });
    expect(res.status).toBe(503);
    expect(down.store.mark).not.toHaveBeenCalled();
  });

  it('page views are limited per person', async () => {
    const app = await setup({
      viewLimiter: new FixedWindowLimiter(2, 60_000),
    });
    expect((await app.get(PAGE)).status).toBe(200);
    expect((await app.get(PAGE)).status).toBe(200);
    expect((await app.get(PAGE)).status).toBe(429);
    expect(app.event).toHaveBeenCalledTimes(2);
  });
});

describe('the check-in page, served', () => {
  it('is the C2 page with the page script under a nonce, and the CSP is the host one', async () => {
    const app = await setup();
    const res = await app.get(PAGE);
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain('Photo check (3)');
    expect(text).toContain('Everyone else (9)');
    expect(text).toContain('window.__hostCheckin');
    const csp = res.headers['content-security-policy'];
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).not.toContain('unsafe-inline');
    expect(res.text).not.toMatch(/\sstyle="/);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.text).not.toMatch(/\bban/i);
    // The facts are asked for the going list only.
    expect(app.facts).toHaveBeenCalledWith(PEOPLE.map(idOf));
  });

  it('query parameters are taken only in their shape', async () => {
    const app = await setup({ seed: { marks: [markOf('Bao', 'here')] } });
    const said = await app.get(`${PAGE}?marked=${BAO}`);
    expect(squash(said.text)).toContain('Sample Bao is marked here.');
    const ok = await app.get(`${PAGE}?change=${BAO}&marked=${BAO}`);
    expect(ok.text).toContain('aria-pressed="true"');
    const odd = await app.get(
      `${PAGE}?change=%3Cscript%3E&marked=abc&noted=zzz&edit=yes`,
    );
    expect(odd.status).toBe(200);
    expect(odd.text).not.toContain('data-ci-confirm');
    expect(odd.text).not.toContain('aria-pressed="true"');
  });

  it('still works when the photo store is down: nobody has a photo to compare', async () => {
    const app = await setup();
    app.facts.mockRejectedValue(new Error('down'));
    const res = await app.get(PAGE);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<img');
    expect(squash(res.text)).toContain('No photo on Meetup');
  });

  it('503, never a partial page, when the check-in store is down', async () => {
    const app = await setup();
    vi.mocked(app.store.marksOf).mockRejectedValue(new Error('down'));
    const res = await app.get(PAGE);
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('Sample Bao');
  });
});

describe('POST mark', () => {
  it('records the answer and comes back to that person', async () => {
    const app = await setup();
    const res = await app.post(`${PAGE}/mark`, {
      memberId: BAO,
      answer: 'here',
    });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      `/host/events/900/checkin?marked=${BAO}#p-${BAO}`,
    );
    expect(app.store.mark).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      memberId: BAO,
      answer: 'here',
      markedBy: HOST_ID,
      at: START,
    });
    expect(app.alert).not.toHaveBeenCalled();
  });

  it('answers 204 to the page script', async () => {
    const app = await setup();
    const res = await app.post(
      `${PAGE}/mark`,
      { memberId: BAO, answer: 'no-show' },
      { json: true },
    );
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(app.marks.get(BAO)?.answer).toBe('no-show');
  });

  it('"Here, matches" is taken only for someone in the photo check with a photo', async () => {
    const app = await setup();
    expect(
      (await app.post(`${PAGE}/mark`, { memberId: ANA, answer: 'matched' }))
        .status,
    ).toBe(303);
    for (const [memberId, answer] of [
      [BAO, 'matched'], // already checked
      [BAO, 'not-sure'],
      [idOf('Riya'), 'matched'], // no photo to compare
      [ANA, 'here'], // has a photo: the photo question is the answer
      [BAO, 'forgiven'], // not the page's to set
      [BAO, 'came-anyway'],
      [BAO, 'banana'],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/mark`, { memberId, answer });
      expect(res.status).toBe(400);
    }
    expect(app.store.mark).toHaveBeenCalledTimes(1);
  });

  it('refuses someone who is not on the going list, and a member id that is not one', async () => {
    const app = await setup();
    for (const memberId of ['7777', '', 'abc', '1001; DROP', HOST_ID]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/mark`, { memberId, answer: 'here' });
      expect(res.status).toBe(400);
    }
    expect(app.store.mark).not.toHaveBeenCalled();
  });

  it('nobody can mark themselves a no-show', async () => {
    const app = await setup({ event: sampleEvent({ hostsGoing: true }) });
    expect(
      (await app.post(`${PAGE}/mark`, { memberId: HOST_ID, answer: 'no-show' }))
        .status,
    ).toBe(400);
    expect(
      (await app.post(`${PAGE}/mark`, { memberId: HOST_ID, answer: 'here' }))
        .status,
    ).toBe(303);
    expect(
      (
        await app.post(`${PAGE}/mark`, {
          memberId: COHOST_ID,
          answer: 'no-show',
        })
      ).status,
    ).toBe(303);
  });

  it('an empty answer is Undo, until check-in is finished', async () => {
    const app = await setup({ seed: { marks: [markOf('Bao', 'here')] } });
    const res = await app.post(`${PAGE}/mark`, { memberId: BAO, answer: '' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/host/events/900/checkin#p-${BAO}`);
    expect(app.marks.has(BAO)).toBe(false);

    const done = await setup({
      seed: { marks: PEOPLE.map((n) => markOf(n, 'here')), finished: true },
      now: AFTER,
    });
    expect(
      (await done.post(`${PAGE}/mark`, { memberId: BAO, answer: '' })).status,
    ).toBe(400);
    // A mark can still be changed to another answer.
    expect(
      (await done.post(`${PAGE}/mark`, { memberId: BAO, answer: 'no-show' }))
        .status,
    ).toBe(303);
    expect(done.marks.get(BAO)?.answer).toBe('no-show');
  });

  it('takes nothing before check-in opens or after it closes', async () => {
    for (const now of [
      new Date(START.getTime() - 2 * HOUR),
      new Date(END.getTime() + 7 * DAY + 1),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ now });
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/mark`, {
        memberId: BAO,
        answer: 'here',
      });
      expect(res.status).toBe(400);
      expect(app.store.mark).not.toHaveBeenCalled();
      // eslint-disable-next-line no-await-in-loop
      const note = await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
      expect(note.status).toBe(400);
      // eslint-disable-next-line no-await-in-loop
      expect((await app.post(`${PAGE}/finish`)).status).toBe(400);
      expect(app.alert).not.toHaveBeenCalled();
    }
  });

  it('503 and nothing claimed when the store cannot save', async () => {
    const app = await setup();
    vi.mocked(app.store.mark).mockRejectedValue(new Error('down'));
    const res = await app.post(`${PAGE}/mark`, {
      memberId: ANA,
      answer: 'not-sure',
    });
    expect(res.status).toBe(503);
    expect(app.alert).not.toHaveBeenCalled();
  });
});

describe('quiet notes to leadership', () => {
  const entryOf = (app: { alert: { mock: { calls: unknown[][] } } }, n = 0) =>
    app.alert.mock.calls[n][0] as LogEntry;

  it('"not sure" records the mark and tells leadership once, with ids and no names', async () => {
    const app = await setup();
    const first = await app.post(`${PAGE}/mark`, {
      memberId: ANA,
      answer: 'not-sure',
    });
    expect(first.status).toBe(303);
    expect(app.marks.get(ANA)?.answer).toBe('not-sure');
    expect(app.alert).toHaveBeenCalledTimes(1);
    const entry = entryOf(app);
    expect(entry.title).toBe('Check-in: host was not sure about a photo');
    expect(entry.description).toBe(
      'The host has been told not to confront anyone.',
    );
    expect(entry.fields).toEqual([
      {
        name: 'Event',
        value:
          '[Sample Dumpling Night](https://www.meetup.com/sample-group/events/900/)',
      },
      { name: 'Host', value: `Meetup member ${HOST_ID}`, inline: true },
      { name: 'Attendee', value: `Meetup member ${ANA}`, inline: true },
    ]);
    const text = JSON.stringify(entry);
    expect(text).not.toContain('Sample Ana');
    expect(text).not.toMatch(/<@|@everyone|@here|\bban/i);

    // Changing away and back does not tell them again.
    await app.post(`${PAGE}/mark`, { memberId: ANA, answer: 'matched' });
    await app.post(`${PAGE}/mark`, { memberId: ANA, answer: 'not-sure' });
    expect(app.alert).toHaveBeenCalledTimes(1);
    // The page tells the host there is nothing else to do.
    expect(squash((await app.get(PAGE)).text)).toContain(
      'Checked in. Leadership knows you were not sure. Nothing else for you to do.',
    );
  });

  it('the mark stands and the host sees no error when the alert cannot be posted', async () => {
    for (const alert of [
      async () => false,
      async () => {
        throw new Error('Discord down');
      },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ alert });
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/mark`, {
        memberId: ANA,
        answer: 'not-sure',
      });
      expect(res.status).toBe(303);
      expect(app.marks.get(ANA)?.answer).toBe('not-sure');
    }
  });

  it('"someone is not on the list" sends a note with no attendee, then thanks the host', async () => {
    const app = await setup();
    const res = await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      '/host/events/900/checkin?noted=1#ci-note',
    );
    const entry = entryOf(app);
    expect(entry.title).toBe('Check-in: someone not on the list');
    expect(entry.fields?.map((f) => f.name)).toEqual(['Event', 'Host']);
    const page = squash((await app.get(`${PAGE}?noted=1`)).text);
    expect(page).toContain('Thanks. Leadership has been told.');
    expect(page).toContain('You do not need to say anything to the person.');
  });

  it("the host's added words are cut to 200 characters and cannot ping anyone", async () => {
    const app = await setup();
    await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    const res = await app.post(`${PAGE}/note`, {
      kind: 'not-on-list',
      add: '1',
      text: `@everyone <@123456789012345678> ${'x'.repeat(300)}`,
    });
    expect(res.headers.location).toBe(
      '/host/events/900/checkin?noted=1#ci-note',
    );
    const entry = entryOf(app, 1);
    expect(entry.title).toBe('Check-in: more about someone not on the list');
    const saw = entry.fields?.find(
      (f) => f.name === 'What the host saw',
    )?.value;
    expect(saw).toBeDefined();
    expect(saw).not.toMatch(/@everyone|<@\d/);
    expect(saw?.replace(/[\u200b\\]/g, '').length).toBe(200);
    // "Add to the note" with nothing typed sends nothing.
    const empty = await app.post(`${PAGE}/note`, {
      kind: 'not-on-list',
      add: '1',
      text: '   ',
    });
    expect(empty.status).toBe(303);
    expect(app.alert).toHaveBeenCalledTimes(2);
  });

  it('added words never use up the five notes, and stop at three per note', async () => {
    const app = await setup();
    const add = (text: string) =>
      app.post(`${PAGE}/note`, { kind: 'not-on-list', add: '1', text });
    // Nothing to add to yet: nothing is sent.
    await add('too early');
    expect(app.alert).not.toHaveBeenCalled();
    for (let person = 1; person <= 5; person += 1) {
      // eslint-disable-next-line no-await-in-loop
      const note = await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
      expect(note.headers.location).toBe(
        '/host/events/900/checkin?noted=1#ci-note',
      );
      for (let n = 1; n <= 4; n += 1) {
        // eslint-disable-next-line no-await-in-loop
        const res = await add(`person ${person}, words ${n}`);
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe(
          '/host/events/900/checkin?noted=1#ci-note',
        );
      }
    }
    // Five notes, each with three additions; every fourth was dropped.
    expect(app.alert).toHaveBeenCalledTimes(5 + 15);
    const said = app.alert.mock.calls.map((call) => JSON.stringify(call[0]));
    expect(said.filter((text) => text.includes('words 4'))).toEqual([]);
    expect(
      said.filter((text) => text.includes('person 5, words 3')),
    ).toHaveLength(1);
    // The sixth person is where it stops.
    const sixth = await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    expect(sixth.headers.location).toBe(
      '/host/events/900/checkin?noted=limit#ci-note',
    );
    expect(app.alert).toHaveBeenCalledTimes(20);
  });

  it('the page stops offering the field after three additions', async () => {
    const app = await setup();
    await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    const shown = async () =>
      (await app.get(`${PAGE}?noted=1`)).text.includes('name="text"');
    expect(await shown()).toBe(true);
    for (const text of ['one', 'two', 'three']) {
      // eslint-disable-next-line no-await-in-loop
      await app.post(`${PAGE}/note`, { kind: 'not-on-list', add: '1', text });
    }
    expect(await shown()).toBe(false);
  });

  it('stops at five not-on-the-list notes for an event', async () => {
    const app = await setup();
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    }
    const sixth = await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    expect(sixth.headers.location).toBe(
      '/host/events/900/checkin?noted=limit#ci-note',
    );
    expect(app.alert).toHaveBeenCalledTimes(5);
    expect(squash((await app.get(PAGE)).text)).toContain(
      'Leadership already has your notes.',
    );
  });

  it('"something to pass on" names the member by id, once, and only someone on the list', async () => {
    const app = await setup();
    const riya = idOf('Riya');
    const res = await app.post(`${PAGE}/note`, {
      kind: 'pass-on',
      memberId: riya,
    });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/host/events/900/checkin#p-${riya}`);
    expect(entryOf(app).title).toBe('Check-in: host has something to pass on');
    expect(JSON.stringify(entryOf(app))).not.toContain('Sample Riya');
    await app.post(`${PAGE}/note`, { kind: 'pass-on', memberId: riya });
    expect(app.alert).toHaveBeenCalledTimes(1);
    for (const body of [
      { kind: 'pass-on', memberId: '7777' },
      { kind: 'pass-on' },
      { kind: 'not-sure', memberId: riya },
      { kind: 'other' },
      {},
    ] as Record<string, string>[]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await app.post(`${PAGE}/note`, body)).status).toBe(400);
    }
    expect(app.alert).toHaveBeenCalledTimes(1);
  });
});

describe('POST finish', () => {
  it('is refused until the event has ended and everyone is marked', async () => {
    const early = await setup({
      seed: { marks: PEOPLE.map((n) => markOf(n, 'here')) },
    });
    expect((await early.post(`${PAGE}/finish`)).status).toBe(400);
    const some = await setup({
      seed: { marks: [markOf('Bao', 'here')] },
      now: AFTER,
    });
    const res = await some.post(`${PAGE}/finish`);
    expect(res.status).toBe(400);
    expect(squash(res.text)).toContain(
      'Check-in can be finished once everyone is marked.',
    );
    expect(early.store.finish).not.toHaveBeenCalled();
    expect(some.store.finish).not.toHaveBeenCalled();
  });

  it('records it on our side and says only what is true', async () => {
    const app = await setup({
      seed: {
        marks: PEOPLE.map((n) => markOf(n, n === 'Linh' ? 'no-show' : 'here')),
      },
      now: AFTER,
    });
    const res = await app.post(`${PAGE}/finish`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/host/events/900/checkin');
    expect(app.store.finish).toHaveBeenCalledWith(EVENT_ID, HOST_ID, AFTER);
    const page = squash((await app.get(PAGE)).text);
    expect(page).toContain('Check-in finished. Thank you.');
    expect(page).toContain('11 here');
    expect(page).toContain('1 no-show');
    expect(page).not.toMatch(/marked on Meetup|Copy these/);
    expect(app.alert).not.toHaveBeenCalled();
  });
});

describe('GET photo', () => {
  it("serves a going member's stored photo, as an image and nothing else", async () => {
    const app = await setup();
    const res = await app.get(`${PAGE}/photo/${ANA}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(res.headers['content-length']).toBe(String(PNG.length));
    expect(app.thumb).toHaveBeenCalledWith(ANA);
  });

  it('404 for anyone who is not on this event’s going list, without reading a photo', async () => {
    const app = await setup({
      event: sampleEvent({ going: PEOPLE.filter((n) => n !== 'Bao') }),
    });
    for (const id of [BAO, '7777', HOST_ID, 'abc', '0']) {
      // eslint-disable-next-line no-await-in-loop
      expect((await app.get(`${PAGE}/photo/${id}`)).status).toBe(404);
    }
    expect(app.thumb).not.toHaveBeenCalled();
  });

  it('404 when there is no photo, the bytes are not an image, or the store is down', async () => {
    const app = await setup();
    expect((await app.get(`${PAGE}/photo/${idOf('Riya')}`)).status).toBe(404);
    app.thumb.mockResolvedValueOnce(Buffer.from('<svg onload=alert(1)>'));
    expect((await app.get(`${PAGE}/photo/${ANA}`)).status).toBe(404);
    app.thumb.mockRejectedValueOnce(new Error('down'));
    expect((await app.get(`${PAGE}/photo/${ANA}`)).status).toBe(404);
  });

  it('is limited per person', async () => {
    const app = await setup({
      photoLimiter: new FixedWindowLimiter(1, 60_000),
    });
    expect((await app.get(`${PAGE}/photo/${ANA}`)).status).toBe(200);
    expect((await app.get(`${PAGE}/photo/${ANA}`)).status).toBe(429);
  });
});
