/**
 * Pages that are built inside a route (the quiz, a co-host request) are
 * rendered by the app's own routes: the real register functions are mounted
 * on a small Express app with made-up data behind them, and the story asks
 * that app for the page. Nothing is saved; a form on these pages posts
 * nowhere.
 */
import type { AddressInfo } from 'node:net';

import express from 'express';

import { registerCohostPages } from '../src/web/host/cohostPages.js';
import { registerPathPages } from '../src/web/host/pathPage.js';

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
} as const;

function build(q: Query): express.Express {
  const who = q.who === 'volunteer' ? PEOPLE.volunteer : PEOPLE.host;
  const attended = Number(q.attended ?? '5');
  const passed = q.passed === '1';
  const app = express();
  app.use((_req, res, next) => {
    res.locals.session = {
      ...who,
      tier: who.role,
      csrfToken: 'x',
      via: 'discord',
      discordUserId: '123456789012345678',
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
  registerPathPages(router, {
    features: { enabled: async () => true } as never,
    attended: async () => attended,
    quiz: async () => ({ hasPassed: async () => passed, recordPass: never }),
    openEvents: async () => 2,
    cohosting: async () => [],
    deadlineMs: 500,
  } as never);
  const store = {
    get: async (id: string) => REQUESTS.find((r) => r.id === id),
    comments: async (id: string) => REQUEST_COMMENTS[id] ?? [],
    answer: async () => undefined,
    openings: async () => new Map(),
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
    hostedCounts: async (ids: string[]) => new Map(ids.map((id) => [id, 0])),
    attended: async () => 5,
    isLeadership: async () => false,
    now: () => REQUEST_NOW,
    deadlineMs: 500,
  } as never);
  app.use('/host', router);
  return app;
}

/** The page the app's own route sends for `path`, as text. */
export async function routePage(path: string, q: Query): Promise<string> {
  const server = build(q).listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => {
      server.once('listening', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const reply = await fetch(`http://127.0.0.1:${port}/host${path}`);
    return await reply.text();
  } finally {
    server.close();
  }
}
