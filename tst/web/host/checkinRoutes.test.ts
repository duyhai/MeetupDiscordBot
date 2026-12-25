/**
 * The check-in routes behind the real host router: who gets in, what each
 * POST takes, and what is sent to leadership. Fakes only; invented people.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkinNoteLinks } from '../../../src/lib/checkin/noteLinks.js';
import type { CheckinEvent } from '../../../src/lib/checkin/service.js';
import type {
  CheckinAnswer,
  CheckinMark,
  CheckinNoteClaim,
  CheckinNoteKind,
  CheckinNoteRecord,
} from '../../../src/lib/checkin/types.js';
import { featureService } from '../../../src/lib/features/service.js';
import { EventNotFoundError } from '../../../src/lib/fees/rsvpRead.js';
import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import type {
  HostResolution,
  StaffRole,
} from '../../../src/lib/hosts/eligibility.js';
import {
  CheckinFinishedError,
  CheckinStaleError,
  CheckinUnseenError,
} from '../../../src/lib/repositories/postgresCheckinRepository.js';
import {
  CheckinRouteDeps,
  CheckinStore,
  queueMarker,
  registerCheckinRoutes,
} from '../../../src/web/host/checkinRoutes.js';
import { CHECKIN_SCRIPT } from '../../../src/web/host/hostScripts.js';
import { FixedWindowLimiter } from '../../../src/web/rateLimit.js';
import { windowOf } from './checkinDom.js';
import {
  COHOST_ID,
  DAY,
  END,
  EVENT_ID,
  HOST_ID,
  HOUR,
  PEOPLE,
  ALL_MARKS,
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
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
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
const LEADER_HOST = hostAs(HOST_ID, ['leadership']);

function fakeStore(seed: { marks?: CheckinMark[]; finished?: boolean } = {}) {
  const marks = new Map((seed.marks ?? []).map((m) => [m.memberId, m]));
  const checked = new Set([
    HOST_ID,
    COHOST_ID,
    ...PEOPLE.filter((p) => !UNCHECKED.includes(p)).map(idOf),
  ]);
  const notes: (CheckinNoteRecord & { sentBy: string; once?: string })[] = [];
  /** Notes that did not go, and the number their person keeps. */
  const failedNotes = new Map<string, CheckinNoteRecord>();
  let people = 0;
  /** Whose "not sure" counts, and not withdrawn: `<member>:<host>`. */
  const doubts = new Set<string>();
  let noteIds = 0;
  /** When each person's row last changed, as the log would say. */
  const changedAt = new Map(
    (seed.marks ?? []).map((m) => [m.memberId, m.markedAt.getTime()]),
  );
  /** The newest `seq` each sign-in has sent for each person. */
  const sentBy = new Map<string, number>();
  const changedBy = new Map<string, string | undefined>();
  /** The newest `seq` with which each sign-in took a "not sure" back. */
  const tookBack = new Map<string, number>();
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
        queued?: boolean;
        sent?: { client: string; seq: number };
        seen?: CheckinAnswer | null;
        late?: true;
      }) => {
        // As the repository decides, inside its transaction.
        const line = `${input.sent?.client}:${input.memberId}`;
        const whose = `${input.memberId}:${input.markedBy}`;
        if (input.answer === 'not-sure') {
          // Kept however the mark fares, unless this sign-in took it back.
          if (!(input.sent && (tookBack.get(line) ?? -1) > input.sent.seq)) {
            doubts.add(whose);
          }
        }
        if (input.sent && (sentBy.get(line) ?? -1) >= input.sent.seq) {
          return marks.get(input.memberId) ?? null;
        }
        if (input.answer === null && finished && !input.late) {
          throw new CheckinFinishedError();
        }
        const stands = marks.get(input.memberId) ?? null;
        const old = stands?.answer ?? null;
        if (old !== null && old === input.answer && !stands?.automatic) {
          return stands;
        }
        const changed = changedAt.get(input.memberId);
        if (
          input.queued &&
          changed !== undefined &&
          (input.sent === undefined ||
            changedBy.get(input.memberId) !== input.sent.client) &&
          input.at !== undefined &&
          changed > input.at.getTime()
        ) {
          throw new CheckinStaleError();
        }
        if (
          input.seen !== undefined &&
          old !== input.seen &&
          old !== input.answer &&
          !stands?.automatic &&
          (input.sent === undefined ||
            changedBy.get(input.memberId) !== input.sent.client)
        ) {
          throw new CheckinUnseenError(stands);
        }
        changedAt.set(input.memberId, (input.at ?? START).getTime());
        changedBy.set(input.memberId, input.sent?.client);
        if (input.sent) {
          sentBy.set(line, input.sent.seq);
        }
        if (input.answer === null || input.answer === 'matched') {
          doubts.delete(whose);
          if (input.sent) {
            tookBack.set(line, input.sent.seq);
          }
        }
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
    doubt: vi.fn(async (input: { memberId: string; host: string }) => {
      doubts.add(`${input.memberId}:${input.host}`);
    }),
    doubtStands: vi.fn(async (input: { memberId: string; host: string }) =>
      doubts.has(`${input.memberId}:${input.host}`),
    ),
    countHereOnOpening: vi.fn(
      async (input: { eventId: string; memberId: string; at: Date }) => {
        const current = marks.get(input.memberId);
        // As the repository: only with no mark, no earlier change and no Finish.
        if (current || changedAt.has(input.memberId) || finished) {
          return current ?? null;
        }
        const mark: CheckinMark = {
          eventId: input.eventId,
          memberId: input.memberId,
          answer: 'here',
          markedBy: input.memberId,
          markedAt: input.at,
          automatic: true,
        };
        marks.set(input.memberId, mark);
        return mark;
      },
    ),
    finish: vi.fn(
      async (
        _eventId: string,
        by: string,
        at: Date,
        expected: readonly string[],
      ) => {
        if (!expected.every((memberId) => marks.has(memberId))) {
          return false;
        }
        finished = finished ?? { at, by };
        return true;
      },
    ),
    noteSent: vi.fn(async (noteId: string) => {
      const note = notes.find((n) => n.id === noteId);
      delete note?.sending;
    }),
    releaseNote: vi.fn(async (noteId: string) => {
      const at = notes.findIndex((n) => n.id === noteId);
      if (at !== -1) {
        const { kind, memberId, person, sentBy: by } = notes[at];
        failedNotes.set(noteId, {
          id: noteId,
          kind,
          memberId,
          person,
          by,
          failed: true,
        });
        notes.splice(at, 1);
      }
    }),
    noteState: vi.fn(async (noteId: string) => {
      const note = notes.find((n) => n.id === noteId);
      if (!note) {
        return failedNotes.has(noteId) ? ('failed' as const) : null;
      }
      return note.sending ? ('sending' as const) : ('sent' as const);
    }),
    claimNote: vi.fn(
      async (input: {
        eventId: string;
        kind: CheckinNoteKind;
        memberId: string | null;
        sentBy: string;
        noteId?: string;
        again?: string;
        once?: string;
      }): Promise<CheckinNoteClaim> => {
        const same = notes.find(
          (n) =>
            n.kind === input.kind &&
            (input.memberId !== null
              ? n.memberId === input.memberId
              : input.once !== undefined &&
                n.once === input.once &&
                n.sentBy === input.sentBy),
        );
        if (same) {
          return {
            state: same.sending ? 'sending' : 'already',
            id: same.id,
            person: same.person,
          };
        }
        let person: number | undefined;
        if (input.kind === 'not-on-list-add') {
          // As the repository: up to three additions to the newest note,
          // and only when the words were written for that one.
          const last = notes.map((n) => n.kind).lastIndexOf('not-on-list');
          const added = notes
            .slice(last + 1)
            .filter((n) => n.kind === 'not-on-list-add').length;
          if (last === -1 || notes[last].id !== input.noteId) {
            return { state: 'moved' };
          }
          if (added >= 3) {
            return { state: 'limit' };
          }
          person = notes[last].person;
        } else if (input.memberId === null) {
          if (notes.filter((n) => n.kind === input.kind).length >= 5) {
            return { state: 'limit' };
          }
          person = failedNotes.get(input.again ?? '')?.person;
          failedNotes.delete(input.again ?? '');
          if (person === undefined) {
            people += 1;
            person = people;
          }
        }
        noteIds += 1;
        const id = String(noteIds);
        notes.push({
          id,
          kind: input.kind,
          memberId: input.memberId,
          sentBy: input.sentBy,
          sending: true,
          ...(person === undefined ? {} : { person }),
          ...(input.once === undefined ? {} : { once: input.once }),
        });
        return { state: 'claimed', id, person };
      },
    ),
    notesOf: vi.fn(async () =>
      // As the repository: about somebody not on the list, also what did not go.
      [
        ...notes.map(({ id, kind, memberId, person, sending, sentBy: by }) => ({
          id,
          kind,
          memberId,
          person,
          sending,
          by,
        })),
        ...[...failedNotes.values()].filter((n) => n.memberId === null),
      ].sort((a, b) => Number(a.id) - Number(b.id)),
    ),
  };
  return {
    store,
    marks,
    notes,
    doubts,
    isFinished: () => finished !== null,
  };
}

type Who = HostResolution | 'attendee' | 'signed-out';

async function setup(
  options: {
    who?: Who;
    enabled?: boolean;
    /** The flag's own answer, in place of `enabled`. */
    decide?: CheckinRouteDeps['features']['decide'];
    /** The flag cannot be read. */
    flagDown?: boolean;
    event?: CheckinEvent | Error;
    seed?: Parameters<typeof fakeStore>[0];
    now?: Date;
    /** Time goes on from `now` while a request is handled. */
    ticking?: boolean;
    isLeadership?: boolean | Error;
    alert?: CheckinRouteDeps['alert'];
    viewLimiter?: FixedWindowLimiter;
    photoLimiter?: FixedWindowLimiter;
    missLimiter?: FixedWindowLimiter;
    /** The photo store cannot be read. */
    photosDown?: boolean;
    /** What the router's gates are told about the flag; the flag itself by default. */
    gate?: boolean | 'absent';
    actionLimiter?: FixedWindowLimiter;
  } = {},
) {
  const who = options.who ?? HOST;
  const began = Date.now();
  const fake = fakeStore(options.seed);
  const enabled = vi.fn(async () => {
    if (options.flagDown) {
      throw new Error('flags down');
    }
    return options.enabled ?? true;
  });
  const alert = vi.fn(options.alert ?? (async () => true));
  const event = vi.fn(async (_eventId: string) => {
    const value = options.event ?? sampleEvent();
    if (value instanceof Error) {
      throw value;
    }
    return value;
  });
  const facts = vi.fn(async (ids: readonly string[]) => {
    if (options.photosDown) {
      throw new Error('photo store down');
    }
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
    features: { decide: options.decide ?? enabled },
    event,
    store: async () => fake.store,
    photos: async () => ({ facts, thumb }),
    isLeadership,
    alert,
    noShows: {
      live: async () => undefined,
      forgive: async () => undefined,
      outlived: async () => false,
    },
    now: () =>
      new Date(
        (options.now ?? START).getTime() +
          (options.ticking ? Date.now() - began : 0),
      ),
    viewLimiter: options.viewLimiter,
    photoLimiter: options.photoLimiter,
    missLimiter: options.missLimiter,
  };
  const gate = vi.fn(
    async () =>
      (options.gate as boolean | undefined) ?? options.enabled ?? true,
  );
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
    ...(options.gate === 'absent' ? {} : { checkin: gate }),
    ...(options.actionLimiter ? { actionLimiter: options.actionLimiter } : {}),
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
  const marker = queueMarker(session.csrfToken ?? '');
  const get = (path: string) => req.get(`/host${path}`).set('Cookie', sid);
  /** What the page script sends: its own headers and body, untouched. */
  const fromScript = (
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
  ) => {
    if (init.method !== 'POST') {
      return req.get(url).set('Cookie', sid);
    }
    const sent = req.post(url).set('Cookie', sid).set('Origin', ORIGIN);
    Object.entries(init.headers ?? {}).forEach(([k, v]) => {
      sent.set(k, v);
    });
    return sent.send(init.body ?? '');
  };
  const head = (path: string) => req.head(`/host${path}`).set('Cookie', sid);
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
    head,
    fromScript,
    post,
    enabled,
    alert,
    event,
    facts,
    thumb,
    isLeadership,
    role: session.role,
    marker,
    gate,
    csrfToken: session.csrfToken ?? '',
  };
}

/** The n-th note that went to leadership. */
const entryOf = (app: { alert: { mock: { calls: unknown[][] } } }, n = 0) =>
  app.alert.mock.calls[n][0] as LogEntry;
const ANA = idOf('Ana');
const BAO = idOf('Bao');
const GETS = [PAGE, `${PAGE}/photo/${ANA}`];
const POSTS: [string, Record<string, string>][] = [
  [`${PAGE}/mark`, { memberId: BAO, answer: 'here' }],
  [`${PAGE}/note`, { kind: 'not-on-list' }],
  [`${PAGE}/finish`, {}],
  // Nothing to forgive here: the switch for it is off in these tests.
  [
    `${PAGE}/forgive`,
    { memberId: BAO, siteSaid: 'no-show', version: '0', forgive: 'yes' },
  ],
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
    expect(out).toEqual([403, 403, 403, 403, 403, 403]);
    expect(app.enabled).not.toHaveBeenCalled();
    expect(app.event).not.toHaveBeenCalled();
    expect(app.thumb).not.toHaveBeenCalled();
  });

  it("a member who does not host this event: 403 everywhere, and only the event's hosts are looked up", async () => {
    const { out, app } = await statuses(MEMBER);
    expect(app.role).toBe('member');
    expect(out).toEqual([403, 403, 403, 403, 403, 403]);
    expect(app.store.marksOf).not.toHaveBeenCalled();
    expect(app.store.mark).not.toHaveBeenCalled();
    expect(app.thumb).not.toHaveBeenCalled();
    expect(app.alert).not.toHaveBeenCalled();
    expect(app.isLeadership).not.toHaveBeenCalled();
  });

  it('a host of another event: 404 everywhere, the same as an event that does not exist', async () => {
    const { out, app } = await statuses(OTHER_HOST);
    expect(out).toEqual([404, 404, 404, 404, 404, 404]);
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
    expect(out).toEqual([200, 200, 303, 303, 303, 409]);
    expect(app.isFinished()).toBe(true);
  });

  it('a co-host may do everything the host may', async () => {
    const { out, app } = await statuses(COHOST);
    expect(out).toEqual([200, 200, 303, 303, 303, 409]);
    expect(app.store.mark).toHaveBeenCalledWith(
      expect.objectContaining({ markedBy: COHOST_ID, memberId: BAO }),
    );
    expect(app.store.finish).toHaveBeenCalledWith(
      EVENT_ID,
      COHOST_ID,
      AFTER,
      expect.any(Array),
    );
  });

  it('leadership may open any event, checked live', async () => {
    const { out, app } = await statuses(LEADER, { isLeadership: true });
    expect(out).toEqual([200, 200, 303, 303, 303, 403]);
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
      // A mark is told to wait when Discord cannot say, so it is not lost.
      expect(out).toEqual([
        404,
        404,
        isLeadership instanceof Error ? 503 : 404,
        404,
        404,
        404,
      ]);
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
    // Said once, and nobody is said to have no photo on Meetup.
    expect(res.text.match(/data-ci-photos-down/g)).toHaveLength(1);
    expect(squash(res.text)).toContain('Photos cannot be shown right now.');
    expect(squash(res.text)).not.toContain('No photo on Meetup');
    expect(squash(res.text)).toContain('Photo not available');
    // With the store up, the one person without a photo is still told so.
    const up = squash((await (await setup()).get(PAGE)).text);
    expect(up).toContain('No photo on Meetup');
    expect(up).not.toContain('Photos cannot be shown right now.');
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
      via: 'host',
      at: expect.any(Date) as Date,
      queued: false,
      sent: undefined,
      seen: undefined,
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

  it('"Here, matches" is taken only for someone with a photo who is not a host here', async () => {
    const app = await setup();
    expect(
      (await app.post(`${PAGE}/mark`, { memberId: ANA, answer: 'matched' }))
        .status,
    ).toBe(303);
    for (const [memberId, answer] of [
      [idOf('Riya'), 'matched'], // no photo to compare
      [idOf('Riya'), 'not-sure'],
      [COHOST_ID, 'matched'], // a host of this event is never asked about
      [COHOST_ID, 'not-sure'],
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

  it('a page drawn before the person was photo-checked elsewhere: its answers are taken as given', async () => {
    const app = await setup();
    // Bao is photo-checked by now, so a page drawn now asks nothing.
    const page = await app.get(PAGE);
    expect(page.text).not.toMatch(
      new RegExp(`data-ci-member="${BAO}"[^]{0,900}value="not-sure"`),
    );
    const matched = await app.post(
      `${PAGE}/mark`,
      { memberId: BAO, answer: 'matched' },
      { json: true },
    );
    expect(matched.status).toBe(204);
    expect(app.marks.get(BAO)?.answer).toBe('matched');
    expect(app.alert).not.toHaveBeenCalled();
    const notSure = await app.post(
      `${PAGE}/mark`,
      { memberId: BAO, answer: 'not-sure' },
      { json: true },
    );
    expect(notSure.status).toBe(204);
    expect(app.marks.get(BAO)?.answer).toBe('not-sure');
    // Leadership is told, as for any "not sure".
    expect(app.alert).toHaveBeenCalledTimes(1);
  });

  it('a page drawn while the person was still photo-checked: its "Here" is taken, and is no photo check', async () => {
    const app = await setup();
    const res = await app.post(
      `${PAGE}/mark`,
      { memberId: ANA, answer: 'here' },
      { json: true },
    );
    expect(res.status).toBe(204);
    expect(app.marks.get(ANA)?.answer).toBe('here');
    expect(await app.store.photoChecked([ANA])).toEqual(new Set());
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

  it('nobody can mark themself: not here, not a no-show, not an undo; a co-host can', async () => {
    const event = sampleEvent({ hostsGoing: true });
    const app = await setup({ event });
    for (const answer of ['here', 'no-show', 'matched', 'not-sure']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/mark`, { memberId: HOST_ID, answer });
      expect(res.status, answer).toBe(400);
    }
    expect(app.store.mark).not.toHaveBeenCalled();
    // The host marks the co-host; the co-host marks the host.
    expect(
      (
        await app.post(`${PAGE}/mark`, {
          memberId: COHOST_ID,
          answer: 'no-show',
        })
      ).status,
    ).toBe(303);
    const cohost = await setup({ who: COHOST, event });
    expect(
      (await cohost.post(`${PAGE}/mark`, { memberId: HOST_ID, answer: 'here' }))
        .status,
    ).toBe(303);
    expect(
      (
        await cohost.post(`${PAGE}/mark`, {
          memberId: COHOST_ID,
          answer: 'here',
        })
      ).status,
    ).toBe(400);
    // A mark someone else gave them is not theirs to take away either.
    const marked = await setup({
      event,
      seed: {
        marks: [
          { ...markOf('Bao', 'here'), memberId: HOST_ID, markedBy: COHOST_ID },
        ],
      },
    });
    const undo = await marked.post(`${PAGE}/mark`, {
      memberId: HOST_ID,
      answer: '',
    });
    expect(undo.status).toBe(400);
    expect(squash(undo.text)).toContain('You cannot mark yourself.');
    expect(marked.marks.has(HOST_ID)).toBe(true);
  });

  it('leadership cannot mark themself either', async () => {
    const leaderId = '8001';
    const base = sampleEvent();
    const event = {
      ...base,
      going: [
        ...base.going,
        { meetupMemberId: leaderId, name: 'Sample Lee', people: 1 },
      ],
    };
    const app = await setup({ who: LEADER, isLeadership: true, event });
    for (const answer of ['here', 'no-show']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/mark`, {
        memberId: leaderId,
        answer,
      });
      expect(res.status).toBe(400);
    }
    expect(
      (await app.post(`${PAGE}/mark`, { memberId: BAO, answer: 'here' }))
        .status,
    ).toBe(303);
    expect(app.store.mark).toHaveBeenCalledTimes(1);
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
      {
        name: 'Open',
        value: checkinNoteLinks({
          eventId: EVENT_ID,
          sentBy: HOST_ID,
          via: 'host',
          memberId: ANA,
        }),
      },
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

  it('one from leadership looking in never calls them the host', async () => {
    const app = await setup({ who: LEADER_NEVER_HOSTED, isLeadership: true });
    await app.post(`${PAGE}/mark`, { memberId: ANA, answer: 'not-sure' });
    await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    for (const n of [0, 1]) {
      const entry = entryOf(app, n);
      expect(JSON.stringify(entry).replaceAll('/host/', '/')).not.toMatch(
        /\bhost\b/i,
      );
      expect(entry.fields).toContainEqual({
        name: 'Sent by leadership',
        value: 'Meetup member 8002',
        inline: true,
      });
      expect(entry.fields?.at(-1)?.value).toContain(
        "[Sender's Meetup profile](https://www.meetup.com/members/8002/)",
      );
    }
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
      '/host/events/900/checkin?noted=1&note=1#ci-note',
    );
    const entry = entryOf(app);
    expect(entry.title).toBe('Check-in: person 1 is not on the list');
    expect(entry.fields?.map((f) => f.name)).toEqual(['Event', 'Host', 'Open']);
    const page = squash((await app.get(`${PAGE}?noted=1&note=1`)).text);
    expect(page).toContain('Thanks. Leadership has been told about person 1.');
    expect(page).toContain('A short note about person 1 (optional)');
    expect(page).toContain('You do not need to say anything to the person.');
  });

  it("the host's added words are cut to 200 characters and cannot ping anyone", async () => {
    const app = await setup();
    await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    const res = await app.post(`${PAGE}/note`, {
      kind: 'not-on-list',
      add: '1',
      note: '1',
      text: `@everyone <@123456789012345678> ${'x'.repeat(300)}`,
    });
    expect(res.headers.location).toBe(
      '/host/events/900/checkin?noted=added&note=1#ci-note',
    );
    const entry = entryOf(app, 1);
    expect(entry.title).toBe(
      'Check-in: more about person 1, who is not on the list',
    );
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
      note: '1',
      text: '   ',
    });
    expect(empty.headers.location).toBe(
      '/host/events/900/checkin?noted=1&note=1#ci-note',
    );
    expect(app.alert).toHaveBeenCalledTimes(2);
  });

  it('added words never use up the five notes, and stop at three per note', async () => {
    const app = await setup();
    const noteOf = (location: string) =>
      /[?&]note=([0-9]+)/.exec(location)?.[1] ?? '';
    const add = (text: string, note: string) =>
      app.post(`${PAGE}/note`, { kind: 'not-on-list', add: '1', text, note });
    // Nothing to add to yet: nothing is sent, and the host is told.
    const early = await add('too early', '1');
    expect(early.status).toBe(409);
    expect(early.text).toContain('It is not known which note');
    expect(early.text).toContain('Your words: too early');
    expect(app.alert).not.toHaveBeenCalled();
    for (let person = 1; person <= 5; person += 1) {
      // eslint-disable-next-line no-await-in-loop
      const sent = await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
      const note = noteOf(sent.headers.location);
      expect(sent.headers.location).toBe(
        `/host/events/900/checkin?noted=1&note=${note}#ci-note`,
      );
      for (let n = 1; n <= 3; n += 1) {
        // eslint-disable-next-line no-await-in-loop
        const res = await add(`person ${person}, words ${n}`, note);
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe(
          `/host/events/900/checkin?noted=added&note=${note}#ci-note`,
        );
      }
      // eslint-disable-next-line no-await-in-loop
      const fourth = await add(`person ${person}, words 4`, note);
      expect(fourth.status).toBe(409);
      expect(squash(fourth.text)).toContain(
        'Words were added to this note three times, and that is the most. What you sent just now was not added.',
      );
      expect(fourth.text).toContain(`person ${person}, words 4`);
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

  it("words for one note are never added to another person's: refused, said, and given back", async () => {
    const app = await setup();
    await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    // A co-host reports somebody else; the first host's page is still open.
    await app.store.claimNote({
      eventId: EVENT_ID,
      kind: 'not-on-list',
      memberId: null,
      sentBy: COHOST_ID,
    });
    for (const note of ['1', '', 'abc', '99', undefined]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/note`, {
        kind: 'not-on-list',
        add: '1',
        text: 'red <b>jacket</b>',
        ...(note === undefined ? {} : { note }),
      });
      expect(res.status).toBe(409);
      const text = squash(res.text);
      expect(text).toContain(
        note === '1' || note === '99'
          ? 'Another person was reported after your note, so your words were not sent.'
          : 'It is not known which note these words are for, so they were not sent.',
      );
      expect(text).toContain('Your words: red &lt;b&gt;jacket&lt;/b&gt;');
      // The page it leads back to knows they were not sent.
      expect(res.text).toContain(
        note === '1' || note === '99'
          ? `href="/host/events/900/checkin?noted=not-added&amp;note=${note}#ci-note"`
          : 'href="/host/events/900/checkin?noted=not-added#ci-note"',
      );
    }
    expect(app.alert).toHaveBeenCalledTimes(1);
    expect(app.notes.map((n) => n.kind)).toEqual([
      'not-on-list',
      'not-on-list',
    ]);
    const back = await app.get(`${PAGE}?noted=not-added&note=1`);
    expect(back.text).not.toContain('name="text"');
    expect(squash(back.text)).toContain(
      'Another person was reported after this one, so no words can be added to this note.',
    );
  });

  it('words sent after check-in has closed are given back too', async () => {
    const app = await setup({ now: new Date(END.getTime() + 8 * DAY) });
    const res = await app.post(`${PAGE}/note`, {
      kind: 'not-on-list',
      add: '1',
      note: '1',
      text: 'red jacket',
    });
    expect(res.status).toBe(400);
    expect(res.text).toContain('Your words: red jacket');
  });

  it('the page stops offering the field after three additions', async () => {
    const app = await setup();
    await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    const shown = async () =>
      (await app.get(`${PAGE}?noted=1&note=1`)).text.includes('name="text"');
    expect(await shown()).toBe(true);
    for (const text of ['one', 'two', 'three']) {
      // eslint-disable-next-line no-await-in-loop
      await app.post(`${PAGE}/note`, {
        kind: 'not-on-list',
        add: '1',
        note: '1',
        text,
      });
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
    expect(app.store.finish).toHaveBeenCalledWith(
      EVENT_ID,
      HOST_ID,
      AFTER,
      expect.any(Array),
    );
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
    // The browser alone may keep it, for five minutes; no shared cache.
    expect(res.headers['cache-control']).toBe('private, max-age=300');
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

  it('no photo before check-in opens, when the page shows none', async () => {
    const early = await setup({ now: new Date(START.getTime() - 3 * HOUR) });
    expect((await early.get(`${PAGE}/photo/${ANA}`)).status).toBe(404);
    expect(early.thumb).not.toHaveBeenCalled();
    // From the hour before the start, and on the closed page, it shows them.
    for (const now of [
      new Date(START.getTime() - HOUR + 1),
      new Date(END.getTime() + 8 * DAY),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ now });
      // eslint-disable-next-line no-await-in-loop
      expect((await app.get(`${PAGE}/photo/${ANA}`)).status).toBe(200);
    }
  });

  it('is limited per person', async () => {
    const app = await setup({
      photoLimiter: new FixedWindowLimiter(1, 60_000),
    });
    expect((await app.get(`${PAGE}/photo/${ANA}`)).status).toBe(200);
    expect((await app.get(`${PAGE}/photo/${ANA}`)).status).toBe(429);
  });
});

const LEADER_NEVER_HOSTED: HostResolution = {
  kind: 'member',
  meetupMemberId: '8002',
  discordUserId: DISCORD_USER.id,
  staffRoles: ['leadership'],
};

describe('the Meetup read budget', () => {
  const pageOf = (id: number | string) => `/events/${id}/checkin`;

  it('100 different events that are not theirs: ten reads, then "wait a minute" with none', async () => {
    for (const path of [
      (id: number) => pageOf(id),
      (id: number) => `${pageOf(id)}/photo/${ANA}`,
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ who: OTHER_HOST });
      // eslint-disable-next-line no-await-in-loop
      const first = await app.get(path(5000));
      const answers = new Set<string>();
      for (let n = 1; n < 100; n += 1) {
        // eslint-disable-next-line no-await-in-loop
        const res = await app.get(path(5000 + n));
        expect(res.status).toBe(n < 10 ? 404 : 429);
        answers.add(stable(res.text).replace(/events\/[0-9]+/g, 'events/n'));
      }
      expect(first.status).toBe(404);
      // One answer for a miss, and one for every address after the tenth.
      expect(answers.size).toBe(2);
      expect(squash([...answers][1])).toContain(
        'Please wait a minute and try again.',
      );
      expect(app.event).toHaveBeenCalledTimes(10);
      expect(app.thumb).not.toHaveBeenCalled();
    }
  });

  it('events that do not exist count the same way, and so do POSTs', async () => {
    const app = await setup({ event: new EventNotFoundError() });
    for (let n = 0; n < 40; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${pageOf(6000 + n)}/finish`);
      // The router's own action limit answers first, after thirty.
      expect([404, 429]).toContain(res.status);
    }
    expect(app.event).toHaveBeenCalledTimes(10);
  });

  it("someone already in their own event keeps it while another's lookups are refused", async () => {
    const app = await setup({
      missLimiter: new FixedWindowLimiter(3, 60_000),
    });
    expect((await app.get(PAGE)).status).toBe(200);
    // Somebody else's events, as the reader would answer for them.
    app.event.mockImplementation(async (eventId: string) => {
      if (eventId !== EVENT_ID) {
        throw new EventNotFoundError();
      }
      return sampleEvent();
    });
    for (let n = 0; n < 20; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await app.get(pageOf(7000 + n))).status).toBe(n < 3 ? 404 : 429);
    }
    // One for their own page, three misses, and no more.
    expect(app.event).toHaveBeenCalledTimes(4);
    expect((await app.get(`${PAGE}/photo/${ANA}`)).status).toBe(200);
    expect(
      (await app.post(`${PAGE}/mark`, { memberId: BAO, answer: 'here' }))
        .status,
    ).toBe(303);
  });

  it("the photo route's lookups come out of the page's budget: leadership cannot read 100 events through it", async () => {
    const app = await setup({ who: LEADER, isLeadership: true });
    const statuses: number[] = [];
    for (let n = 0; n < 100; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await app.get(`${pageOf(8000 + n)}/photo/${ANA}`)).status);
    }
    expect(app.event).toHaveBeenCalledTimes(60);
    expect(statuses.filter((status) => status === 200)).toHaveLength(60);
    expect(statuses.filter((status) => status === 429)).toHaveLength(40);
  });

  it('the photos of the event someone is in do not use up page views', async () => {
    const app = await setup({
      viewLimiter: new FixedWindowLimiter(2, 60_000),
    });
    expect((await app.get(PAGE)).status).toBe(200);
    for (const name of PEOPLE.filter((n) => n !== 'Riya')) {
      // eslint-disable-next-line no-await-in-loop
      expect((await app.get(`${PAGE}/photo/${idOf(name)}`)).status).toBe(200);
    }
    expect((await app.get(PAGE)).status).toBe(200);
    expect((await app.get(PAGE)).status).toBe(429);
  });
});

describe('the Meetup read budget, all at once', () => {
  const pageOf = (id: number | string) => `/events/${id}/checkin`;

  it('100 requests in parallel still make ten reads', async () => {
    const app = await setup({ who: OTHER_HOST });
    app.event.mockImplementation(async () => {
      await sleep(50);
      return sampleEvent();
    });
    const all = await Promise.all(
      Array.from({ length: 100 }, (_, n) => app.get(pageOf(5000 + n))),
    );
    expect(app.event).toHaveBeenCalledTimes(10);
    expect(all.filter((res) => res.status === 404)).toHaveLength(10);
    expect(all.filter((res) => res.status === 429)).toHaveLength(90);
  });

  it('a lookup that is theirs, or that Meetup could not answer, gives its place back', async () => {
    const missLimiter = new FixedWindowLimiter(1, 60_000);
    const app = await setup({ missLimiter });
    app.event.mockRejectedValueOnce(new Error('Meetup down'));
    expect((await app.get(PAGE)).status).toBe(503);
    expect((await app.get(PAGE)).status).toBe(200);
    expect((await app.get(pageOf(901))).status).toBe(200);
    expect(missLimiter.isLimited(HOST_ID)).toBe(false);
  });

  it('the photos of one page, asked for together after a pause, cost one page view', async () => {
    const app = await setup({
      viewLimiter: new FixedWindowLimiter(1, 60_000),
      missLimiter: new FixedWindowLimiter(1, 60_000),
    });
    app.event.mockImplementation(async () => {
      await sleep(50);
      return sampleEvent();
    });
    const photos = await Promise.all(
      PEOPLE.filter((n) => n !== 'Riya').map((name) =>
        app.get(`${PAGE}/photo/${idOf(name)}`),
      ),
    );
    expect(photos.map((res) => res.status)).toEqual(photos.map(() => 200));
    expect(app.event).toHaveBeenCalledTimes(1);
  });

  it("one person's misses are nobody else's", async () => {
    // One process, so one counter, for two people.
    const missLimiter = new FixedWindowLimiter(10, 60_000);
    const other = await setup({ who: OTHER_HOST, missLimiter });
    for (let n = 0; n < 11; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      await other.get(pageOf(5000 + n));
    }
    expect((await other.get(pageOf(5999))).status).toBe(429);
    const host = await setup({ missLimiter });
    expect((await host.get(PAGE)).status).toBe(200);
  });

  it('the wait is the same words for an event that exists and one that does not', async () => {
    const texts: string[] = [];
    for (const event of [sampleEvent(), new EventNotFoundError()]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({
        who: OTHER_HOST,
        event,
        missLimiter: new FixedWindowLimiter(1, 60_000),
      });
      // eslint-disable-next-line no-await-in-loop
      await app.get(PAGE);
      // eslint-disable-next-line no-await-in-loop
      const res = await app.get(PAGE);
      expect(res.status).toBe(429);
      texts.push(stable(res.text));
    }
    expect(texts[0]).toBe(texts[1]);
  });
});

describe('a short outage never drops a mark that waits', () => {
  const mark = { memberId: BAO, answer: 'here' };

  it('503 on a mark when the flag cannot be read; everything else stays hidden', async () => {
    const app = await setup({ flagDown: true });
    expect((await app.post(`${PAGE}/mark`, mark)).status).toBe(503);
    expect((await app.get(PAGE)).status).toBe(404);
    expect((await app.post(`${PAGE}/finish`)).status).toBe(404);
    expect(app.event).not.toHaveBeenCalled();
  });

  it('the same at the gate for leadership who never hosted', async () => {
    const who = {
      ...MEMBER,
      staffRoles: ['leadership'],
    } as HostResolution;
    const app = await setup({ who, isLeadership: true });
    app.gate.mockRejectedValue(new Error('flags down'));
    expect((await app.post(`${PAGE}/mark`, mark)).status).toBe(503);
    expect((await app.get(PAGE)).status).toBe(403);
    // A member may be a first-time host with marks waiting on a phone.
    const plain = await setup({ who: MEMBER });
    plain.gate.mockRejectedValue(new Error('flags down'));
    expect((await plain.post(`${PAGE}/mark`, mark)).status).toBe(503);
    expect((await plain.get(PAGE)).status).toBe(403);
    expect(plain.event).not.toHaveBeenCalled();
  });

  it('503 on a mark when Discord cannot say whether they are leadership', async () => {
    const app = await setup({
      who: LEADER,
      isLeadership: new Error('Discord down'),
    });
    expect((await app.post(`${PAGE}/mark`, mark)).status).toBe(503);
    expect(app.store.mark).not.toHaveBeenCalled();
  });

  it('503 on a photo answer while the photos cannot be read; a plain answer is taken', async () => {
    const app = await setup({ photosDown: true });
    for (const answer of ['matched', 'not-sure']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/mark`, { memberId: ANA, answer });
      expect(res.status).toBe(503);
    }
    expect(app.store.mark).not.toHaveBeenCalled();
    // Bao may have been asked about on an older page: it waits too.
    const later = await app.post(`${PAGE}/mark`, {
      memberId: BAO,
      answer: 'not-sure',
    });
    expect(later.status).toBe(503);
    // Never a photo question for a host: refused for good, photos or not.
    const never = await app.post(`${PAGE}/mark`, {
      memberId: COHOST_ID,
      answer: 'matched',
    });
    expect(never.status).toBe(400);
    const plain = await app.post(`${PAGE}/mark`, {
      memberId: ANA,
      answer: 'here',
    });
    expect(plain.status).toBe(303);
  });
});

describe('a quick correction by the same host', () => {
  const NOW = new Date(START.getTime() + 30 * 60_000);
  const T = 1_800_000_000_000;
  /** A mark as the script sends it: made, sent and its place in line. */
  const send = (
    app: Awaited<ReturnType<typeof setup>>,
    answer: string,
    made: number,
    sent = made,
    s = made,
  ) =>
    app.post(
      `${PAGE}/mark`,
      {
        memberId: BAO,
        answer,
        t: String(T + made),
        now: String(T + sent),
        s: String(T + s),
      },
      { json: true },
    );

  it('is timed from when it arrived, however slow Meetup or the list is', async () => {
    const app = await setup({ now: NOW });
    app.event.mockImplementationOnce(async () => {
      await sleep(200);
      return sampleEvent();
    });
    vi.mocked(app.store.marksOf).mockImplementationOnce(async () => {
      await sleep(200);
      return [];
    });
    expect((await send(app, 'no-show', 0)).status).toBe(204);
    const { at, sent } = vi.mocked(app.store.mark).mock.calls[0][0];
    expect(at?.getTime()).toBeLessThanOrEqual(NOW.getTime() - 390);
    // Whose line it is in is ours to say, not the phone's.
    expect(sent).toEqual({ client: app.marker, seq: T });
  });

  it('wins, though the first one was slow, and in whichever order they arrive', async () => {
    const slow = await setup({ now: NOW, ticking: true });
    slow.event.mockImplementationOnce(async () => {
      await sleep(300);
      return sampleEvent();
    });
    expect((await send(slow, 'no-show', 0)).status).toBe(204);
    expect((await send(slow, 'here', 100, 300)).status).toBe(204);
    expect(slow.marks.get(BAO)?.answer).toBe('here');

    const swapped = await setup({ now: NOW });
    expect((await send(swapped, 'here', 700)).status).toBe(204);
    // Made first, arriving last: no error, and it changes nothing.
    expect((await send(swapped, 'no-show', 0)).status).toBe(204);
    expect(swapped.marks.get(BAO)?.answer).toBe('here');
  });

  it('a save whose answer was lost is not refused when it is sent again', async () => {
    const app = await setup({ now: NOW });
    expect((await send(app, 'here', 0)).status).toBe(204);
    expect((await send(app, 'here', 0, 5_000)).status).toBe(204);
    // A co-host changed it in between: still no error, and theirs stands.
    await app.store.mark({
      eventId: EVENT_ID,
      memberId: BAO,
      answer: 'no-show',
      markedBy: COHOST_ID,
      at: NOW,
    });
    expect((await send(app, 'here', 0, 10_000)).status).toBe(204);
    expect(app.marks.get(BAO)?.markedBy).toBe(COHOST_ID);
  });

  it('409 for a place in line that is not a number', async () => {
    const app = await setup({ now: NOW });
    const res = await app.post(
      `${PAGE}/mark`,
      { memberId: BAO, answer: 'here', t: String(T), now: String(T), s: '-1' },
      { json: true },
    );
    expect(res.status).toBe(409);
  });

  it('the note about "not sure" is not sent for a mark that no longer counts', async () => {
    const app = await setup({ now: NOW });
    const ana = (answer: string, made: number) =>
      app.post(
        `${PAGE}/mark`,
        {
          memberId: ANA,
          answer,
          t: String(T + made),
          now: String(T + made),
          s: String(T + made),
        },
        { json: true },
      );
    await ana('matched', 700);
    expect((await ana('not-sure', 0)).status).toBe(204);
    expect(app.alert).not.toHaveBeenCalled();
    expect(app.marks.get(ANA)?.answer).toBe('matched');
  });

  it('the note is sent for a "not sure" that arrives after a later Here of the same phone', async () => {
    const app = await setup({ now: NOW });
    const ana = (answer: string, made: number) =>
      app.post(
        `${PAGE}/mark`,
        {
          memberId: ANA,
          answer,
          t: String(T + made),
          now: String(T + made),
          s: String(T + made),
        },
        { json: true },
      );
    await ana('here', 700);
    expect((await ana('not-sure', 0)).status).toBe(204);
    expect(app.marks.get(ANA)?.answer).toBe('here');
    expect(app.alert).toHaveBeenCalledTimes(1);
  });

  it('the real page script against the real routes: No-show, then Here while the first is slow', async () => {
    const app = await setup({ now: NOW, ticking: true });
    const page = await app.get(PAGE);
    const win = windowOf(page.text);
    const replies: number[] = [];
    win.fetch = async (
      url: string,
      init: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      },
    ) => {
      const res = await app.fromScript(url, init);
      if (init.method === 'POST') {
        replies.push(res.status);
      }
      return {
        status: res.status,
        ok: res.status < 300,
        redirected: false,
        text: async () => res.text,
      };
    };
    win.eval(CHECKIN_SCRIPT.value);
    const press = (answer: string) =>
      win.document
        .querySelector(
          `form[data-ci-member="${BAO}"] button[value="${answer}"]`,
        )
        ?.click();
    app.event.mockImplementationOnce(async () => {
      await sleep(400);
      return sampleEvent();
    });
    press('no-show');
    await sleep(100);
    press('here');
    await vi.waitFor(
      () => {
        expect(replies).toHaveLength(2);
        expect(
          win.document
            .getElementById(`p-${BAO}`)
            ?.parentElement?.querySelector('.badge')?.textContent,
        ).toBe('Here');
      },
      { timeout: 5_000 },
    );
    expect(replies).toEqual([204, 204]);
    expect(app.marks.get(BAO)?.answer).toBe('here');
    expect(win.document.querySelector('[data-ci-offline]')?.hidden).toBe(true);
    win.close();
  });
});

describe('a cancelled event', () => {
  const cancelled = () => ({ ...sampleEvent(), cancelled: true });

  it('is refused exactly like an unknown event on every route, for its host, a co-host and leadership', async () => {
    for (const who of [HOST, COHOST, LEADER]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({
        who,
        isLeadership: true,
        event: cancelled(),
        seed: { marks: ALL_MARKS },
        now: AFTER,
      });
      // eslint-disable-next-line no-await-in-loop
      const unknown = await setup({
        who,
        isLeadership: true,
        event: new EventNotFoundError(),
        now: AFTER,
      });
      for (const path of GETS) {
        // eslint-disable-next-line no-await-in-loop
        const [a, b] = await Promise.all([app.get(path), unknown.get(path)]);
        expect(a.status).toBe(404);
        expect(stable(a.text)).toBe(stable(b.text));
      }
      for (const [path, body] of POSTS) {
        // eslint-disable-next-line no-await-in-loop
        const [a, b] = await Promise.all([
          app.post(path, body),
          unknown.post(path, body),
        ]);
        expect(a.status).toBe(404);
        expect(stable(a.text)).toBe(stable(b.text));
      }
      // Nothing was read from the store or written to it, and what was
      // marked before the event was cancelled is still there.
      expect(app.store.marksOf).not.toHaveBeenCalled();
      expect(app.store.mark).not.toHaveBeenCalled();
      expect(app.store.finish).not.toHaveBeenCalled();
      expect(app.thumb).not.toHaveBeenCalled();
      expect(app.alert).not.toHaveBeenCalled();
      expect(app.marks.size).toBe(ALL_MARKS.length);
    }
  });
});

describe('marks that waited on a phone', () => {
  const NOW = new Date(START.getTime() + 30 * 60_000);
  const sentAt = 1_800_000_000_000;
  const waited = (minutes: number) => ({
    t: String(sentAt - minutes * 60_000),
    now: String(sentAt),
  });

  it('a mark is stored as made when the phone says it was, by how long it waited', async () => {
    const app = await setup({ now: NOW });
    const res = await app.post(
      `${PAGE}/mark`,
      { memberId: BAO, answer: 'here', ...waited(10) },
      { json: true },
    );
    expect(res.status).toBe(204);
    expect(app.store.mark).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      memberId: BAO,
      answer: 'here',
      markedBy: HOST_ID,
      via: 'host',
      at: expect.any(Date) as Date,
      queued: true,
      sent: undefined,
      seen: undefined,
    });
    // To the moment it arrived, not to the moment it was read.
    const { at } = vi.mocked(app.store.mark).mock.calls[0][0];
    const made = NOW.getTime() - 10 * 60_000;
    expect(at?.getTime()).toBeLessThanOrEqual(made);
    expect(at?.getTime()).toBeGreaterThan(made - 5_000);
  });

  it('409 when the row was changed after the mark was made; the newer mark stands', async () => {
    const newer = {
      ...markOf('Bao', 'no-show', COHOST_ID),
      markedAt: new Date(NOW.getTime() - 5 * 60_000),
    };
    const app = await setup({ now: NOW, seed: { marks: [newer] } });
    const late = await app.post(
      `${PAGE}/mark`,
      { memberId: BAO, answer: 'here', ...waited(10) },
      { json: true },
    );
    expect(late.status).toBe(409);
    expect(app.marks.get(BAO)).toEqual(newer);
    // One made after the change is taken.
    const fresh = await app.post(
      `${PAGE}/mark`,
      { memberId: BAO, answer: 'here', ...waited(1) },
      { json: true },
    );
    expect(fresh.status).toBe(204);
    expect(app.marks.get(BAO)?.answer).toBe('here');
    // A plain form post carries no times and is never refused for them.
    const plain = await app.post(`${PAGE}/mark`, {
      memberId: BAO,
      answer: 'no-show',
    });
    expect(plain.status).toBe(303);
  });

  describe('a "not sure" that is refused as a mark is still told to leadership', () => {
    /** A co-host tapped Here five minutes ago. */
    const withHere = () =>
      setup({
        now: NOW,
        seed: {
          marks: [
            {
              ...markOf('Ana', 'here', COHOST_ID),
              markedAt: new Date(NOW.getTime() - 5 * 60_000),
            },
          ],
        },
      });
    const TOLD = 'Leadership knows you were not sure.';

    it.each([
      ['too old', () => waited(10)],
      ['made from a page that showed another answer', () => ({ seen: '' })],
    ])('%s', async (_why, over) => {
      const app = await withHere();
      const press = (answer: string) =>
        app.post(
          `${PAGE}/mark`,
          { memberId: ANA, answer, ...over() },
          { json: true },
        );
      const res = await press('not-sure');
      expect(res.status).toBe(409);
      expect(res.text).toContain(TOLD);
      expect(app.marks.get(ANA)?.answer).toBe('here');
      expect(app.notes).toMatchObject([
        { kind: 'not-sure', memberId: ANA, sentBy: HOST_ID },
      ]);
      expect(app.alert).toHaveBeenCalledTimes(1);
      // Sent again, it is refused again, and leadership is told once.
      expect((await press('not-sure')).status).toBe(409);
      expect(app.alert).toHaveBeenCalledTimes(1);
      // No other answer says anything about a doubt.
      const other = await press('no-show');
      expect(other.status).toBe(409);
      expect(other.text).not.toContain(TOLD);
    });

    it('when nobody can tell how long it waited', async () => {
      const app = await setup({ now: NOW });
      for (const [i, times] of [
        { t: String(sentAt + 2_001), now: String(sentAt) },
        waited(91),
      ].entries()) {
        // eslint-disable-next-line no-await-in-loop
        const res = await app.post(
          `${PAGE}/mark`,
          { memberId: ANA, answer: 'not-sure', ...times },
          { json: true },
        );
        expect(res.status).toBe(409);
        expect(res.text).toContain(TOLD);
        expect(app.store.doubt).toHaveBeenCalledTimes(i + 1);
      }
      expect(app.store.doubt).toHaveBeenLastCalledWith({
        eventId: EVENT_ID,
        memberId: ANA,
        host: HOST_ID,
        via: 'host',
        at: expect.any(Date) as Date,
        sent: undefined,
      });
      expect(app.store.mark).not.toHaveBeenCalled();
      expect(app.alert).toHaveBeenCalledTimes(1);
    });

    it('but the stored "not sure" given again is taken, though its times are no use', async () => {
      const mark = {
        ...markOf('Ana', 'not-sure', COHOST_ID),
        markedAt: new Date(NOW.getTime() - 5 * 60_000),
      };
      const app = await setup({ now: NOW, seed: { marks: [mark] } });
      const res = await app.post(
        `${PAGE}/mark`,
        { memberId: ANA, answer: 'not-sure', ...waited(91) },
        { json: true },
      );
      expect(res.status).toBe(204);
      expect(app.store.doubt).not.toHaveBeenCalled();
      expect(app.store.mark).toHaveBeenCalledWith(
        expect.objectContaining({ answer: 'not-sure', at: mark.markedAt }),
      );
      expect(app.alert).toHaveBeenCalledTimes(1);
    });

    it('and the page does not say so when the note did not go', async () => {
      const app = await withHere();
      app.alert.mockResolvedValue(false);
      const res = await app.post(
        `${PAGE}/mark`,
        { memberId: ANA, answer: 'not-sure', ...waited(10) },
        { json: true },
      );
      expect(res.status).toBe(409);
      expect(res.text).not.toContain(TOLD);
    });
  });

  it('409 for a time in the future, one from before check-in opened, or one that is not a time', async () => {
    const app = await setup({ now: NOW });
    for (const times of [
      { t: String(sentAt + 2_001), now: String(sentAt) },
      // Check-in opened 90 minutes before NOW.
      waited(91),
      waited(60 * 24 * 30),
      { t: 'abc', now: String(sentAt) },
      { t: String(sentAt), now: '' },
      { t: '', now: String(sentAt) },
      { t: '-5', now: '5' },
      { t: '1e3', now: '2e3' },
      { t: `${sentAt}0000`, now: `${sentAt}0000` },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(
        `${PAGE}/mark`,
        { memberId: BAO, answer: 'here', ...times },
        { json: true },
      );
      expect(res.status, JSON.stringify(times)).toBe(409);
    }
    expect(app.store.mark).not.toHaveBeenCalled();
    // Just after the opening it is taken.
    const edge = await app.post(
      `${PAGE}/mark`,
      { memberId: BAO, answer: 'here', ...waited(89) },
      { json: true },
    );
    expect(edge.status).toBe(204);
  });

  it("the page carries a marker for this sign-in that is neither the token nor anyone's id", async () => {
    const app = await setup();
    const res = await app.get(PAGE);
    expect(res.text).toContain(`data-ci-who="${app.marker}"`);
    expect(app.marker).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(app.marker).not.toContain(app.csrfToken.slice(0, 8));
    expect(app.marker).not.toContain(HOST_ID);
    // Another sign-in by the same person has another marker.
    const again = await setup();
    expect(again.marker).not.toBe(app.marker);
  });
});

describe('event ids', () => {
  it('an id with a leading zero is no event: the unknown-path answer, and nothing is read', async () => {
    const app = await setup();
    const unknown = await app.get('/no-such-page');
    for (const id of ['0900', '0', '00', '09']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.get(`/events/${id}/checkin`);
      expect(res.status).toBe(404);
      expect(stable(res.text)).toBe(stable(unknown.text));
      // eslint-disable-next-line no-await-in-loop
      const post = await app.post(`/events/${id}/checkin/mark`, {
        memberId: BAO,
        answer: 'here',
      });
      expect(post.status).toBe(404);
    }
    expect(app.event).not.toHaveBeenCalled();
    expect(app.store.mark).not.toHaveBeenCalled();
  });

  it('everything is stored under the id Meetup gives back', async () => {
    const app = await setup({
      event: { ...sampleEvent(), eventId: '901' },
      now: AFTER,
      seed: { marks: ALL_MARKS },
    });
    await app.get(PAGE);
    expect(app.store.marksOf).toHaveBeenCalledWith('901');
    expect(app.store.stateOf).toHaveBeenCalledWith('901');
    const mark = await app.post(`${PAGE}/mark`, {
      memberId: BAO,
      answer: 'no-show',
    });
    expect(app.store.mark).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: '901' }),
    );
    expect(mark.headers.location).toBe(
      `/host/events/901/checkin?marked=${BAO}#p-${BAO}`,
    );
    await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    expect(app.store.claimNote).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: '901' }),
    );
    await app.post(`${PAGE}/finish`);
    expect(app.store.finish).toHaveBeenCalledWith(
      '901',
      HOST_ID,
      AFTER,
      expect.any(Array),
    );
  });

  it('an event whose id does not come back as one is refused like an unknown event', async () => {
    for (const eventId of ['0901', 'abc', '']) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ event: { ...sampleEvent(), eventId } });
      // eslint-disable-next-line no-await-in-loop
      expect((await app.get(PAGE)).status).toBe(404);
      expect(app.store.marksOf).not.toHaveBeenCalled();
    }
  });
});

describe('a "not sure" that cannot be a mark still reaches leadership', () => {
  const TOLD = 'Leadership knows you were not sure.';
  const LATER =
    'The note to leadership has not gone yet. This site keeps trying.';
  const notSure = (
    app: Awaited<ReturnType<typeof setup>>,
    memberId = ANA,
    over: Record<string, string> = {},
  ) =>
    app.post(
      `${PAGE}/mark`,
      { memberId, answer: 'not-sure', ...over },
      { json: true },
    );
  const LEFT = sampleEvent({ going: PEOPLE.filter((name) => name !== 'Ana') });

  it.each([
    ['the person has left the going list', 400, { event: LEFT }, {}],
    [
      'check-in has closed',
      400,
      { now: new Date(END.getTime() + 7 * DAY + 1) },
      {},
    ],
    ['the event was moved to later', 400, { now: new Date(0) }, {}],
    ['the photos cannot be read just now', 503, { photosDown: true }, {}],
    ['the page sent something that is no answer', 409, {}, { seen: 'xyz' }],
  ] as const)('when %s', async (_why, status, options, over) => {
    const app = await setup(options);
    const res = await notSure(app, ANA, over);
    expect(res.status).toBe(status);
    expect(app.store.doubt).toHaveBeenCalledTimes(1);
    expect(app.notes).toMatchObject([
      { kind: 'not-sure', memberId: ANA, sentBy: HOST_ID },
    ]);
    expect(res.headers['x-checkin-told']).toBe('yes');
    if (status !== 503) {
      expect(res.text).toContain(TOLD);
    }
    // The phone asks again, and so does a co-host's: once is enough.
    await notSure(app, ANA, over);
    expect(app.alert).toHaveBeenCalledTimes(1);
    // It is no mark: neither a match nor a no-show, nor anything else.
    expect(app.store.mark).not.toHaveBeenCalled();
    expect(app.marks.get(ANA)).toBeUndefined();
    // No other answer is told, or kept.
    for (const answer of ['matched', 'here', 'no-show', '']) {
      // eslint-disable-next-line no-await-in-loop
      const other = await app.post(
        `${PAGE}/mark`,
        { memberId: ANA, answer, ...over },
        { json: true },
      );
      expect(other.headers['x-checkin-told']).toBeUndefined();
    }
    expect(app.store.doubt).toHaveBeenCalledTimes(2);
  });

  const CLOSED = new Date(END.getTime() + 7 * DAY + 1);
  it.each([
    ['leadership looking in', LEADER, true, 'leadership'],
    ['a host who is also a leader', LEADER_HOST, true, 'host'],
    [
      'a host who is also a leader, with Discord down',
      LEADER_HOST,
      new Error('Discord down'),
      'host',
    ],
  ] as const)(
    'from %s it is never a correction, closed or gone from the list, whatever the page showed',
    async (_who, who, isLeadership, via) => {
      const markedBy = (who as { meetupMemberId: string }).meetupMemberId;
      for (const when of [{ now: CLOSED }, { event: LEFT }]) {
        for (const over of [
          { seen: 'here' },
          { seen: '' },
          {},
          { seen: 'here', t: '1000', now: '2000', s: '3' },
        ]) {
          // eslint-disable-next-line no-await-in-loop
          const app = await setup({
            who,
            isLeadership,
            seed: { marks: [markOf('Ana', 'here', COHOST_ID)] },
            ...when,
          });
          // eslint-disable-next-line no-await-in-loop
          const res = await notSure(app, ANA, over);
          expect(res.status).toBe(400);
          expect(res.text).toContain(TOLD);
          expect(res.text).not.toContain('Only Here or No-show');
          expect(app.store.mark).not.toHaveBeenCalled();
          expect(app.marks.get(ANA)?.answer).toBe('here');
          expect(app.store.doubt).toHaveBeenCalledWith(
            expect.objectContaining({ memberId: ANA, host: markedBy, via }),
          );
          const entry = entryOf(app);
          expect(entry.title).toBe(
            `Check-in: ${via} was not sure about a photo`,
          );
          expect(entry.fields?.at(-1)).toEqual({
            name: 'Open',
            value: checkinNoteLinks({
              eventId: EVENT_ID,
              memberId: ANA,
              sentBy: markedBy,
              via,
            }),
          });
        }
      }
    },
  );

  it('also after leadership took the mark of someone who left away', async () => {
    const app = await setup({
      who: LEADER,
      isLeadership: true,
      event: LEFT,
      seed: { marks: [markOf('Ana', 'here')] },
      now: CLOSED,
    });
    const gone = await app.post(`${PAGE}/mark`, {
      memberId: ANA,
      answer: '',
      seen: 'here',
    });
    expect(gone.status).toBe(303);
    const res = await notSure(app, ANA, { seen: 'here' });
    expect(res.status).toBe(400);
    expect(res.text).toContain(TOLD);
    expect(app.marks.has(ANA)).toBe(false);
  });

  it('an accepted one says who it is from too', async () => {
    const app = await setup({ who: LEADER, isLeadership: true });
    expect((await notSure(app)).status).toBe(204);
    expect(app.store.mark).toHaveBeenCalledWith(
      expect.objectContaining({ answer: 'not-sure', via: 'leadership' }),
    );
  });

  it('when the photo is gone', async () => {
    const app = await setup();
    const res = await notSure(app, idOf('Riya'));
    expect(res.status).toBe(400);
    expect(res.text).toContain(TOLD);
    expect(app.alert).toHaveBeenCalledTimes(1);
  });

  it('but not about somebody this site has never seen, nor about the host themself', async () => {
    const app = await setup({ event: sampleEvent({ hostsGoing: true }) });
    for (const memberId of ['999999', 'abc', '', HOST_ID]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await notSure(app, memberId);
      expect(res.status).toBe(400);
      expect(res.text).not.toContain(TOLD);
    }
    expect(app.store.doubt).not.toHaveBeenCalled();
    expect(app.alert).not.toHaveBeenCalled();
  });

  it('keeps its place among the marks of the phone, and never a time from before check-in opened', async () => {
    const now = new Date(START.getTime() + HOUR);
    const app = await setup({ event: LEFT, now });
    const sentAt = now.getTime();
    const waited = (minutes: number, seq: string) =>
      notSure(app, ANA, {
        t: String(sentAt - minutes * 60_000),
        now: String(sentAt),
        s: seq,
      });
    await waited(10, '8');
    expect(app.store.doubt).toHaveBeenLastCalledWith(
      expect.objectContaining({ sent: { client: app.marker, seq: 8 } }),
    );
    const [kept] = vi.mocked(app.store.doubt).mock.lastCall ?? [];
    expect(Math.abs((kept?.at.getTime() ?? 0) - sentAt + 600_000)).toBeLessThan(
      5_000,
    );
    // Two hours before the start: as if made when it arrived.
    await waited(180, '9');
    const [late] = vi.mocked(app.store.doubt).mock.lastCall ?? [];
    expect(late?.sent?.seq).toBe(9);
    expect(Math.abs((late?.at.getTime() ?? 0) - sentAt)).toBeLessThan(5_000);
  });

  it('503, so the phone asks again, when nobody can say who has left the list', async () => {
    const app = await setup({ event: LEFT, photosDown: true });
    expect((await notSure(app)).status).toBe(503);
    expect(app.alert).not.toHaveBeenCalled();
  });

  it("when a co-host's match stands and this phone's later answer was refused", async () => {
    const app = await setup({
      seed: { marks: [markOf('Ana', 'matched', COHOST_ID)] },
    });
    vi.mocked(app.store.mark).mockImplementationOnce(async () => {
      app.doubts.add(`${ANA}:${HOST_ID}`);
      return app.marks.get(ANA) ?? null;
    });
    expect((await notSure(app)).status).toBe(204);
    expect(app.alert).toHaveBeenCalledTimes(1);
    expect(app.marks.get(ANA)?.answer).toBe('matched');
  });

  it('says it has not gone yet when Discord does not take it, or takes long', async () => {
    const down = await setup({ event: LEFT, alert: async () => false });
    const res = await notSure(down);
    expect(res.text).toContain(LATER);
    expect(res.text).not.toContain(TOLD);
    expect(res.headers['x-checkin-told']).toBe('later');

    const slow = await setup({
      event: LEFT,
      alert: () => new Promise<never>(() => undefined),
    });
    const began = Date.now();
    const late = await notSure(slow);
    expect(late.headers['x-checkin-told']).toBe('later');
    // Before the phone gives up on it, which it does after ten seconds.
    expect(Date.now() - began).toBeLessThan(8_000);
  }, 15_000);
});

describe('the same note form sent twice', () => {
  /** Discord takes its time. */
  const slow = async () => {
    await sleep(300);
    return true;
  };
  const once = 'abcdefgh1234';

  it('is one note, and both answers lead to it', async () => {
    const app = await setup({ alert: slow });
    const send = () => app.post(`${PAGE}/note`, { kind: 'not-on-list', once });
    const both = await Promise.all([send(), send()]);
    both.forEach((res) =>
      expect(res.headers.location).toBe(
        '/host/events/900/checkin?noted=1&note=1#ci-note',
      ),
    );
    expect(app.alert).toHaveBeenCalledTimes(1);
    // The next page's form is another person.
    await app.post(`${PAGE}/note`, {
      kind: 'not-on-list',
      once: 'other-form1',
    });
    expect(app.alert).toHaveBeenCalledTimes(2);
  });

  it('added words too; other words from the same form are not the same', async () => {
    const app = await setup({ alert: slow });
    await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    const add = (text: string) =>
      app.post(`${PAGE}/note`, {
        kind: 'not-on-list',
        add: '1',
        note: '1',
        once,
        text,
      });
    const both = await Promise.all([add('red jacket'), add('red jacket')]);
    both.forEach((res) =>
      expect(res.headers.location).toBe(
        '/host/events/900/checkin?noted=added&note=1#ci-note',
      ),
    );
    expect(app.alert).toHaveBeenCalledTimes(2);
    await add('and a green scarf');
    expect(app.alert).toHaveBeenCalledTimes(3);
    // The store gets a value of the form, never the words.
    const kept = vi.mocked(app.store.claimNote).mock.calls.map(([c]) => c.once);
    expect(kept.join(' ')).not.toMatch(/red|jacket|abcdefgh/);
  });

  it('when the first does not go, the second says so too', async () => {
    const app = await setup({
      alert: async () => {
        await sleep(300);
        return false;
      },
    });
    const send = () => app.post(`${PAGE}/note`, { kind: 'not-on-list', once });
    const both = await Promise.all([send(), send()]);
    both.forEach((res) =>
      expect(res.headers.location).toBe(
        '/host/events/900/checkin?noted=failed&note=1#ci-note',
      ),
    );
    expect(app.alert).toHaveBeenCalledTimes(1);
  });

  it('every page gives its forms a new value', async () => {
    const app = await setup();
    const value = async () =>
      /name="once" value="([^"]+)"/.exec((await app.get(PAGE)).text)?.[1];
    const first = await value();
    expect(first).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(await value()).not.toBe(first);
  });
});

describe('a note about somebody not on the list, when Discord is slow', () => {
  /** Discord answers only when the test says what. */
  const held = () => {
    const answers: ((ok: boolean) => void)[] = [];
    return {
      answers,
      alert: () =>
        new Promise<boolean>((resolve) => {
          answers.push(resolve);
        }),
    };
  };
  const report = { kind: 'not-on-list', once: 'abcdefgh1234' };
  const ON_ITS_WAY =
    'Thanks. The note about person 1 is on its way to leadership.';
  const NOT_SENT = 'The note was not sent. Please try again.';
  /** The page without its script, which holds some of the same words. */
  const words = async (app: Awaited<ReturnType<typeof setup>>, query = '') =>
    squash(
      (await app.get(`${PAGE}${query}`)).text.replace(
        /<script[\s\S]*?<\/script>/g,
        '',
      ),
    );

  it('answers after about five seconds, on its way; never told once it failed', async () => {
    const { answers, alert } = held();
    const app = await setup({ alert });
    const began = Date.now();
    const both = await Promise.all([
      app.post(`${PAGE}/note`, report),
      app.post(`${PAGE}/note`, report),
    ]);
    expect(Date.now() - began).toBeLessThan(8_000);
    both.forEach((res) =>
      expect(res.headers.location).toBe(
        '/host/events/900/checkin?noted=1&note=1#ci-note',
      ),
    );
    expect(app.alert).toHaveBeenCalledTimes(1);
    expect(await words(app, '?noted=1&note=1')).toContain(ON_ITS_WAY);
    // Back to the page from before: it shows the note under way too.
    expect(await words(app)).toContain(ON_ITS_WAY);

    answers[0](false);
    await sleep(50);
    for (const query of ['?noted=1&note=1', '']) {
      // eslint-disable-next-line no-await-in-loop
      const page = await words(app, query);
      expect(page).toContain(NOT_SENT);
      expect(page).not.toContain('Leadership has been told');
      // Sent again, the person keeps their number.
      expect(page).toContain('<input type="hidden" name="note" value="1"');
    }
    const again = app.post(`${PAGE}/note`, {
      kind: 'not-on-list',
      note: '1',
      once: 'zyxwvuts9876',
    });
    const [res] = await Promise.all([
      again,
      sleep(200).then(() => answers[1](true)),
    ]);
    expect(res.headers.location).toBe(
      '/host/events/900/checkin?noted=1&note=2#ci-note',
    );
    expect(app.alert.mock.calls.map(([entry]) => entry.title)).toEqual([
      'Check-in: person 1 is not on the list',
      'Check-in: person 1 is not on the list',
    ]);
    expect(await words(app, '?noted=1&note=2')).toContain(
      'Thanks. Leadership has been told about person 1.',
    );
    // The first note's old address claims nothing about it any more.
    const old = await words(app, '?noted=1&note=1');
    expect(old).not.toContain('Leadership has been told');
    expect(old).not.toContain(NOT_SENT);
  }, 15_000);

  it("a co-host's page says nothing about it", async () => {
    const app = await setup({ alert: async () => false });
    await app.post(`${PAGE}/note`, report);
    app.store.notesOf = vi.fn(async () => [
      {
        id: '1',
        kind: 'not-on-list' as const,
        memberId: null,
        person: 1,
        by: COHOST_ID,
        failed: true as const,
      },
    ]);
    expect(await words(app)).not.toContain(NOT_SENT);
  });
});

describe('a note that Discord did not take', () => {
  const down = async () => false;

  it('"someone is not on the list": the host is told, the note is not counted, and it can be sent again', async () => {
    let posts = 0;
    const app = await setup({
      alert: async () => {
        posts += 1;
        return posts > 1;
      },
    });
    const first = await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    expect(first.headers.location).toBe(
      '/host/events/900/checkin?noted=failed&note=1#ci-note',
    );
    expect(app.notes).toEqual([]);
    const page = await app.get(`${PAGE}?noted=failed&note=1`);
    expect(squash(page.text)).toContain(
      'The note was not sent. Please try again.',
    );
    expect(squash(page.text)).not.toContain('Leadership has been told');
    expect(page.text).toContain('Someone is here who is not on the list');
    // The form knows which one it was, so the person keeps their number.
    expect(page.text).toContain('<input type="hidden" name="note" value="1"');
    // Again: it goes.
    const second = await app.post(`${PAGE}/note`, {
      kind: 'not-on-list',
      note: '1',
    });
    expect(app.alert.mock.calls.map(([entry]) => entry.title)).toEqual([
      'Check-in: person 1 is not on the list',
      'Check-in: person 1 is not on the list',
    ]);
    expect(second.headers.location).toBe(
      '/host/events/900/checkin?noted=1&note=2#ci-note',
    );
    expect(app.notes.map((n) => n.kind)).toEqual(['not-on-list']);
  });

  it.each([
    ['a host', HOST, 'host', HOST_ID],
    ['leadership', LEADER, 'leadership', '8001'],
  ] as const)(
    'every kind of note from %s has its links, also when it is sent again',
    async (_who, who, via, sentBy) => {
      let up = false;
      const app = await setup({
        who,
        isLeadership: true,
        alert: async () => up,
      });
      const twice = async (path: string, body: Record<string, string>) => {
        up = false;
        await app.post(path, body);
        up = true;
        await app.post(path, body);
      };
      await twice(`${PAGE}/note`, { kind: 'not-on-list' });
      const note = app.notes[0].id;
      await twice(`${PAGE}/note`, {
        kind: 'not-on-list',
        add: '1',
        note,
        text: 'red jacket',
      });
      await app.post(`${PAGE}/note`, { kind: 'pass-on', memberId: ANA });
      up = false;
      await app.post(`${PAGE}/mark`, { memberId: ANA, answer: 'not-sure' });
      up = true;
      await app.post(`${PAGE}/note`, { kind: 'not-sure', memberId: ANA });
      const about = [undefined, undefined, undefined, undefined, ANA, ANA, ANA];
      expect(app.alert).toHaveBeenCalledTimes(about.length);
      about.forEach((memberId, n) => {
        const { fields } = entryOf(app, n);
        expect(fields?.at(-1)).toEqual({
          name: 'Open',
          value: checkinNoteLinks({ eventId: EVENT_ID, memberId, sentBy, via }),
        });
        expect(fields?.map((f) => f.name)).toContain(
          via === 'host' ? 'Host' : 'Sent by leadership',
        );
      });
    },
  );

  it('a thrown post is the same as a refused one, and five failures use up none of the five', async () => {
    const app = await setup({
      alert: async () => {
        throw new Error('Discord down');
      },
    });
    for (let n = 0; n < 7; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
      expect(res.headers.location).toBe(
        `/host/events/900/checkin?noted=failed&note=${n + 1}#ci-note`,
      );
    }
    expect(app.notes).toEqual([]);
  });

  it('added words that did not go are not counted as one of the three', async () => {
    let fail = false;
    const app = await setup({ alert: async () => !fail });
    await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
    fail = true;
    const res = await app.post(`${PAGE}/note`, {
      kind: 'not-on-list',
      add: '1',
      note: '1',
      text: 'red jacket',
    });
    expect(res.headers.location).toBe(
      '/host/events/900/checkin?noted=add-failed&note=1#ci-note',
    );
    expect(app.notes.map((n) => n.kind)).toEqual(['not-on-list']);
    // The field is there again for the words.
    const page = squash(
      (await app.get(`${PAGE}?noted=add-failed&note=1`)).text,
    );
    expect(page).toContain('The note was not sent. Please try again.');
    expect(page).toContain('name="text"');
  });

  it('"something to pass on": told at that person, and the link is offered again', async () => {
    const riya = idOf('Riya');
    const app = await setup({ alert: down });
    const res = await app.post(`${PAGE}/note`, {
      kind: 'pass-on',
      memberId: riya,
    });
    expect(res.headers.location).toBe(
      `/host/events/900/checkin?noted=failed&about=${riya}#p-${riya}`,
    );
    expect(app.notes).toEqual([]);
    const page = squash(
      (await app.get(`${PAGE}?noted=failed&about=${riya}`)).text,
    );
    expect(page).toContain('The note was not sent. Please try again.');
    expect(page).toContain('Something to pass on? Tell leadership');
    expect(page).not.toContain('Leadership has been told');
  });

  it('"not sure": the mark stands, the row says the note did not go, and it can be sent again', async () => {
    const kai = idOf('Kai');
    let fail = true;
    const app = await setup({ alert: async () => !fail });
    const mark = await app.post(`${PAGE}/mark`, {
      memberId: kai,
      answer: 'not-sure',
    });
    expect(mark.status).toBe(303);
    expect(app.marks.get(kai)?.answer).toBe('not-sure');
    expect(app.notes).toEqual([]);
    const before = squash(
      // The page script holds the same words.
      (await app.get(PAGE)).text.replace(/<script[\s\S]*?<\/script>/g, ''),
    );
    expect(before).toContain(
      'Checked in. The note to leadership has not gone yet. This site keeps trying.',
    );
    expect(before).not.toContain('Leadership knows you were not sure');
    expect(before).toContain(
      'aria-label="Send the note to leadership about Sample Kai again"',
    );
    // Still down: said at that person.
    const still = await app.post(`${PAGE}/note`, {
      kind: 'not-sure',
      memberId: kai,
    });
    expect(still.headers.location).toBe(
      `/host/events/900/checkin?noted=failed&about=${kai}#p-${kai}`,
    );
    fail = false;
    const again = await app.post(`${PAGE}/note`, {
      kind: 'not-sure',
      memberId: kai,
    });
    expect(again.headers.location).toBe(`/host/events/900/checkin#p-${kai}`);
    expect(app.notes).toEqual([
      {
        id: expect.any(String) as string,
        kind: 'not-sure',
        memberId: kai,
        sentBy: HOST_ID,
      },
    ]);
    const after = squash((await app.get(PAGE)).text);
    expect(after).toContain('Leadership knows you were not sure');
    expect(after).not.toContain('was not sent');
    // Once it has gone, asking again sends nothing more.
    await app.post(`${PAGE}/note`, { kind: 'not-sure', memberId: kai });
    expect(app.notes).toHaveLength(1);
  });

  it('the "not sure" note cannot be sent about someone who was not marked that way', async () => {
    const app = await setup({ seed: { marks: [markOf('Bao', 'here')] } });
    for (const memberId of [BAO, ANA, '7777', '']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/note`, {
        kind: 'not-sure',
        memberId,
      });
      expect(res.status).toBe(400);
    }
    expect(app.alert).not.toHaveBeenCalled();
  });
});

describe('Finish, checked again where it is saved', () => {
  it('400 and not finished when someone was unmarked between the page and the save', async () => {
    const app = await setup({ seed: { marks: ALL_MARKS }, now: AFTER });
    // An Undo lands after the list was read and before Finish is saved.
    vi.mocked(app.store.marksOf).mockImplementationOnce(async () => {
      const read = [...app.marks.values()];
      app.marks.delete(BAO);
      return read;
    });
    const res = await app.post(`${PAGE}/finish`);
    expect(res.status).toBe(400);
    expect(squash(res.text)).toContain(
      'Check-in can be finished once everyone is marked.',
    );
    expect(app.isFinished()).toBe(false);
    expect(vi.mocked(app.store.finish).mock.calls[0][3]).toContain(BAO);
  });

  it('an Undo that the store refuses as finished is a 400, never a 503', async () => {
    const app = await setup({ seed: { marks: ALL_MARKS }, now: AFTER });
    vi.mocked(app.store.mark).mockRejectedValueOnce(new CheckinFinishedError());
    const res = await app.post(`${PAGE}/mark`, { memberId: BAO, answer: '' });
    expect(res.status).toBe(400);
    expect(squash(res.text)).toContain('A mark cannot be removed now.');
  });

  it('a host on the list finishes without their own mark, which stays for someone else to give', async () => {
    const app = await setup({
      event: sampleEvent({ hostsGoing: true }),
      seed: {
        marks: [
          ...ALL_MARKS,
          { ...markOf('Bao', 'here'), memberId: COHOST_ID },
        ],
      },
      now: AFTER,
    });
    const page = squash((await app.get(PAGE)).text);
    expect(page).toContain(
      'Everyone you can mark is marked. You are not marked yourself: a co-host or leadership can do that, before or after you finish.',
    );
    expect(page).toContain(
      'This is you. You cannot mark yourself: a co-host or leadership can.',
    );
    const res = await app.post(`${PAGE}/finish`);
    expect(res.status).toBe(303);
    expect(app.isFinished()).toBe(true);
    const expected = vi.mocked(app.store.finish).mock.calls[0][3];
    expect(expected).not.toContain(HOST_ID);
    expect(expected).toHaveLength(ALL_MARKS.length + 1);
    // Still not counted as here or as a no-show.
    expect(app.marks.has(HOST_ID)).toBe(false);
  });
});

describe('the host is counted as here when they open check-in', () => {
  const event = sampleEvent({ hostsGoing: true });
  const OWN =
    'This is you. You were counted as here when you opened check-in. A co-host or leadership can change it.';

  it('on the first opening, and the page they get says so', async () => {
    const app = await setup({ event });
    const text = squash((await app.get(PAGE)).text);
    expect(text).toContain(OWN);
    expect(text).toContain('<b>1 of 14</b> marked');
    expect(app.store.countHereOnOpening).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      memberId: HOST_ID,
      at: START,
    });
    expect([...app.marks.keys()]).toEqual([HOST_ID]);
    // Opening it again writes nothing more.
    expect(squash((await app.get(PAGE)).text)).toContain(OWN);
    expect(app.store.countHereOnOpening).toHaveBeenCalledTimes(1);
    // Never through the way a person marks someone.
    expect(app.store.mark).not.toHaveBeenCalled();
  });

  it('a co-host the same way, for themself only', async () => {
    const app = await setup({ who: COHOST, event });
    await app.get(PAGE);
    expect([...app.marks.keys()]).toEqual([COHOST_ID]);
  });

  it('two tabs at once: both say so, one mark', async () => {
    const app = await setup({ event });
    const pages = await Promise.all([app.get(PAGE), app.get(PAGE)]);
    pages.forEach((res) => expect(squash(res.text)).toContain(OWN));
    expect(app.marks.size).toBe(1);
  });

  it('they still cannot change it themself; a co-host can, and it stays changed', async () => {
    const app = await setup({ event });
    await app.get(PAGE);
    const own = await app.post(`${PAGE}/mark`, {
      memberId: HOST_ID,
      answer: '',
    });
    expect(own.status).toBe(400);
    // A co-host takes the mark away; the host opens the page again.
    await app.store.mark({
      eventId: EVENT_ID,
      memberId: HOST_ID,
      answer: null,
      markedBy: COHOST_ID,
    });
    const text = squash((await app.get(PAGE)).text);
    expect(app.marks.size).toBe(0);
    expect(text).toContain('This is you. You cannot mark yourself');
  });

  it('never leadership who is only looking, though on the going list', async () => {
    const leader = hostAs(BAO, ['leadership']);
    const app = await setup({ who: leader, isLeadership: true, event });
    expect((await app.get(PAGE)).status).toBe(200);
    expect(app.store.countHereOnOpening).not.toHaveBeenCalled();
  });

  it('leadership hosting their first event is its host: counted, and not told otherwise', async () => {
    const app = await setup({
      who: {
        ...MEMBER,
        meetupMemberId: HOST_ID,
        staffRoles: ['leadership'],
      },
      isLeadership: true,
      event,
    });
    expect(app.role).toBe('member');
    const text = squash((await app.get(PAGE)).text);
    expect(text).toContain(OWN);
    expect(text).not.toContain('You are not a host of this event.');
  });

  it('not before check-in opens, not from the end on, not once finished, not when they are not on the list', async () => {
    const cases: Parameters<typeof setup>[0][] = [
      { event, now: new Date(START.getTime() - HOUR - 1) },
      { event, now: END },
      { event, now: new Date(END.getTime() + 2 * DAY) },
      { event, now: new Date(END.getTime() + 8 * DAY) },
      { event, seed: { finished: true } },
      { event: sampleEvent() },
    ];
    for (const options of cases) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup(options);
      // eslint-disable-next-line no-await-in-loop
      expect((await app.get(PAGE)).status).toBe(200);
      expect(app.store.countHereOnOpening).not.toHaveBeenCalled();
      expect(app.marks.size).toBe(0);
    }
  });

  it('nothing is written with the flag Off, or for a cancelled event', async () => {
    const off = await setup({ event, enabled: false });
    expect((await off.get(PAGE)).status).toBe(404);
    expect(off.store.countHereOnOpening).not.toHaveBeenCalled();
    const cancelled = await setup({ event: { ...event, cancelled: true } });
    expect((await cancelled.get(PAGE)).status).toBe(404);
    expect(cancelled.store.countHereOnOpening).not.toHaveBeenCalled();
  });

  it('a HEAD request, or a page the browser fetched ahead, writes nothing', async () => {
    const app = await setup({ event });
    expect((await app.head(PAGE)).status).toBe(200);
    for (const [name, value] of [
      ['Sec-Purpose', 'prefetch'],
      ['Sec-Purpose', 'prefetch;prerender'],
      ['Purpose', 'prefetch'],
      ['X-Moz', 'prefetch'],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await app.get(PAGE).set(name, value);
    }
    expect(app.store.countHereOnOpening).not.toHaveBeenCalled();
    // A photo or an action is not opening the page.
    await app.get(`${PAGE}/photo/${ANA}`);
    await app.post(`${PAGE}/mark`, { memberId: BAO, answer: 'here' });
    expect(app.store.countHereOnOpening).not.toHaveBeenCalled();
  });

  it('a write that fails leaves the page as it was, and the next opening tries again', async () => {
    const app = await setup({ event });
    vi.mocked(app.store.countHereOnOpening).mockRejectedValueOnce(
      new Error('store down'),
    );
    const res = await app.get(PAGE);
    expect(res.status).toBe(200);
    expect(squash(res.text)).toContain('<b>0 of 14</b> marked');
    expect(squash(res.text)).toContain('You cannot mark yourself');
    expect(squash((await app.get(PAGE)).text)).toContain(OWN);
  });

  it('a list that cannot be read again after the write still shows the page', async () => {
    const app = await setup({ event });
    vi.mocked(app.store.marksOf)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('store down'));
    const res = await app.get(PAGE);
    expect(res.status).toBe(200);
    expect(squash(res.text)).toContain('<b>0 of 14</b> marked');
  });
});

describe('marking a large event in a minute', () => {
  it('60 marks and their corrections in a minute are not refused; other actions keep the general limit', async () => {
    const app = await setup();
    const statuses: number[] = [];
    for (let n = 0; n < 120; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(
        `${PAGE}/mark`,
        { memberId: BAO, answer: n % 2 ? 'here' : 'no-show' },
        { json: true },
      );
      statuses.push(res.status);
    }
    expect(new Set(statuses)).toEqual(new Set([204]));
    // The marks did not use up the notes' budget, which is still thirty.
    const notes: number[] = [];
    for (let n = 0; n < 32; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/note`, { kind: 'not-on-list' });
      notes.push(res.status);
    }
    expect(notes.filter((status) => status === 303)).toHaveLength(30);
    expect(notes.slice(30)).toEqual([429, 429]);
  });

  it('the mark budget is per event and per person, and it has an end', async () => {
    const app = await setup();
    const send = (event: string) =>
      app.post(
        `/events/${event}/checkin/mark`,
        { memberId: BAO, answer: 'here' },
        { json: true },
      );
    const statuses: number[] = [];
    for (let n = 0; n < 242; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await send(EVENT_ID)).status);
    }
    expect(statuses.slice(0, 240).every((status) => status === 204)).toBe(true);
    expect(statuses.slice(240)).toEqual([429, 429]);
    // Another event has its own count.
    expect((await send('901')).status).toBe(204);
  });

  it('with the flag Off a mark is counted like any other action: thirty, as an unknown path', async () => {
    for (const gate of [false, 'absent'] as const) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ enabled: false, gate });
      const marks: number[] = [];
      const unknown: number[] = [];
      for (let n = 0; n < 16; n += 1) {
        // eslint-disable-next-line no-await-in-loop
        const res = await app.post(`${PAGE}/mark`, {
          memberId: BAO,
          answer: 'here',
        });
        marks.push(res.status);
        // eslint-disable-next-line no-await-in-loop
        unknown.push((await app.post('/no-such-page', {})).status);
      }
      // One budget between them: 30 answers, then 429 for both.
      expect(marks.slice(0, 15)).toEqual(unknown.slice(0, 15));
      expect(new Set(marks.slice(0, 15))).toEqual(new Set([404]));
      expect([marks[15], unknown[15]]).toEqual([429, 429]);
    }
  });
});

describe('leadership who never hosted', () => {
  const ALL_MARKED = PEOPLE.map((name) => markOf(name, 'here'));
  const every = async (extra: Parameters<typeof setup>[0]) => {
    const app = await setup({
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
  };

  it('opens any check-in, with the badge, the flag and the live Discord check', async () => {
    const { out, app } = await every({
      who: LEADER_NEVER_HOSTED,
      isLeadership: true,
    });
    expect(app.role).toBe('member');
    expect(out).toEqual([200, 200, 303, 303, 303, 403]);
    expect(app.isLeadership).toHaveBeenCalledWith(DISCORD_USER.id);
    expect(app.store.mark).toHaveBeenCalledWith(
      expect.objectContaining({ markedBy: '8002', memberId: BAO }),
    );
    expect(squash((await app.get(PAGE)).text)).toContain(
      'You are not a host of this event. You can see and change its check-in as leadership.',
    );
  });

  it('the badge alone opens nothing: Discord must say so now', async () => {
    for (const isLeadership of [false, new Error('Discord down')]) {
      // eslint-disable-next-line no-await-in-loop
      const { out, app } = await every({
        who: LEADER_NEVER_HOSTED,
        isLeadership,
      });
      expect(out).toEqual([
        404,
        404,
        isLeadership instanceof Error ? 503 : 404,
        404,
        404,
        404,
      ]);
      expect(app.store.marksOf).not.toHaveBeenCalled();
      expect(app.store.mark).not.toHaveBeenCalled();
      expect(app.thumb).not.toHaveBeenCalled();
    }
  });

  it('every other host path is still refused, exactly as for a member without the badge', async () => {
    const leader = await setup({
      who: LEADER_NEVER_HOSTED,
      isLeadership: true,
    });
    const member = await setup({ who: MEMBER });
    for (const path of [
      '/events/900',
      '/events/900/',
      '/events/900/checkin/',
      '/events/900/checkin/other',
      '/events/900/checkin/photo',
      '/events/900/checkin/photo/abc',
      '/events/900/checkin/photo/1001/more',
      '/events/900/checkin/mark/more',
      '/events/0900/checkin',
      '/events/abc/checkin',
      '/events/900/CHECKIN',
      '/events/900/fee',
      '/hosting',
      '/requests',
      '/calendar',
      '/leaderboard',
      '/no-such-page',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const [a, b] = await Promise.all([leader.get(path), member.get(path)]);
      expect(a.status, path).toBe(403);
      expect(stable(a.text), path).toBe(stable(b.text));
      // eslint-disable-next-line no-await-in-loop
      const [c, d] = await Promise.all([
        leader.post(path, {}),
        member.post(path, {}),
      ]);
      expect(c.status, path).toBe(403);
      expect(stable(c.text), path).toBe(stable(d.text));
    }
    expect(leader.event).not.toHaveBeenCalled();
    // Their own pages are what they were.
    expect((await leader.get('/')).status).toBe((await member.get('/')).status);
  });

  it('with the flag Off they are answered exactly as today: 403 everywhere, nothing read', async () => {
    for (const gate of [false, 'absent'] as const) {
      // eslint-disable-next-line no-await-in-loop
      const { out, app } = await every({
        who: LEADER_NEVER_HOSTED,
        isLeadership: true,
        enabled: false,
        gate,
      });
      // eslint-disable-next-line no-await-in-loop
      const member = await every({ who: MEMBER, enabled: false, gate });
      expect(out).toEqual([403, 403, 403, 403, 403, 403]);
      expect(out).toEqual(member.out);
      // eslint-disable-next-line no-await-in-loop
      const [a, b] = await Promise.all([app.get(PAGE), member.app.get(PAGE)]);
      expect(stable(a.text)).toBe(stable(b.text));
      expect(app.enabled).not.toHaveBeenCalled();
      expect(app.event).not.toHaveBeenCalled();
      expect(app.isLeadership).not.toHaveBeenCalled();
    }
  });

  it('a member without the badge is refused as before with the flag on, and a failing flag read is Off', async () => {
    const plain = await every({ who: MEMBER, isLeadership: true });
    expect(plain.out).toEqual([403, 403, 403, 403, 403, 403]);
    expect(plain.app.store.marksOf).not.toHaveBeenCalled();
    const app = await setup({
      who: LEADER_NEVER_HOSTED,
      isLeadership: true,
    });
    app.gate.mockRejectedValue(new Error('flags down'));
    expect((await app.get(PAGE)).status).toBe(403);
  });

  it('an attendee is never let through, whatever the flag says', async () => {
    const { out, app } = await every({ who: 'attendee', isLeadership: true });
    expect(out).toEqual([403, 403, 403, 403, 403, 403]);
    expect(app.event).not.toHaveBeenCalled();
  });
});

describe('someone hosting for the first time', () => {
  // Signed in as a member: they have never hosted before this event.
  const FIRST = { ...MEMBER, meetupMemberId: HOST_ID } as HostResolution;
  const FIRST_COHOST = {
    ...MEMBER,
    meetupMemberId: COHOST_ID,
  } as HostResolution;
  const ALL_MARKED = PEOPLE.map((name) => markOf(name, 'here'));

  it('the host and a co-host open check-in for that event and do everything there', async () => {
    for (const who of [FIRST, FIRST_COHOST]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ who, seed: { marks: ALL_MARKED }, now: AFTER });
      expect(app.role).toBe('member');
      const out: number[] = [];
      for (const path of GETS) {
        // eslint-disable-next-line no-await-in-loop
        out.push((await app.get(path)).status);
      }
      for (const [path, body] of POSTS) {
        // eslint-disable-next-line no-await-in-loop
        out.push((await app.post(path, body)).status);
      }
      expect(out).toEqual([200, 200, 303, 303, 303, 409]);
      // Never asked about leadership, nor told they are looking in as it.
      expect(app.isLeadership).not.toHaveBeenCalled();
      // eslint-disable-next-line no-await-in-loop
      expect((await app.get(PAGE)).text).not.toContain('as leadership');
    }
  });

  it('they are counted as here when they open it', async () => {
    const app = await setup({
      who: FIRST,
      event: sampleEvent({ hostsGoing: true }),
    });
    await app.get(PAGE);
    expect([...app.marks.keys()]).toEqual([HOST_ID]);
  });

  it("another event, an unknown one, a cancelled one and a member who hosts nothing: the same 403 as any host page's", async () => {
    const theirs = await setup({ who: FIRST });
    const today = stable((await theirs.get('/events/900/fee')).text);
    const cases: Parameters<typeof setup>[0][] = [
      { who: MEMBER },
      { who: FIRST, event: new EventNotFoundError() },
      { who: FIRST, event: { ...sampleEvent(), cancelled: true } },
      { who: FIRST, event: { ...sampleEvent(), hostIds: [COHOST_ID] } },
      { who: FIRST, enabled: false },
      // The gate says yes and the routes' own look at the flag says no.
      { who: FIRST, enabled: false, gate: true },
    ];
    for (const options of cases) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup(options);
      for (const path of GETS) {
        // eslint-disable-next-line no-await-in-loop
        const res = await app.get(path);
        expect(res.status).toBe(403);
        expect(stable(res.text)).toBe(today);
      }
      for (const [path, body] of POSTS) {
        // eslint-disable-next-line no-await-in-loop
        const res = await app.post(path, body);
        expect(res.status).toBe(403);
        expect(stable(res.text)).toBe(today);
      }
      expect(app.store.marksOf).not.toHaveBeenCalled();
    }
  });

  it('a member who asks about many events is still only ever told 403, and the reads stop', async () => {
    const app = await setup({ who: MEMBER });
    const statuses = new Set<number>();
    for (let n = 0; n < 25; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.add((await app.get(`/events/${900 + n}/checkin`)).status);
    }
    expect([...statuses]).toEqual([403]);
    expect(app.event).toHaveBeenCalledTimes(10);
  });

  it('503, not "you may not", when Meetup cannot say who hosts', async () => {
    const app = await setup({ who: FIRST, event: new Error('Meetup down') });
    expect((await app.get(PAGE)).status).toBe(503);
    const mark = await app.post(`${PAGE}/mark`, {
      memberId: BAO,
      answer: 'here',
    });
    expect(mark.status).toBe(503);
  });

  it('no other host page opens for them: every path answers as it does for any member', async () => {
    const first = await setup({ who: FIRST });
    const member = await setup({ who: MEMBER, enabled: false });
    expect((await first.get(PAGE)).status).toBe(200);
    for (const path of [
      '/events/900',
      '/events/900/',
      '/events/900/checkin/',
      '/events/900/checkin/other',
      '/events/900/checkin/photo',
      '/events/900/checkin/photo/abc',
      '/events/900/checkin/mark/more',
      '/events/0900/checkin',
      '/events/900/CHECKIN',
      '/events/900/fee',
      '/hosting',
      '/requests',
      '/calendar',
      '/leaderboard',
      '/no-such-page',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const [a, b] = await Promise.all([first.get(path), member.get(path)]);
      expect(a.status, path).toBe(403);
      expect(stable(a.text), path).toBe(stable(b.text));
      // eslint-disable-next-line no-await-in-loop
      const [c, d] = await Promise.all([
        first.post(path, {}),
        member.post(path, {}),
      ]);
      expect(c.status, path).toBe(403);
      expect(stable(c.text), path).toBe(stable(d.text));
    }
    const [home, theirs] = await Promise.all([first.get('/'), member.get('/')]);
    expect(home.status).toBe(theirs.status);
  });
});

describe('access rules that nothing else would miss', () => {
  it('at the Leadership stage a leader opens check-in and a plain member does not', async () => {
    const service = featureService(async () => ({
      get: async (key) => ({
        key,
        stage: 'leadership',
        percent: 0,
        version: 1,
        changedBy: null,
        changedAt: null,
      }),
      isTester: async () => false,
    }));
    const decide: typeof service.decide = (key, who) =>
      service.decide(key, who);
    const leader = await setup({ who: LEADER, decide, isLeadership: true });
    expect((await leader.get(PAGE)).status).toBe(200);
    const host = await setup({ who: hostAs(HOST_ID), decide });
    expect((await host.get(PAGE)).status).toBe(404);
  });

  it('a first-time host over the page limit is told to wait (429), not refused (403)', async () => {
    const app = await setup({
      who: { ...MEMBER, meetupMemberId: HOST_ID },
    });
    const statuses: number[] = [];
    for (let n = 0; n < 61; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await app.get(PAGE)).status);
    }
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });
});

describe('an answer the host has not seen', () => {
  const NOW = new Date(START.getTime() + 30 * 60_000);
  const seed = { marks: [markOf('Bao', 'no-show', COHOST_ID)] };
  const body = (answer: string, seen?: string) => ({
    memberId: BAO,
    answer,
    ...(seen === undefined ? {} : { seen }),
  });

  it('409 for a mark, a change and an Undo from an old page; the stored answer stands and is shown', async () => {
    for (const sent of [
      body('here', ''),
      body('here', 'matched'),
      body('', 'here'),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ now: NOW, seed });
      // eslint-disable-next-line no-await-in-loop
      const res = await app.post(`${PAGE}/mark`, sent);
      expect(res.status).toBe(409);
      expect(squash(res.text)).toContain(
        'Sample Bao is marked as a no-show. That changed after your page was loaded, so your answer was not saved.',
      );
      expect(res.text).toContain(`href="/host/events/900/checkin#p-${BAO}"`);
      expect(app.marks.get(BAO)?.answer).toBe('no-show');
    }
    const gone = await setup({ now: NOW });
    const res = await gone.post(`${PAGE}/mark`, body('no-show', 'here'));
    expect(res.status).toBe(409);
    expect(squash(res.text)).toContain('Sample Bao is not marked any more.');
  });

  it('taken when the page showed what is stored, gives the stored answer itself, or does not say', async () => {
    for (const sent of [
      body('here', 'no-show'),
      body('no-show', ''),
      body('here'),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const app = await setup({ now: NOW, seed });
      // eslint-disable-next-line no-await-in-loop
      expect((await app.post(`${PAGE}/mark`, sent)).status).toBe(303);
    }
  });

  it('409 for something that is not an answer', async () => {
    const app = await setup({ now: NOW, seed });
    expect((await app.post(`${PAGE}/mark`, body('here', 'x'))).status).toBe(
      409,
    );
    expect(app.store.mark).not.toHaveBeenCalled();
  });
});

describe("a phone's clock put back while a mark waits", () => {
  const NOW = new Date(START.getTime() + 30 * 60_000);
  const T = 1_800_000_000_000;
  const send = async (back: number) => {
    const app = await setup({ now: NOW });
    const res = await app.post(
      `${PAGE}/mark`,
      { memberId: BAO, answer: 'here', t: String(T), now: String(T - back) },
      { json: true },
    );
    return { status: res.status, app };
  };

  it('the very answer that is stored is taken all the same, as no newer than the stored one', async () => {
    const stored = markOf('Bao', 'here', COHOST_ID);
    const post = async (
      mark: typeof stored,
      answer: string,
      over: Record<string, string>,
    ) => {
      const app = await setup({ now: NOW, seed: { marks: [mark] } });
      const res = await app.post(
        `${PAGE}/mark`,
        { memberId: BAO, answer, seen: '', t: String(T), ...over },
        { json: true },
      );
      return { status: res.status, app };
    };
    const back = { now: String(T - 1_200_000) };
    const early = { now: String(T + 86_400_000) };
    for (const over of [back, early]) {
      // eslint-disable-next-line no-await-in-loop
      const { status, app } = await post(stored, 'here', over);
      expect(status).toBe(204);
      const call = vi.mocked(app.store.mark).mock.calls[0][0];
      expect(call.at).toEqual(stored.markedAt);
      expect(call.queued).toBe(true);
      // Another answer is still refused, and so is no time at all.
      // eslint-disable-next-line no-await-in-loop
      expect((await post(stored, 'no-show', over)).status).toBe(409);
    }
    expect((await post(stored, 'here', { now: 'x' })).status).toBe(409);
    // Nobody gave an automatic one.
    expect(
      (await post({ ...stored, automatic: true }, 'here', back)).status,
    ).toBe(409);
  });

  it('a second or two is taken as no wait at all; more is refused', async () => {
    const near = await send(2_000);
    expect(near.status).toBe(204);
    const { at } = vi.mocked(near.app.store.mark).mock.calls[0][0];
    expect(at?.getTime()).toBeLessThanOrEqual(NOW.getTime());
    expect((await send(2_001)).status).toBe(409);
    expect((await send(3_600_000)).status).toBe(409);
  });
});

describe('leadership corrects a mark nobody else can', () => {
  const LATE = new Date(END.getTime() + 8 * DAY);
  const HOST_LEADER = hostAs(HOST_ID, ['leadership']);
  const LINH = idOf('Linh');
  const withoutLinh = sampleEvent({
    going: PEOPLE.filter((n) => n !== 'Linh'),
  });
  const seed = { marks: ALL_MARKS, finished: true };
  const correct = (
    app: Awaited<ReturnType<typeof setup>>,
    answer: string,
    over: Record<string, string> = {},
  ) =>
    app.post(`${PAGE}/mark`, {
      memberId: LINH,
      answer,
      seen: 'no-show',
      ...over,
    });

  it.each([
    ['leadership', LEADER],
    ['a host who is also a leader', HOST_LEADER],
  ])('after closing: %s, asked live each time', async (_who, who) => {
    const app = await setup({ who, isLeadership: true, seed, now: LATE });
    const page = squash((await app.get(PAGE)).text);
    expect(page).toContain('You can, as leadership.');
    app.isLeadership.mockClear();
    const res = await correct(app, 'here');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      `/host/events/900/checkin?marked=${LINH}#p-${LINH}`,
    );
    expect(app.isLeadership).toHaveBeenCalledTimes(1);
    expect(app.store.mark).toHaveBeenCalledWith(
      expect.objectContaining({
        answer: 'here',
        markedBy: who.kind === 'host' ? who.meetupMemberId : '',
        seen: 'no-show',
        late: true,
      }),
    );
    expect(app.marks.get(LINH)?.answer).toBe('here');
    expect(squash((await app.get(`${PAGE}?marked=${LINH}`)).text)).toContain(
      'This is saved as a late correction.',
    );
  });

  it('after closing: not a plain host, and Discord is not asked about one', async () => {
    const app = await setup({ isLeadership: true, seed, now: LATE });
    expect((await correct(app, 'here')).status).toBe(400);
    expect(app.store.mark).not.toHaveBeenCalled();
    expect(app.isLeadership).not.toHaveBeenCalled();
    expect(squash((await app.get(PAGE)).text)).toContain(
      'To change a mark, message leadership.',
    );
  });

  it('a host whose badge Discord no longer backs is a plain host; when Discord is down nothing is saved', async () => {
    const was = await setup({
      who: HOST_LEADER,
      isLeadership: false,
      seed,
      now: LATE,
    });
    expect((await correct(was, 'here')).status).toBe(400);
    expect(squash((await was.get(PAGE)).text)).toContain(
      'To change a mark, message leadership.',
    );
    const down = await setup({
      who: HOST_LEADER,
      isLeadership: new Error('Discord down'),
      seed,
      now: LATE,
    });
    const res = await correct(down, 'here');
    expect(res.status).toBe(503);
    expect(squash(res.text)).toContain(
      'Discord did not answer, so we cannot check that you are on the Leadership Team. Nothing was changed. Please try again in a minute.',
    );
    expect(res.text).toContain(`/host/events/900/checkin#p-${LINH}`);
    const page = await down.get(PAGE);
    expect(page.status).toBe(200);
    expect(squash(page.text)).toContain('Discord did not answer');
    for (const app of [was, down]) {
      expect(app.store.mark).not.toHaveBeenCalled();
    }
  });

  it('after closing: no photo answer, no taking away, no first mark, not their own', async () => {
    const app = await setup({
      who: hostAs(idOf('Bao'), ['leadership']),
      isLeadership: true,
      seed: { marks: ALL_MARKS.filter((m) => m.memberId !== idOf('Jun')) },
      now: LATE,
    });
    const refused = [
      await correct(app, 'matched'),
      await correct(app, 'not-sure', {
        memberId: idOf('Ana'),
        seen: 'matched',
      }),
      await correct(app, ''),
      await correct(app, 'here', { memberId: idOf('Jun'), seen: '' }),
      await correct(app, 'no-show', { memberId: BAO, seen: 'here' }),
    ];
    expect(refused.map((r) => r.status)).toEqual([400, 400, 400, 400, 400]);
    expect(squash(refused[0].text)).toContain(
      'Only Here or No-show can be recorded for this person now.',
    );
    expect(squash(refused[4].text)).toContain(
      'You cannot change your own mark. Someone else on the Leadership Team can.',
    );
    expect(app.store.mark).not.toHaveBeenCalled();
    // The "not sure" is no mark either, but leadership hears of it.
    expect(app.alert).toHaveBeenCalledTimes(1);
    expect(app.notes).toMatchObject([{ kind: 'not-sure', memberId: ANA }]);
  });

  it('a page that shows an older answer, or does not say what it shows, changes nothing', async () => {
    const app = await setup({
      who: LEADER,
      isLeadership: true,
      seed,
      now: LATE,
    });
    const old = await correct(app, 'no-show', {
      memberId: BAO,
      seen: 'no-show',
    });
    expect(old.status).toBe(409);
    expect(squash(old.text)).toContain(
      'Sample Bao is marked here. That changed after your page was loaded, so your answer was not saved.',
    );
    const silent = await app.post(`${PAGE}/mark`, {
      memberId: LINH,
      answer: 'here',
    });
    expect(silent.status).toBe(409);
    // One that waited on a phone since before closing is not a correction.
    const waited = await correct(app, 'here', { t: '1000', now: '2000' });
    expect(waited.status).toBe(409);
    expect(squash(waited.text)).toContain('the list has changed since');
    expect(app.marks.get(LINH)?.answer).toBe('no-show');
  });

  it.each([
    ['during the event', START],
    ['after Finish', AFTER],
    ['after closing', LATE],
  ])(
    'someone who left the list, %s: changed, then taken away',
    async (_when, now) => {
      const app = await setup({
        who: LEADER,
        isLeadership: true,
        event: withoutLinh,
        seed: { marks: ALL_MARKS, finished: now !== START },
        now,
      });
      expect((await correct(app, 'here')).status).toBe(303);
      expect(app.marks.get(LINH)?.answer).toBe('here');
      const gone = await correct(app, '', { seen: 'here' });
      expect(gone.status).toBe(303);
      expect(gone.headers.location).toBe(
        `/host/events/900/checkin?removed=${LINH}#p-${LINH}`,
      );
      expect(app.marks.has(LINH)).toBe(false);
      expect(squash((await app.get(`${PAGE}?removed=${LINH}`)).text)).toContain(
        'The mark was removed.',
      );
      // Nobody new, and no mark that was taken away comes back.
      for (const answer of ['no-show', '']) {
        // eslint-disable-next-line no-await-in-loop
        const again = await correct(app, answer, { seen: 'here' });
        expect(again.status).toBe(409);
        expect(squash(again.text)).toContain(
          'That person is not on the going list any more, and there is no mark for them. Nothing was changed.',
        );
      }
      expect(
        (await correct(app, 'no-show', { memberId: '1999', seen: '' })).status,
      ).toBe(400);
      expect(app.marks.has(LINH)).toBe(false);
    },
  );

  it('someone who left the list is not for their host to change', async () => {
    const app = await setup({ event: withoutLinh, seed, now: AFTER });
    for (const answer of ['here', '']) {
      // eslint-disable-next-line no-await-in-loop
      expect((await correct(app, answer)).status).toBe(400);
    }
    expect(app.store.mark).not.toHaveBeenCalled();
  });

  it('a cancelled event still has no check-in to correct', async () => {
    const app = await setup({
      who: LEADER,
      isLeadership: true,
      event: { ...sampleEvent(), cancelled: true },
      seed,
      now: LATE,
    });
    expect((await app.get(PAGE)).status).toBe(404);
    expect((await correct(app, 'here')).status).toBe(404);
  });
});
