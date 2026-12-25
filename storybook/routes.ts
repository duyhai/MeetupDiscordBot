/**
 * Pages that are built inside a route (the quiz, a co-host request) are
 * rendered by the app's own routes: the real register functions are mounted
 * on a small Express app with made-up data behind them, and the story asks
 * that app for the page. Nothing is saved; a form on these pages posts
 * nowhere.
 */
import type { AddressInfo } from 'node:net';

import express from 'express';

import {
  askCheckin,
  registerCheckinReminders,
} from '../src/web/host/checkinReminders.js';
import { registerCohostPages } from '../src/web/host/cohostPages.js';
import { registerCreatePages } from '../src/web/host/createPage.js';
import type { HostEvent } from '../src/lib/hosts/hostEvents.js';
import { registerHostPages } from '../src/web/host/hostPages.js';
import { registerLeaderboardPage } from '../src/web/host/leaderboardPage.js';
import { registerPathPages } from '../src/web/host/pathPage.js';

import {
  EVENT_REQUESTS,
  EVENTS_NOW,
  GROUP_EVENTS,
  fetchGroupEvents,
} from './fixtures/events.js';
import { checkinEntry, checkinNight } from './fixtures/checkinEntry.js';
import {
  LEADERBOARD_NOW,
  LEADERBOARD_SELF,
  leaderboardEvents,
  leaderboardNames,
} from './fixtures/leaderboard.js';
import {
  REQUEST_COMMENTS,
  REQUEST_EVENTS,
  REQUEST_NOW,
  REQUESTS,
} from './fixtures/requests.js';

type Query = Record<string, string | undefined>;

const PEOPLE = {
  /** Hosts the made-up events. */
  host: { userId: '4242', username: 'Dee Sample', role: 'host' },
  /** Asked to co-host; has not hosted. */
  volunteer: { userId: '5001', username: 'Sample Ann', role: 'member' },
  /** Hosts too, far enough down the made-up leaderboard to be skipped to. */
  ranked: { userId: LEADERBOARD_SELF, username: 'Sample Ana A.', role: 'host' },
} as const;

/** The made-up leaderboard: its events, names and the medals it awards itself. */
function leaderboardDeps() {
  const events = leaderboardEvents();
  const names = leaderboardNames();
  const run = {
    id: 1,
    trigger: 'job',
    kind: 'incremental',
    startedAt: new Date(LEADERBOARD_NOW.getTime() - 2 * 3_600_000),
    finishedAt: new Date(LEADERBOARD_NOW.getTime() - 3_600_000),
    listedAt: new Date(LEADERBOARD_NOW.getTime() - 2 * 3_600_000),
    eventsListed: 1,
    eventsFetched: 1,
    rsvpsStored: 1,
    failed: 0,
    requests: 1,
    lastError: undefined,
  };
  const medals: unknown[] = [];
  const months = new Set<string>();
  const store = {
    hostedEvents: async () => events,
    hostNames: async () => new Map(Object.entries(names)),
    medals: async () => [...medals],
    awardedMonths: async () => new Set(months),
    award: async (list: { month: string; medals: unknown[] }[]) => {
      list.forEach((entry) => {
        if (!months.has(entry.month)) {
          months.add(entry.month);
          medals.push(...entry.medals);
        }
      });
    },
  };
  return {
    store: async () => store,
    snapshot: async () => ({
      hasFinishedFull: async () => true,
      lastFinishedRun: async () => run,
      lastCompleteListing: async () => run.listedAt,
    }),
    now: () => LEADERBOARD_NOW,
    profiles: {
      hostedEvents: async (id: string) =>
        events
          .filter((e) => e.hostIds.includes(id))
          .map((e, i) => ({
            id: e.id,
            title: e.title,
            dateTime: `${e.day}T19:00:00-07:00`,
            eventUrl: `https://www.meetup.com/g/events/${e.id}/`,
            attendance: 8 + ((i * 5) % 13),
          })),
      isPromoted: async () => false,
    },
  };
}

function build(q: Query): express.Express {
  const who =
    q.who === 'volunteer' || q.who === 'ranked' ? PEOPLE[q.who] : PEOPLE.host;
  const attended = Number(q.attended ?? '5');
  const passed = q.passed === '1';
  const unlinked = q.reminders === 'unlinked';
  const app = express();
  app.use((_req, res, next) => {
    res.locals.session = {
      ...who,
      tier: who.role,
      csrfToken: 'x',
      via: unlinked ? 'meetup' : 'discord',
      // Made up, and too short to be a real Discord id.
      discordUserId: unlinked ? null : '1001',
      staffRoles: [],
    };
    res.locals.sid = 's';
    res.locals.nonce = 'storybook';
    res.locals.showPath = true;
    next();
  });
  const router = express.Router();
  const never = async () => {
    throw new Error('the preview saves nothing');
  };
  // Only in the stories about check-in: the switch is not on for everyone.
  const checkin = {
    features: {
      decide: async () => q.checkin === '1' || q.reminders !== undefined,
    },
    store: async () => ({
      stopped: async () => q.reminders === 'off',
      choose: never,
    }),
    linkedDiscordId: async () => (unlinked ? undefined : '1001'),
    deadlineMs: 500,
  };
  askCheckin(router, checkin);
  registerPathPages(router, {
    features: { enabled: async () => true } as never,
    attended: async () => attended,
    quiz: async () => ({ hasPassed: async () => passed, recordPass: never }),
    openEvents: async () => 2,
    cohosting: async () => [],
    feedback: async () => ({ step: 'none' }),
    notes: async () => [],
    deadlineMs: 500,
  } as never);
  registerCheckinReminders(router, checkin);
  registerHostPages(router, {
    events: { fetchGroupEvents, now: () => EVENTS_NOW },
    requests: async () => ({
      listForMember: async (id: string) =>
        EVENT_REQUESTS.filter((r) => r.meetupMemberId === id),
    }),
    // Only in the stories about it: the switch is not on for everyone.
    ...(q.checkin === '1'
      ? {
          checkin: checkinEntry(
            [
              ...(GROUP_EVENTS as unknown as HostEvent[]),
              // A first event of their own, for the member's Home.
              checkinNight({ id: PEOPLE.volunteer.userId, name: 'Ann' }),
            ],
            EVENTS_NOW,
          ),
        }
      : {}),
  } as never);
  registerCreatePages(
    router,
    {
      now: () => EVENTS_NOW,
      requests: async () => ({
        get: async (id: string) => EVENT_REQUESTS.find((r) => r.id === id),
        listForMember: async (id: string) =>
          EVENT_REQUESTS.filter((r) => r.meetupMemberId === id),
        countPending: async () => 1,
        create: never,
        findBySubmitToken: async () => undefined,
      }),
      copySource: async () => undefined,
      publish: never,
      alert: async () => undefined,
      tip: () => 'A made-up host tip: bring a sign so people can find you.',
    } as never,
    'https://example.invalid',
  );
  const store = {
    get: async (id: string) => REQUESTS.find((r) => r.id === id),
    comments: async (id: string) => REQUEST_COMMENTS[id] ?? [],
    answer: async () => undefined,
    openings: async (ids: string[]) =>
      new Map(
        ids
          .filter((id) => id === '101')
          .map((id) => [id, { eventId: id, spots: 2, version: 1 }]),
      ),
    forEvents: async (ids: string[]) =>
      REQUESTS.filter((r) => ids.includes(r.eventId)),
    forMember: async (id: string) =>
      REQUESTS.filter((r) => r.meetupMemberId === id),
    hostChangesAfter: async () => [],
  };
  registerCohostPages(router, {
    store: async () => store,
    hosts: { writesAllowed: () => true },
    tell: never,
    upcoming: async () => REQUEST_EVENTS,
    facts: async (_id: string, isHost: boolean) => ({
      isHost,
      attended: 5,
      quizPassed: true,
      suspended: false,
      banned: false,
    }),
    isSiteHost: async () => true,
    hostedCounts: async (ids: string[]) => new Map(ids.map((id) => [id, 0])),
    attended: async () => 5,
    isLeadership: async () => false,
    now: () => REQUEST_NOW,
    deadlineMs: 500,
  } as never);
  registerLeaderboardPage(router, leaderboardDeps() as never);
  app.use('/host', router);
  return app;
}

/**
 * What the app's own route sends for `path` (under /host), as bytes. With
 * `first`, that address is asked once before: the leaderboard awards the
 * past months' medals on its first read and shows them on the next.
 */
export async function routeFile(
  path: string,
  q: Query,
  first?: string,
): Promise<Buffer> {
  const server = build(q).listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => {
      server.once('listening', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const ask = async (what: string) => {
      const reply = await fetch(`http://127.0.0.1:${port}/host${what}`, {
        redirect: 'manual',
      });
      if (reply.status !== 200) {
        throw new Error(`the preview's ${what} answered ${reply.status}`);
      }
      return Buffer.from(await reply.arrayBuffer());
    };
    if (first !== undefined) {
      await ask(first);
    }
    return await ask(path);
  } finally {
    server.close();
  }
}

/** The page the app's own route sends for `path`, as text. */
export async function routePage(
  path: string,
  q: Query,
  first?: string,
): Promise<string> {
  return (await routeFile(path, q, first)).toString('utf8');
}
