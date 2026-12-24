import type express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import {
  EVENTS_NEEDED,
  FeedbackStep,
  canRequestOwnEvent,
} from '../../../src/lib/hostingPath/progress.js';
import {
  EventRequest,
  NewEventRequest,
} from '../../../src/lib/repositories/postgresEventRequestRepository.js';
import { registerCohostPages } from '../../../src/web/host/cohostPages.js';
import {
  CreatePageDeps,
  registerCreatePages,
} from '../../../src/web/host/createPage.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import {
  HostRouterDeps,
  MEMBER_PATHS,
} from '../../../src/web/host/hostRouter.js';
import { HostSession } from '../../../src/web/host/hostSession.js';
import {
  FirstRequestDeps,
  PathPageDeps,
  firstRequestAccess,
  registerPathPages,
} from '../../../src/web/host/pathPage.js';
import { registerWrappedPage } from '../../../src/web/host/wrappedPage.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

const NOW = new Date('2026-11-03T18:00:00Z');
const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: '4242',
  discordUserId: DISCORD_USER.id,
};
type Access = Awaited<ReturnType<NonNullable<HostRouterDeps['firstRequest']>>>;

describe('canRequestOwnEvent', () => {
  const done = { attended: EVENTS_NEEDED, quizPassed: true };
  it.each<[FeedbackStep, boolean]>([
    ['none', false],
    ['waiting', true],
    ['done', true],
    ['passed', true],
  ])('with steps 1 and 2 done and feedback %s: %s', (feedback, open) => {
    expect(canRequestOwnEvent({ ...done, feedback })).toBe(open);
  });

  it('needs the events and the quiz as well as the co-hosting', () => {
    expect(canRequestOwnEvent({ ...done, attended: 2, feedback: 'done' })).toBe(
      false,
    );
    expect(
      canRequestOwnEvent({ ...done, quizPassed: false, feedback: 'done' }),
    ).toBe(false);
    expect(
      canRequestOwnEvent({ ...done, attended: 40, feedback: 'passed' }),
    ).toBe(true);
  });
});

describe('canRequestOwnEvent, with values it should never be given', () => {
  const ok = { attended: 3, quizPassed: true, feedback: 'done' };
  it.each([
    ['no step at all', { ...ok, feedback: undefined }],
    ['an unknown step', { ...ok, feedback: 'approved' }],
    ['a step object', { ...ok, feedback: { step: 'done' } }],
    ['an empty object', {}],
    ['a count as text', { ...ok, attended: '5' }],
    ['a count that is not a number', { ...ok, attended: Number.NaN }],
    ['an endless count', { ...ok, attended: Number.POSITIVE_INFINITY }],
    ['no count', { ...ok, attended: undefined }],
    ['a quiz result as text', { ...ok, quizPassed: 'yes' }],
    ['a quiz result as a number', { ...ok, quizPassed: 1 }],
    ['no quiz result', { ...ok, quizPassed: undefined }],
  ])('is closed for %s', (_what, value) => {
    expect(canRequestOwnEvent(value as never)).toBe(false);
  });

  it('is open for exactly the good values', () => {
    expect(canRequestOwnEvent(ok as never)).toBe(true);
  });
});

describe('firstRequestAccess', () => {
  const session = { userId: '4242', role: 'member' } as HostSession;
  const never = () => new Promise<never>(() => {});
  function reads(
    over: {
      on?: boolean;
      attended?: number | Error | 'slow';
      passed?: boolean | Error | 'slow';
      feedback?: FeedbackStep | Error | 'slow';
    } = {},
  ) {
    const { attended = 3, passed = true, feedback = 'done' } = over;
    const answer =
      <T>(value: T | Error | 'slow') =>
      async (): Promise<T> => {
        if (value === 'slow') {
          return never();
        }
        if (value instanceof Error) {
          throw value;
        }
        return value;
      };
    const deps = {
      features: {
        enabled: vi.fn(async () => over.on ?? true),
        forget: vi.fn(),
      },
      attended: vi.fn(answer(attended)),
      quiz: vi.fn(async () => ({
        hasPassed: answer(passed),
        recordPass: vi.fn(),
      })),
      feedback: vi.fn(async () => ({ step: await answer(feedback)() })),
      deadlineMs: 30,
    };
    return deps satisfies FirstRequestDeps;
  }

  it('is open with all three steps read and done', async () => {
    const deps = reads();
    expect(await firstRequestAccess(deps, session)).toBe('open');
    expect(deps.attended).toHaveBeenCalledWith('4242');
    expect(deps.feedback).toHaveBeenCalledWith('4242');
  });

  it('is off with the flag off, and reads nothing', async () => {
    const deps = reads({ on: false });
    expect(await firstRequestAccess(deps, session)).toBe('off');
    expect(deps.attended).not.toHaveBeenCalled();
    expect(deps.quiz).not.toHaveBeenCalled();
    expect(deps.feedback).not.toHaveBeenCalled();
  });

  it.each([
    ['too few events', { attended: 2 }],
    ['the quiz not passed', { passed: false }],
    ['nobody asked about them', { feedback: 'none' as const }],
  ])('is closed with %s', async (_what, over) => {
    expect(await firstRequestAccess(reads(over), session)).toBe('closed');
  });

  it.each([
    ['the events', { attended: new Error('snapshot') }],
    ['the quiz', { passed: new Error('db') }],
    ['the feedback step', { feedback: new Error('db') }],
  ])('is unavailable, never open, when %s cannot be read', async (_w, over) => {
    expect(await firstRequestAccess(reads(over), session)).toBe('unavailable');
  });

  it.each([
    ['the events', { attended: 'slow' as const }],
    ['the quiz', { passed: 'slow' as const }],
    ['the feedback step', { feedback: 'slow' as const }],
  ])('gives up on %s after the deadline: unavailable', async (_w, over) => {
    const started = Date.now();
    expect(await firstRequestAccess(reads(over), session)).toBe('unavailable');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it.each([
    ['the quiz', { passed: false, attended: new Error('snapshot') }],
    ['the co-hosting', { feedback: 'none' as const, passed: new Error('db') }],
    ['the events', { attended: 0, feedback: new Error('db') }],
  ])('is closed when %s says no and another read fails', async (_w, over) => {
    expect(await firstRequestAccess(reads(over), session)).toBe('closed');
  });

  it.each([
    ['a count as text', { attended: '5' as never }],
    ['a quiz result that is not a yes or a no', { passed: 'yes' as never }],
    ['a step it does not know', { feedback: 'approved' as never }],
  ])('is closed, never open, for %s', async (_w, over) => {
    expect(await firstRequestAccess(reads(over), session)).toBe('closed');
  });

  it('is closed when one step says no, whatever could not be read', async () => {
    expect(
      await firstRequestAccess(
        reads({ attended: 1, passed: new Error('db'), feedback: 'slow' }),
        session,
      ),
    ).toBe('closed');
  });
});

/** Every page as an echo, so these test the gate and not the pages. */
const echoPages = (router: express.Router) => {
  ['/', '/create', '/calendar', '/history', '/requests/:id'].forEach((path) => {
    router.get(path, (_req, res) => {
      res.type('text').send(`GET ${path}`);
    });
    router.post(path, (_req, res) => {
      res.type('text').send(`POST ${path}`);
    });
  });
};

async function gate(
  access: Access | Error | undefined,
  who: HostResolution = MEMBER,
) {
  const firstRequest = vi.fn(async (): Promise<Access> => {
    if (access instanceof Error) {
      throw access;
    }
    return access ?? 'closed';
  });
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(who),
    pages: echoPages,
    ...(access === undefined ? {} : { firstRequest }),
  });
  const sid = await signInWithDiscord(req);
  const { csrfToken } = JSON.parse(
    [...cache.values.entries()].find(([k]) =>
      k.startsWith('host-session-'),
    )?.[1] ?? '{}',
  ) as { csrfToken: string };
  const get = (path: string) => req.get(`/host${path}`).set('Cookie', sid);
  const post = (path: string, body: Record<string, string> = {}) =>
    req
      .post(`/host${path}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrfToken, ...body });
  // With the token and the origin, so the member gate is what answers.
  const send = (method: 'put' | 'patch' | 'delete', path: string) =>
    req[method](`/host${path}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .set('x-csrf-token', csrfToken);
  return { get, post, send, firstRequest };
}

describe('the member gate and a first event request', () => {
  it('opens the request form and their request page once the steps are done', async () => {
    const { get, post, firstRequest } = await gate('open');
    expect((await get('/create')).text).toBe('GET /create');
    expect((await get('/create?day=2026-11-20')).text).toBe('GET /create');
    expect((await post('/create', { title: 'x' })).text).toBe('POST /create');
    expect((await get('/requests/12')).text).toBe('GET /requests/:id');
    // Asked each time, with the session, and kept nowhere.
    expect(firstRequest).toHaveBeenCalledTimes(4);
    expect(firstRequest.mock.calls[0]).toEqual([
      expect.objectContaining({ userId: '4242', role: 'member' }),
    ]);
  });

  it('keeps copying, and every other host page, closed to them', async () => {
    const { get, post, firstRequest } = await gate('open');
    const refused = await Promise.all([
      get('/create?copy=311111111'),
      get('/create?copy='),
      post('/create', { copy: '311111111' }),
      post('/create?copy=1'),
      get('/create?Copy=1'),
      get('/create?COPY=1'),
      get('/create?copy[]=1'),
      get('/create?copy%5B%5D=1'),
      post('/create', { Copy: '1' }),
      post('/create', { 'copy[]': '1' }),
      post('/requests/12'),
      get('/requests/12/edit'),
      get('/requests/abc'),
      get('/requests/0'),
      get('/create/'),
      get('/calendar'),
      get('/history'),
      post('/history'),
    ]);
    expect(refused.map((r) => r.status)).toEqual(refused.map(() => 403));
    // Not even asked: these are never theirs.
    expect(firstRequest).not.toHaveBeenCalled();
  });

  it.each(['put', 'patch', 'delete'] as const)(
    'refuses %s on the form, as before',
    async (method) => {
      const { send, firstRequest } = await gate('open');
      expect((await send(method, '/create')).status).toBe(403);
      expect((await send(method, '/requests/12')).status).toBe(403);
      expect(firstRequest).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Access | Error | undefined, number]>([
    ['a step is not done', 'closed', 403],
    ['the hosting path is off for them', 'off', 403],
    ['a step cannot be read', 'unavailable', 503],
    ['the check itself throws', new Error('boom'), 503],
    ['nothing is wired', undefined, 403],
  ])('stays shut when %s', async (_what, access, status) => {
    const { get, post } = await gate(access);
    expect((await get('/create')).status).toBe(status);
    expect((await post('/create', { title: 'x' })).status).toBe(status);
    expect((await get('/requests/12')).status).toBe(status);
    // Home is still theirs.
    expect((await get('/')).status).toBe(200);
  });

  it('asks nothing for a host, or for a page a member already has', async () => {
    const host = await gate('closed', HOST);
    expect((await host.get('/create')).status).toBe(200);
    expect((await host.get('/create?copy=1')).status).toBe(200);
    expect(host.firstRequest).not.toHaveBeenCalled();
    const member = await gate('open');
    expect((await member.get('/')).status).toBe(200);
    expect(member.firstRequest).not.toHaveBeenCalled();
  });
});

interface Route {
  path: string;
  methods: Record<string, boolean>;
}

describe('a member past all three steps, against the real route table', () => {
  it('reaches only the request form and a request page beyond the member area', async () => {
    const never = new Proxy<Record<string, unknown>>(
      {},
      { get: () => vi.fn().mockRejectedValue(new Error('not reached')) },
    );
    let table: express.Router | undefined;
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(MEMBER),
      firstRequest: async () => 'open',
      pages: (router) => {
        table = router;
        registerPathPages(router, {
          features: { enabled: async () => true, forget: vi.fn() },
        } as unknown as PathPageDeps);
        registerHostPages(router, {
          events: { fetchGroupEvents: vi.fn(), now: () => new Date() },
          requests: async () => never as never,
          announce: never as never,
        });
        registerCreatePages(
          router,
          { ...never, now: () => NOW } as never,
          ORIGIN,
        );
        registerCohostPages(router, never as never);
        registerWrappedPage(router, never as never);
      },
    });
    const routes = (table?.stack ?? [])
      .map((layer) => (layer as unknown as { route?: Route }).route)
      .filter((route): route is Route => route !== undefined)
      .flatMap((route) =>
        Object.keys(route.methods)
          .filter((m) => m === 'get' || m === 'post')
          .map((method) => ({ method, path: route.path })),
      )
      .filter((r) => !MEMBER_PATHS.includes(r.path));
    const concrete = (path: string) => path.replace(/:[A-Za-z]+/g, '1');
    const sid = await signInWithDiscord(req);
    const statuses = await Promise.all(
      routes.map(async (r) => {
        const res =
          r.method === 'get'
            ? await req.get(`/host${concrete(r.path)}`).set('Cookie', sid)
            : await req
                .post(`/host${concrete(r.path)}`)
                .set('Cookie', sid)
                .set('Origin', ORIGIN);
        return `${r.method.toUpperCase()} ${r.path} → ${res.status}`;
      }),
    );
    const opened = statuses.filter((s) => !s.endsWith('→ 403')).sort();
    // The form; their request's page (its store is a fake that fails: 503).
    // POST /create has no CSRF token here, so the gate before this one
    // refuses it; the echo test above sends one.
    expect(opened).toEqual(['GET /create → 200', 'GET /requests/:id → 503']);
    expect(statuses).toHaveLength(17);
  });
});

function memoryStore() {
  const rows: EventRequest[] = [];
  const store = {
    create: vi.fn(async (input: NewEventRequest) => {
      const row = {
        ...input,
        id: String(rows.length + 1),
        source: input.source ?? 'web',
        discordPost: null,
        status: 'pending',
        denyReason: null,
        failure: null,
        decidedBy: null,
        decidedAt: null,
        meetupEventId: null,
        eventUrl: null,
        version: 1,
        createdAt: NOW,
        updatedAt: NOW,
      } as EventRequest;
      rows.push(row);
      return row;
    }),
    get: vi.fn(async (id: string) => rows.find((r) => r.id === id)),
    findBySubmitToken: vi.fn(async () => undefined),
    listForMember: vi.fn(async () => [...rows].reverse()),
    countPending: vi.fn(async () => rows.length),
  };
  return { rows, store };
}

async function createApp(who: HostResolution) {
  const mem = memoryStore();
  const deps = {
    now: () => NOW,
    requests: async () => mem.store,
    copySource: vi.fn(async () => undefined),
    publish: vi.fn(),
    alert: vi.fn().mockResolvedValue(true),
    postToDiscord: vi.fn().mockResolvedValue(undefined),
    tip: () => 'Start small',
  } as unknown as CreatePageDeps;
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(who),
    firstRequest: async () => 'open',
    pages: (router) => {
      router.use((_req, res, next) => {
        res.locals.showPath = true;
        next();
      });
      registerCreatePages(router, deps, ORIGIN);
    },
  });
  const sid = await signInWithDiscord(req);
  const { csrfToken } = JSON.parse(
    [...cache.values.entries()].find(([k]) =>
      k.startsWith('host-session-'),
    )?.[1] ?? '{}',
  ) as { csrfToken: string };
  let forms = 0;
  const post = (body: Record<string, string>) => {
    forms += 1;
    return req
      .post('/host/create')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({
        _csrf: csrfToken,
        submit: `form-token-${forms}-padding`,
        ...body,
      });
  };
  const get = (path: string) => req.get(`/host${path}`).set('Cookie', sid);
  return { get, post, mem, deps };
}

const good = {
  title: 'Sample board game night',
  day: '2026-11-20',
  time: '19:00',
  duration: 'PT2H',
};

/** The form's error lines, in order. */
const errorsOf = (page: string) =>
  [...page.matchAll(/class="(?:field-error|note attn)[^"]*"[^>]*>([^<]*)</g)]
    .map((m) => m[1].trim())
    .filter((t) => t !== '');

describe('the real request form, for a member past the three steps', () => {
  it('shows the form, without the pointer to My history', async () => {
    const { get } = await createApp(MEMBER);
    const res = await get('/create');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Send for approval');
    expect(res.text).toContain('name="title"');
    expect(res.text).not.toContain('/host/history');
    expect(res.text).not.toContain('Copy one of your past events');
    // A host still gets the pointer.
    const host = await createApp(HOST);
    expect((await host.get('/create')).text).toContain(
      'Copy one of your past events',
    );
  });

  it('stores a waiting request at the regular tier, tells leadership, and shows it back', async () => {
    const { get, post, mem, deps } = await createApp(MEMBER);
    const res = await post(good);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/host/requests/1');
    expect(mem.rows).toHaveLength(1);
    expect(mem.rows[0]).toMatchObject({
      meetupMemberId: '4242',
      discordUserId: DISCORD_USER.id,
      tier: 'regular',
      kind: 'fresh',
      sourceEventId: null,
      status: 'pending',
      title: 'Sample board game night',
    });
    // Leadership's approval is still the gate: nothing is published.
    expect(deps.publish).not.toHaveBeenCalled();
    expect(deps.alert).toHaveBeenCalledTimes(1);
    expect(deps.postToDiscord).toHaveBeenCalledTimes(1);
    const own = await get('/requests/1');
    expect(own.status).toBe(200);
    expect(own.text).toContain('Sample board game night');
  });

  it('ignores a tier, a status or a publish flag sent with the form', async () => {
    const { post, mem, deps } = await createApp(MEMBER);
    const res = await post({
      ...good,
      tier: 'promoted',
      publish: '1',
      status: 'approved',
      meetupMemberId: '9999',
      kind: 'copy',
    });
    expect(res.status).toBe(303);
    expect(mem.rows).toHaveLength(1);
    expect(mem.rows[0]).toMatchObject({
      meetupMemberId: '4242',
      tier: 'regular',
      status: 'pending',
      kind: 'fresh',
      sourceEventId: null,
    });
    expect(deps.publish).not.toHaveBeenCalled();
    expect(deps.alert).toHaveBeenCalledTimes(1);
  });

  it('refuses a copy for a member in the page itself, were the gate ever to let one through', async () => {
    const mem = memoryStore();
    const copySource = vi.fn(async () => ({
      id: '311111111',
      eventHosts: [{ member: { id: '4242' } }],
    }));
    const deps = {
      now: () => NOW,
      requests: async () => mem.store,
      copySource,
      publish: vi.fn(),
      alert: vi.fn(),
      tip: () => 'Start small',
    } as unknown as CreatePageDeps;
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(MEMBER),
      firstRequest: async () => 'open',
      pages: (router) => {
        // After the gate: as if a copy had slipped past it.
        router.use((r, _res, next) => {
          r.url = '/create?copy=311111111';
          next();
        });
        registerCreatePages(router, deps, ORIGIN);
      },
    });
    const sid = await signInWithDiscord(req);
    const res = await req.get('/host/create').set('Cookie', sid);
    expect(res.status).toBe(404);
    // Not even looked up.
    expect(copySource).not.toHaveBeenCalled();
  });

  it('tells a member whose second send was dropped where to send a new one', async () => {
    const { get, post } = await createApp(MEMBER);
    await post(good);
    const res = await get('/requests/1?resent=changed');
    expect(res.status).toBe(200);
    expect(res.text).toContain('the changes in your second send');
    expect(res.text.replace(/\s+/g, ' ')).toMatch(
      /<a href="\/host\/create" ?>send a new request<\/a ?>/,
    );
    expect(res.text).not.toContain('from home');
    const host = await createApp(HOST);
    await host.post(good);
    expect((await host.get('/requests/1?resent=changed')).text).toContain(
      'new request from home',
    );
  });

  it("does not show a request that is someone else's", async () => {
    const { get, mem } = await createApp(MEMBER);
    await mem.store.create({
      ...good,
      meetupMemberId: '9999',
    } as unknown as NewEventRequest);
    expect((await get('/requests/1')).status).toBe(404);
  });

  it.each([
    ['no title', { ...good, title: '' }],
    ['a past day', { ...good, day: '2026-11-01' }],
    ['a time off the list', { ...good, time: '19:07' }],
    ['a made-up duration', { ...good, duration: 'PT99H' }],
    [
      'co-host spots off the list',
      { ...good, cohost_open: 'yes', cohost_spots: '40' },
    ],
  ])('refuses %s exactly as it does for a host', async (_what, body) => {
    const member = await createApp(MEMBER);
    const host = await createApp(HOST);
    const [m, h] = await Promise.all([member.post(body), host.post(body)]);
    expect(m.status).toBe(422);
    expect(h.status).toBe(m.status);
    expect(errorsOf(m.text).length).toBeGreaterThan(0);
    expect(errorsOf(m.text)).toEqual(errorsOf(h.text));
    expect(member.mem.rows).toHaveLength(0);
  });
});
