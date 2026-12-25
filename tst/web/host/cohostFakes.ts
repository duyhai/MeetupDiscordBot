import type { Response } from 'express';
import { vi } from 'vitest';

import type { CheckinEntryDeps } from '../../../src/lib/checkin/entry.js';
import type { VolunteerFacts } from '../../../src/lib/hostingPath/cohostRules.js';
import type { CohostNews } from '../../../src/lib/hostingPath/cohostMessages.js';
import type { LiveEvent } from '../../../src/lib/hostingPath/liveEvent.js';
import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import type {
  HostResolution,
  StaffRole,
} from '../../../src/lib/hosts/eligibility.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import type {
  CohostComment,
  CohostRequest,
  Opening,
  PostgresCohostRepository,
  VolunteerOutcome,
} from '../../../src/lib/repositories/postgresCohostRepository.js';
import {
  CohostPageDeps,
  cohostHome,
  openEventCount,
  registerCohostPages,
  upcomingAsCohost,
} from '../../../src/web/host/cohostPages.js';
import { askCheckin } from '../../../src/web/host/checkinReminders.js';
import type { FeesOnHome } from '../../../src/web/host/feeRoutes.js';
import type { FeedbackOnHome } from '../../../src/web/host/feedbackPages.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import { pathCard, registerPathPages } from '../../../src/web/host/pathPage.js';
import {
  DISCORD_USER,
  ORIGIN,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

// Tuesday 2026-12-01, 10:00 Pacific.
type FeedbackWiring = (
  res: Response,
  query: unknown,
) => Promise<FeedbackOnHome>;
type FeesWiring = NonNullable<Parameters<typeof registerHostPages>[1]['fees']>;

export const NOW = new Date('2026-12-01T18:00:00Z');
const HOUR = 60 * 60 * 1000;
export const inHours = (hours: number) =>
  new Date(NOW.getTime() + hours * HOUR).toISOString();

/** Who signs in: always member 4242. */
export const ME = '4242';
export const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: ME,
  discordUserId: DISCORD_USER.id,
  staffRoles: [],
};
export const hostWith = (staffRoles: StaffRole[]): HostResolution => ({
  kind: 'host',
  meetupMemberId: ME,
  discordUserId: DISCORD_USER.id,
  tier: 'regular',
  staffRoles,
});
export const HOST_ME = hostWith([]);

export const event = (over: Partial<HostEvent> = {}): HostEvent => ({
  id: '1',
  title: 'Sample dinner',
  dateTime: inHours(24 * 10),
  eventUrl: `https://www.meetup.com/g/events/${over.id ?? '1'}/`,
  type: 'food',
  counted: true,
  hosts: [{ id: '900', name: 'Sample Host' }],
  city: 'Sampleville',
  ...over,
});
/** The same event, with me as its host. */
export const mine = (over: Partial<HostEvent> = {}) =>
  event({ hosts: [{ id: ME, name: 'Dee' }], ...over });

export const cohostRequest = (
  over: Partial<CohostRequest> = {},
): CohostRequest => ({
  id: '7',
  eventId: '1',
  meetupMemberId: '5001',
  memberName: 'Sample Ann',
  note: null,
  status: 'pending',
  decisionNote: null,
  decidedBy: null,
  failure: null,
  baseline: null,
  leaving: null,
  version: 1,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

/** The store's rules that pages depend on; its own tests cover the rest. */
export function memoryCohostStore(
  openings: Opening[] = [],
  requests: CohostRequest[] = [],
) {
  const open = new Map(openings.map((o) => [o.eventId, o]));
  const rows = requests.map((r) => ({ ...r }));
  const thread: (CohostComment & { requestId: string })[] = [];
  /** The last yes or no to each request, as the history has it. */
  const answers = new Map<string, { by: string; at: Date }>();
  const store = {
    answer: vi.fn(async (id: string) => answers.get(id)),
    openings: vi.fn(
      async (ids: string[]) =>
        new Map([...open].filter(([id]) => ids.includes(id))),
    ),
    setOpening: vi.fn(
      async (eventId: string, spots: number, seen: number, _actor: string) => {
        const version = open.get(eventId)?.version ?? 0;
        if (version !== seen) {
          return 'stale' as const;
        }
        open.set(eventId, { eventId, spots, version: version + 1 });
        return 'saved' as const;
      },
    ),
    volunteer: vi.fn(
      async (
        input: Parameters<PostgresCohostRepository['volunteer']>[0],
      ): Promise<VolunteerOutcome> => {
        const request = cohostRequest({
          id: String(100 + rows.length),
          eventId: input.eventId,
          meetupMemberId: input.memberId,
          memberName: input.memberName,
          note: input.note,
        });
        rows.push(request);
        return { code: 'created', request };
      },
    ),
    get: vi.fn(async (id: string) => rows.find((r) => r.id === id)),
    forMember: vi.fn(async (id: string) =>
      rows.filter((r) => r.meetupMemberId === id).reverse(),
    ),
    forEvents: vi.fn(async (ids: string[]) =>
      rows.filter((r) => ids.includes(r.eventId)),
    ),
    close: vi.fn(
      async (
        id: string,
        version: number,
        to: 'declined' | 'withdrawn',
        actor: string,
        note: string | null,
        from: 'pending' | 'needs_hand' = 'pending',
      ) => {
        const row = rows.find((r) => r.id === id);
        if (row?.status !== from || row.version !== version) {
          return undefined;
        }
        if (to === 'declined') {
          answers.set(id, { by: actor, at: NOW });
        }
        return Object.assign(row, {
          status: to,
          decisionNote: note,
          decidedBy: to === 'declined' ? actor : null,
          version: version + 1,
        });
      },
    ),
    addComment: vi.fn(
      async (
        requestId: string,
        authorId: string,
        authorName: string,
        body: string,
      ) => {
        const row = {
          id: String(thread.length + 1),
          requestId,
          authorId,
          authorName,
          body,
          createdAt: NOW,
        };
        thread.push(row);
        return row;
      },
    ),
    comments: vi.fn(async (id: string) =>
      thread.filter((c) => c.requestId === id),
    ),
    claim: vi.fn(
      async (
        id: string,
        version: number,
        to: 'accepting' | 'removing',
        actor: string,
        stuckBefore: Date,
        leaving: CohostRequest['leaving'] = null,
      ) => {
        const row = rows.find((r) => r.id === id);
        const from =
          to === 'accepting'
            ? ['pending', 'needs_hand']
            : ['accepted', 'needs_hand'];
        const running =
          to === 'accepting' ? ['accepting'] : ['accepting', 'removing'];
        const stuck =
          running.includes(row?.status ?? '') && row.updatedAt < stuckBefore;
        if (row?.version !== version || !(from.includes(row.status) || stuck)) {
          return 'stale' as const;
        }
        if (to === 'accepting' && row.leaving !== null) {
          return 'stale' as const;
        }
        const writing = (r: CohostRequest) =>
          r.id !== id &&
          r.eventId === row.eventId &&
          ['accepting', 'removing'].includes(r.status);
        if (rows.some(writing)) {
          return 'busy' as const;
        }
        if (to === 'accepting' && row.status === 'pending') {
          answers.set(id, { by: actor, at: NOW });
        }
        Object.assign(row, {
          status: to,
          failure: null,
          leaving: row.leaving === 'stepped_down' ? row.leaving : leaving,
          version: version + 1,
          updatedAt: NOW,
        });
        return { ...row };
      },
    ),
    finish: vi.fn(
      async (
        id: string,
        version: number,
        to: Parameters<PostgresCohostRepository['finish']>[2],
        extra: { failure?: string; note?: string | null },
      ) => {
        const row = rows.find((r) => r.id === id);
        if (row?.version !== version) {
          return undefined;
        }
        return Object.assign(row, {
          status: to,
          failure: extra.failure ?? null,
          ...(extra.note === undefined ? {} : { decisionNote: extra.note }),
          version: version + 1,
        });
      },
    ),
    saveBaseline: vi.fn(async () => true),
    acceptAsIs: vi.fn(async (id: string, version: number, actor: string) => {
      const row = rows.find((r) => r.id === id);
      if (row?.status !== 'needs_hand' || row.version !== version) {
        return undefined;
      }
      return Object.assign(row, {
        status: 'accepted' as const,
        failure: null,
        decidedBy: actor,
        version: version + 1,
      });
    }),
    recordHostChange: vi.fn(async () => '1'),
    takeBackHostChange: vi.fn(async () => undefined),
    hostChangesAfter: vi.fn(async () => []),
  };
  return { store, rows, thread, open, answers };
}

export const READY: Omit<VolunteerFacts, 'isHost'> = {
  attended: 3,
  quizPassed: true,
  suspended: false,
  banned: false,
};

export const down = async (): Promise<never> => {
  throw new Error('down');
};

/**
 * Meetup's own copy of the events, read fresh: by default the same as the
 * events list, and it takes what is written.
 */
export function memoryMeetup(events: HostEvent[]) {
  const live = new Map<string, LiveEvent>(
    events.map((e) => [
      e.id,
      {
        id: e.id,
        title: e.title,
        status: e.counted ? 'ACTIVE' : 'CANCELLED',
        dateTime: e.dateTime,
        hostIds: e.hosts.map((h) => h.id),
        rsvp: '{}',
      },
    ]),
  );
  const write = vi.fn(
    async (id: string, hostIds: string[]): Promise<unknown> => {
      live.set(id, { ...live.get(id), hostIds });
      return undefined;
    },
  );
  return {
    live,
    hosts: {
      read: vi.fn(async (id: string) => live.get(id)),
      write,
      writer: async () => write,
      writesAllowed: vi.fn((_id: string) => true),
      alert: vi.fn(async (_entry: LogEntry): Promise<unknown> => true),
      requestUrl: (id: string) => `${ORIGIN}/host/path/cohost/request?id=${id}`,
    },
  };
}

export async function cohostApp(
  options: {
    who?: HostResolution;
    audience?: boolean;
    events?: HostEvent[] | (() => Promise<HostEvent[]>);
    openings?: Opening[];
    requests?: CohostRequest[];
    facts?: Partial<VolunteerFacts>;
    deps?: Partial<CohostPageDeps>;
    /** Home without the co-host wiring, to compare with. */
    plainHome?: boolean;
    /** What feedback adds to Home: the parts, or the wiring that reads them. */
    feedback?: FeedbackOnHome | FeedbackWiring;
    /** What event fees add to Home: the parts, or the wiring that reads them. */
    fees?: FeesOnHome | FeesWiring;
    /** What check-in reads for Home. */
    checkin?: CheckinEntryDeps;
    /** Asks the check-in switch for the menu first, as production does. */
    menu?: boolean;
  } = {},
) {
  const { events = [event()], audience = true } = options;
  const memory = memoryCohostStore(options.openings, options.requests);
  const upcoming = typeof events === 'function' ? events : async () => events;
  const meetup = memoryMeetup(typeof events === 'function' ? [] : events);
  const tell = vi.fn(
    async (
      _news: CohostNews,
      _event: { id: string; title: string },
      _requestId: string,
      _toMemberIds: string[],
      _actorId: string,
    ) => undefined,
  );
  const deps: CohostPageDeps = {
    hosts: meetup.hosts,
    tell,
    store: async () => memory.store,
    upcoming,
    facts: async (_id, isHost) => ({ ...READY, isHost, ...options.facts }),
    isSiteHost: async () => true,
    hostedCounts: async (ids) => new Map(ids.map((id) => [id, 6])),
    attended: async () => 11,
    isLeadership: async () => false,
    now: () => NOW,
    deadlineMs: 50,
    ...options.deps,
  };
  const path = {
    features: { enabled: async () => audience, forget: vi.fn() },
    attended: async () => 3,
    quiz: async () => ({
      hasPassed: async () => true,
      recordPass: async () => undefined,
    }),
    openEvents: () => openEventCount(deps),
    cohosting: (memberId: string) => upcomingAsCohost(deps, memberId),
    feedback: async () => ({ step: 'none' as const }),
    notes: async () => [],
    deadlineMs: 50,
  };
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? MEMBER),
    pages: (router) => {
      if (options.menu && options.checkin) {
        askCheckin(router, options.checkin);
      }
      registerPathPages(router, path);
      registerHostPages(router, {
        events: {
          fetchGroupEvents: async (filter) =>
            (await upcoming()).filter(
              (e) =>
                filter.hostId === undefined ||
                e.hosts.some((h) => h.id === filter.hostId),
            ),
          now: () => NOW,
        },
        pathCard: (res) => pathCard(path, res),
        ...(options.plainHome
          ? {}
          : {
              cohost: (res, hosting, query) =>
                cohostHome(deps, res, hosting, query),
            }),
        fees: async (res, hosting, limitMs) => {
          const given = options.fees;
          return typeof given === 'function'
            ? given(res, hosting, limitMs)
            : given;
        },
        checkin: options.checkin,
        ...(options.feedback === undefined
          ? {}
          : {
              feedback: async (res: Response, query: unknown) => {
                const given = options.feedback;
                return typeof given === 'function' ? given(res, query) : given;
              },
            }),
      });
      registerCohostPages(router, deps);
    },
  });
  const sid = await signInWithDiscord(req);
  const raw = [...cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
  const get = (to: string) => req.get(`/host${to}`).set('Cookie', sid);
  const post = (
    to: string,
    body: Record<string, string> = {},
    csrf: string = csrfToken,
  ) =>
    req
      .post(`/host${to}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrf, ...body });
  /** Posts, then opens where it sends the browser. */
  const follow = async (to: string, body: Record<string, string>) => {
    const sent = await post(to, body);
    const { location } = sent.headers as { location?: string };
    if (sent.status !== 303 || !location) {
      throw new Error(`expected a 303, got ${sent.status}: ${sent.text}`);
    }
    return req.get(location).set('Cookie', sid);
  };
  return { ...memory, ...meetup, tell, get, post, follow, csrfToken };
}

export const squash = (text: string) =>
  text
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ');
