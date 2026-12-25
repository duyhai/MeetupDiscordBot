import { describe, expect, it, vi } from 'vitest';

import {
  ChangeHostsDeps,
  STUCK_CLAIM_MS,
  acceptAsItIs,
  acceptVolunteer,
  closeUnfinished,
  cohostWritesFromEnv,
  removeCohost,
} from '../../../src/lib/hostingPath/changeHosts.js';
import type { LiveEvent } from '../../../src/lib/hostingPath/liveEvent.js';
import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import type {
  CohostRequest,
  CohostStatus,
  HostBaseline,
  Opening,
  SiteHostChange,
} from '../../../src/lib/repositories/postgresCohostRepository.js';

const NOW = new Date('2026-12-01T18:00:00Z');
const EVENT = '311111111';
const HOST = '900';
const SECOND = '901';
const ANN = '5001';
const BEN = '5002';

const live = (over: Partial<LiveEvent> = {}): LiveEvent => ({
  id: EVENT,
  title: 'Sample *dinner*',
  status: 'ACTIVE',
  dateTime: '2026-12-12T03:00:00Z',
  hostIds: [SECOND, HOST],
  rsvp: '{"limit":12}',
  ...over,
});

const ask = (over: Partial<CohostRequest> = {}): CohostRequest => ({
  id: '7',
  eventId: EVENT,
  meetupMemberId: ANN,
  memberName: 'Sample Ann',
  note: 'my private note',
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

/** Meetup and the store in memory, with the store's claim and finish rules. */
function setup(
  options: {
    event?: LiveEvent;
    requests?: CohostRequest[];
    spots?: number;
    /** After the write, what Meetup answers; by default what was sent. */
    after?: (sent: LiveEvent) => LiveEvent | undefined | Error;
    write?: () => Promise<void>;
    allowed?: boolean;
  } = {},
) {
  let event: LiveEvent | undefined = options.event ?? live();
  const rows = (options.requests ?? [ask()]).map((r) => ({ ...r }));
  const calls: string[] = [];
  /** What the site noted, less what it took back. */
  const changes: Omit<SiteHostChange, 'at'>[] = [];
  /** Changes other requests made since the first try. */
  const since: Omit<SiteHostChange, 'at'>[] = [];
  const alerts: LogEntry[] = [];
  let written = false;
  const store = {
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
        const from: CohostStatus[] =
          to === 'accepting'
            ? ['pending', 'needs_hand']
            : ['accepted', 'needs_hand'];
        const stuckIn: CohostStatus[] =
          to === 'accepting' ? ['accepting'] : ['accepting', 'removing'];
        if (
          row?.version !== version ||
          (to === 'accepting' && row.leaving !== null) ||
          !(
            from.includes(row.status) ||
            (stuckIn.includes(row.status) && row.updatedAt < stuckBefore)
          )
        ) {
          return 'stale' as const;
        }
        if (
          rows.some(
            (r) =>
              r !== row &&
              r.eventId === row.eventId &&
              (r.status === 'accepting' || r.status === 'removing'),
          )
        ) {
          return 'busy' as const;
        }
        calls.push('claim');
        Object.assign(row, {
          status: to,
          failure: null,
          decidedBy: actor,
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
        to: CohostStatus,
        extra: { failure?: string; note?: string | null },
      ) => {
        const row = rows.find((r) => r.id === id);
        if (row?.version !== version) {
          return undefined;
        }
        calls.push(`finish ${to}`);
        Object.assign(row, {
          status: to,
          failure: extra.failure ?? null,
          baseline: extra.failure === undefined ? null : row.baseline,
          version: version + 1,
          ...(extra.note === undefined ? {} : { decisionNote: extra.note }),
        });
        return { ...row };
      },
    ),
    saveBaseline: vi.fn(
      async (id: string, version: number, baseline: HostBaseline) => {
        const row = rows.find((r) => r.id === id);
        if (row?.version !== version) {
          return false;
        }
        calls.push('baseline');
        row.baseline = baseline;
        return true;
      },
    ),
    acceptAsIs: vi.fn(async (id: string, version: number, actor: string) => {
      const row = rows.find((r) => r.id === id);
      if (row?.version !== version || row.status !== 'needs_hand') {
        return undefined;
      }
      Object.assign(row, {
        status: 'accepted',
        failure: null,
        baseline: null,
        decidedBy: actor,
        version: version + 1,
      });
      return { ...row };
    }),
    close: vi.fn(
      async (
        id: string,
        version: number,
        to: 'declined' | 'withdrawn',
        _actor: string,
        note: string | null,
        from: 'pending' | 'needs_hand' = 'pending',
      ) => {
        const row = rows.find((r) => r.id === id);
        if (row?.version !== version || row.status !== from) {
          return undefined;
        }
        Object.assign(row, {
          status: to,
          decisionNote: note,
          version: version + 1,
        });
        return { ...row };
      },
    ),
    recordHostChange: vi.fn(async (change: Omit<SiteHostChange, 'at'>) => {
      calls.push('record');
      changes.push(change);
      return String(changes.length);
    }),
    takeBackHostChange: vi.fn(async (id: string) => {
      calls.push('take back');
      changes.splice(Number(id) - 1, 1);
    }),
    hostChangesAfter: vi.fn(async (_eventId: string, _changeId: string) =>
      since.map((c) => ({ ...c, at: NOW })),
    ),
    openings: vi.fn(
      async () =>
        new Map<string, Opening>([
          [EVENT, { eventId: EVENT, spots: options.spots ?? 1, version: 1 }],
        ]),
    ),
    forEvents: vi.fn(async () => rows.map((r) => ({ ...r }))),
  };
  const write = vi.fn(async (_id: string, hostIds: string[]) => {
    calls.push('write');
    if (options.write) {
      await options.write();
    }
    written = true;
    event = { ...event, hostIds };
  });
  const read = vi.fn(async (_id: string) => {
    calls.push('read');
    if (written && options.after) {
      const answer = options.after(event);
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    }
    return event;
  });
  const writer = vi.fn(async () => {
    calls.push('writer');
    return write;
  });
  const deps = {
    store,
    read,
    writer,
    mayCohost: vi.fn(async (_id: string) => true),
    writesAllowed: () => options.allowed ?? true,
    alert: vi.fn(async (entry: LogEntry) => alerts.push(entry)),
    requestUrl: (id: string) => `https://site.test/request?id=${id}`,
    now: () => NOW,
  } satisfies ChangeHostsDeps;
  return {
    deps,
    store,
    read,
    write,
    writer,
    rows,
    calls,
    changes,
    since,
    alerts,
  };
}

async function down(): Promise<never> {
  throw new Error('down');
}

describe('acceptVolunteer', () => {
  it('adds the volunteer after the hosts already there, and checks it by reading back', async () => {
    const t = setup();
    expect(await acceptVolunteer(t.deps, ask(), HOST, 'See you there')).toBe(
      'done',
    );
    expect(t.calls).toEqual([
      'claim',
      'writer',
      'read',
      'baseline',
      'record',
      'read',
      'write',
      'read',
      'finish accepted',
    ]);
    expect(t.write.mock.calls).toEqual([[EVENT, [SECOND, HOST, ANN]]]);
    expect(t.changes).toEqual([
      { eventId: EVENT, memberId: ANN, action: 'add' },
    ]);
    expect(t.rows[0]).toMatchObject({
      status: 'accepted',
      decisionNote: 'See you there',
      failure: null,
    });
    expect(t.alerts).toEqual([]);
  });

  it('with writes off nothing is claimed, read or changed', async () => {
    const t = setup({ allowed: false });
    expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe(
      'not-enabled',
    );
    expect(t.calls).toEqual([]);
    expect(t.rows[0]).toEqual(ask());
  });

  it('a request that moved on is stale, another write in progress is busy', async () => {
    const stale = setup({ requests: [ask({ version: 2 })] });
    expect(await acceptVolunteer(stale.deps, ask(), HOST, null)).toBe('stale');
    const busy = setup({
      requests: [
        ask(),
        ask({ id: '8', meetupMemberId: BEN, status: 'accepting' }),
      ],
      spots: 2,
    });
    expect(await acceptVolunteer(busy.deps, ask(), HOST, null)).toBe('busy');
    expect(busy.write).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelled', live({ status: 'CANCELLED' })],
    ['cancelled', live({ status: 'DRAFT' })],
    ['started', live({ dateTime: NOW.toISOString() })],
    ['started', live({ status: 'PAST' })],
    ['full', live({ hostIds: ['1', '2', '3', '4', '5'] })],
  ] as const)(
    'says %s, writes nothing and gives the request back',
    async (code, event) => {
      const t = setup({ event });
      expect(await acceptVolunteer(t.deps, ask(), HOST, 'x')).toBe(code);
      expect(t.write).not.toHaveBeenCalled();
      expect(t.changes).toEqual([]);
      expect(t.rows[0]).toMatchObject({
        status: 'pending',
        decisionNote: null,
      });
      expect(t.alerts).toEqual([]);
    },
  );

  it('an event Meetup no longer has is cancelled', async () => {
    const t = setup();
    t.read.mockResolvedValue(undefined);
    expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe('cancelled');
    expect(t.rows[0].status).toBe('pending');
  });

  it.each(['read', 'openings', 'recordHostChange'] as const)(
    'a failed %s changes nothing on Meetup',
    async (what) => {
      const t = setup();
      if (what === 'read') {
        t.read.mockImplementation(down);
      } else {
        t.store[what].mockImplementation(down);
      }
      expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe(
        'unavailable',
      );
      expect(t.write).not.toHaveBeenCalled();
      expect(t.rows[0].status).toBe('pending');
    },
  );

  it('a spot already used by someone else, or closed since, is full', async () => {
    const used = setup({
      requests: [
        ask(),
        ask({ id: '8', meetupMemberId: BEN, status: 'accepted' }),
      ],
    });
    expect(await acceptVolunteer(used.deps, ask(), HOST, null)).toBe('full');
    const closed = setup({ spots: 0 });
    expect(await acceptVolunteer(closed.deps, ask(), HOST, null)).toBe('full');
    expect(used.write).not.toHaveBeenCalled();
    expect(closed.write).not.toHaveBeenCalled();
  });

  it('a co-host still to be added by hand keeps their place under 5 hosts', async () => {
    const t = setup({
      event: live({ hostIds: ['1', '2', '3', '4'] }),
      requests: [
        ask(),
        ask({ id: '8', meetupMemberId: BEN, status: 'needs_hand' }),
      ],
      spots: 2,
    });
    expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe('full');
  });

  it('two accepts for the last spot at once: one is added', async () => {
    const ben = ask({ id: '8', meetupMemberId: BEN });
    const t = setup({ requests: [ask(), ben] });
    const codes = await Promise.all([
      acceptVolunteer(t.deps, ask(), HOST, null),
      acceptVolunteer(t.deps, ben, SECOND, null),
    ]);
    expect(codes).toEqual(['done', 'busy']);
    expect(await acceptVolunteer(t.deps, ben, SECOND, null)).toBe('full');
    expect(t.write).toHaveBeenCalledTimes(1);
  });

  it('a volunteer Meetup already lists is accepted without a write, also at 5 hosts', async () => {
    const t = setup({ event: live({ hostIds: ['1', '2', '3', '4', ANN] }) });
    expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe('done');
    expect(t.write).not.toHaveBeenCalled();
    expect(t.changes).toEqual([]);
    expect(t.rows[0].status).toBe('accepted');
  });

  it.each([
    [
      'the volunteer is missing',
      (e: LiveEvent) => ({ ...e, hostIds: [SECOND, HOST] }),
    ],
    [
      'an earlier host is missing',
      (e: LiveEvent) => ({ ...e, hostIds: [HOST, ANN] }),
    ],
    ['the title changed', (e: LiveEvent) => ({ ...e, title: 'Other' })],
    ['the RSVP settings changed', (e: LiveEvent) => ({ ...e, rsvp: '{}' })],
    ['the event is gone', () => undefined],
    ['it cannot be read back', () => new Error('down')],
  ])('needs a hand, with an alert, when %s', async (_what, after) => {
    const t = setup({ after });
    expect(await acceptVolunteer(t.deps, ask(), HOST, 'Welcome')).toBe(
      'needs-hand',
    );
    expect(t.rows[0]).toMatchObject({
      status: 'needs_hand',
      decisionNote: 'Welcome',
    });
    expect(t.rows[0].failure).toBeTruthy();
    expect(t.write).toHaveBeenCalledTimes(1);
    expect(t.alerts).toHaveLength(1);
    const said = JSON.stringify(t.alerts);
    expect(said).toContain('https://site.test/request?id=7');
    expect(said).not.toContain('private note');
    expect(said).not.toContain('Welcome');
  });

  it('a refused write is never sent again, and says so without mentions', async () => {
    const mention = ask({ memberName: '@everyone <@&12345678901234567>' });
    const t = setup({ write: down, requests: [mention] });
    expect(await acceptVolunteer(t.deps, mention, HOST, null)).toBe(
      'needs-hand',
    );
    expect(t.write).toHaveBeenCalledTimes(1);
    expect(t.rows[0].status).toBe('needs_hand');
    const said = JSON.stringify(t.alerts);
    expect(said).not.toMatch(/@everyone|<@&/);
    expect(t.alerts[0].fields?.[0].value).toBe('Sample \\*dinner\\*');
  });

  it('Retry after a crash finds the volunteer listed: no second write, and the note stays', async () => {
    const stuck = ask({
      status: 'accepting',
      decisionNote: 'kept',
      updatedAt: new Date(NOW.getTime() - STUCK_CLAIM_MS - 1),
    });
    const t = setup({
      event: live({ hostIds: [SECOND, HOST, ANN] }),
      requests: [stuck],
    });
    expect(await acceptVolunteer(t.deps, stuck, HOST)).toBe('done');
    expect(t.write).not.toHaveBeenCalled();
    expect(t.rows[0]).toMatchObject({
      status: 'accepted',
      decisionNote: 'kept',
    });
  });

  it('a fresh claim is not taken over', async () => {
    const fresh = ask({ status: 'accepting', updatedAt: NOW });
    const t = setup({ requests: [fresh] });
    expect(await acceptVolunteer(t.deps, fresh, HOST)).toBe('stale');
  });

  it('Retry while Meetup is down still needs a hand, with the same reason', async () => {
    const waiting = ask({ status: 'needs_hand', failure: 'It broke.' });
    const t = setup({ requests: [waiting] });
    t.read.mockImplementation(down);
    expect(await acceptVolunteer(t.deps, waiting, HOST)).toBe('unavailable');
    expect(t.rows[0]).toMatchObject({
      status: 'needs_hand',
      failure: 'It broke.',
    });
  });

  it.each([
    ['cannot be saved', async () => down()],
    ['moved to a copy meanwhile', async () => undefined],
  ] as const)(
    'added, but the request %s: staff are told, and the volunteer is not told until it is finished',
    async (_what, broken) => {
      const t = setup();
      t.store.finish.mockImplementation(broken);
      // 'done' would tell them now, and the finish tick again.
      expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe(
        'needs-hand',
      );
      expect(t.alerts).toHaveLength(1);
      expect(JSON.stringify(t.alerts)).toContain('added on Meetup');
      expect(t.write).toHaveBeenCalledTimes(1);
    },
  );

  it('an alert that fails changes nothing', async () => {
    const t = setup({ write: down });
    t.deps.alert.mockImplementation(down);
    expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe('needs-hand');
  });
});

describe('removeCohost', () => {
  const taken = ask({ status: 'accepted', decisionNote: 'kept' });
  const withAnn = live({ hostIds: [SECOND, ANN, HOST] });

  it('removes only that person', async () => {
    const t = setup({ event: withAnn, requests: [taken] });
    expect(await removeCohost(t.deps, taken, HOST, 'removed')).toBe('done');
    expect(t.write.mock.calls).toEqual([[EVENT, [SECOND, HOST]]]);
    expect(t.changes).toEqual([
      { eventId: EVENT, memberId: ANN, action: 'remove' },
    ]);
    expect(t.rows[0]).toMatchObject({
      status: 'removed',
      decisionNote: 'kept',
    });
  });

  it('stepping down is saved as that; someone already gone needs no write', async () => {
    const t = setup({ requests: [taken] });
    expect(await removeCohost(t.deps, taken, ANN, 'stepped_down')).toBe('done');
    expect(t.write).not.toHaveBeenCalled();
    expect(t.rows[0].status).toBe('stepped_down');
  });

  it.each(['pending', 'withdrawn', 'declined'] as const)(
    'refuses anyone the site did not add: %s',
    async (status) => {
      const other = ask({ status });
      const t = setup({ event: withAnn, requests: [other] });
      expect(await removeCohost(t.deps, other, HOST, 'removed')).toBe('stale');
      expect(t.calls).toEqual([]);
    },
  );

  it.each([
    ['not-enabled', withAnn, false],
    ['started', live({ ...withAnn, dateTime: NOW.toISOString() }), true],
    ['cancelled', live({ ...withAnn, status: 'CANCELLED' }), true],
  ] as const)(
    '%s: they stay a co-host, and nothing is written',
    async (code, event, allowed) => {
      const t = setup({ event, requests: [taken], allowed });
      expect(await removeCohost(t.deps, taken, HOST, 'removed')).toBe(code);
      expect(t.write).not.toHaveBeenCalled();
      expect(t.rows[0].status).toBe('accepted');
    },
  );

  it('unreadable: they stay a co-host', async () => {
    const t = setup({ event: withAnn, requests: [taken] });
    t.read.mockImplementation(down);
    expect(await removeCohost(t.deps, taken, HOST, 'removed')).toBe(
      'unavailable',
    );
    expect(t.rows[0].status).toBe('accepted');
  });

  it('never leaves an event without a host', async () => {
    const t = setup({ event: live({ hostIds: [ANN] }), requests: [taken] });
    expect(await removeCohost(t.deps, taken, ANN, 'stepped_down')).toBe(
      'needs-hand',
    );
    expect(t.write).not.toHaveBeenCalled();
    expect(t.rows[0].status).toBe('accepted');
  });

  it.each([
    [
      'they are still listed',
      (e: LiveEvent) => ({ ...e, hostIds: withAnn.hostIds }),
    ],
    ['another host is gone', (e: LiveEvent) => ({ ...e, hostIds: [HOST] })],
    ['the RSVP settings changed', (e: LiveEvent) => ({ ...e, rsvp: '{}' })],
    ['it cannot be read back', () => new Error('down')],
  ])(
    'stays accepted with the reason and an alert when %s',
    async (_w, after) => {
      const t = setup({ event: withAnn, requests: [taken], after });
      expect(await removeCohost(t.deps, taken, HOST, 'removed')).toBe(
        'needs-hand',
      );
      expect(t.rows[0].status).toBe('accepted');
      expect(t.rows[0].failure).toBeTruthy();
      expect(t.alerts).toHaveLength(1);
    },
  );
});

/** What the event was before the first try, as the claim keeps it. */
const BEFORE: HostBaseline = {
  hostIds: [SECOND, HOST],
  title: 'Sample *dinner*',
  rsvp: '{"limit":12}',
};
const unfinished = (over: Partial<CohostRequest> = {}) =>
  ask({
    status: 'needs_hand',
    failure: 'It broke.',
    baseline: BEFORE,
    ...over,
  });
const stuckFor = (status: CohostStatus, over: Partial<CohostRequest> = {}) =>
  ask({
    status,
    baseline: BEFORE,
    updatedAt: new Date(NOW.getTime() - STUCK_CLAIM_MS - 1),
    ...over,
  });

describe('who may be added', () => {
  it.each([
    ['a new request', ask()],
    ['Retry', unfinished()],
    ['a stuck request', stuckFor('accepting')],
  ])(
    '%s: someone who may not co-host now is refused without a claim, a reason or an alert',
    async (_what, request) => {
      const t = setup({ requests: [request] });
      t.deps.mayCohost.mockResolvedValue(false);
      expect(await acceptVolunteer(t.deps, request, HOST, null)).toBe(
        'not-now',
      );
      expect(t.calls).toEqual([]);
      expect(t.rows[0]).toEqual(request);
      expect(t.alerts).toEqual([]);
    },
  );

  it('that cannot be read: unavailable, nothing claimed', async () => {
    const t = setup();
    t.deps.mayCohost.mockImplementation(down);
    expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe(
      'unavailable',
    );
    expect(t.calls).toEqual([]);
  });

  it('is never asked for removing or stepping down', async () => {
    const taken = ask({ status: 'accepted' });
    const t = setup({
      event: live({ hostIds: [SECOND, ANN] }),
      requests: [taken],
    });
    t.deps.mayCohost.mockResolvedValue(false);
    expect(await removeCohost(t.deps, taken, ANN, 'stepped_down')).toBe('done');
    expect(t.deps.mayCohost).not.toHaveBeenCalled();
  });
});

describe('the write is as close as possible to the read before it', () => {
  it('sends the hosts of the last read, with nothing between the two', async () => {
    const t = setup();
    t.read.mockResolvedValueOnce(live());
    t.read.mockResolvedValueOnce(live({ hostIds: [SECOND, HOST, BEN] }));
    expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe('done');
    expect(t.write.mock.calls).toEqual([[EVENT, [SECOND, HOST, BEN, ANN]]]);
    // What is checked later is what was there right before the write.
    expect(t.store.saveBaseline.mock.lastCall?.[2].hostIds).toEqual([
      SECOND,
      HOST,
      BEN,
    ]);
  });

  it('no organizer login: nothing is read, recorded or written', async () => {
    const t = setup();
    t.writer.mockImplementation(down);
    expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe(
      'unavailable',
    );
    expect(t.write).not.toHaveBeenCalled();
    expect(t.changes).toEqual([]);
    expect(t.rows[0].status).toBe('pending');
  });

  it('a request that moved to a copy of the event is not written', async () => {
    const t = setup();
    t.store.saveBaseline.mockResolvedValue(false);
    expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe('stale');
    expect(t.write).not.toHaveBeenCalled();
    expect(t.changes).toEqual([]);
  });

  it.each([
    ['full', live({ hostIds: ['1', '2', '3', '4', '5'] })],
    ['cancelled', undefined],
  ])(
    'the second read says %s: nothing is written, and the change is taken back',
    async (code, second) => {
      const t = setup();
      t.read.mockResolvedValueOnce(live());
      t.read.mockResolvedValueOnce(second);
      expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe(code);
      expect(t.write).not.toHaveBeenCalled();
      expect(t.calls).toContain('record');
      expect(t.changes).toEqual([]);
      expect(t.rows[0]).toMatchObject({ status: 'pending', baseline: null });
    },
  );

  it('removing: same order, and the last read decides', async () => {
    const taken = ask({ status: 'accepted' });
    const t = setup({
      event: live({ hostIds: [SECOND, ANN] }),
      requests: [taken],
    });
    t.read.mockResolvedValueOnce(live({ hostIds: [SECOND, ANN] }));
    t.read.mockResolvedValueOnce(live({ hostIds: [ANN] }));
    expect(await removeCohost(t.deps, taken, HOST, 'removed')).toBe(
      'needs-hand',
    );
    expect(t.write).not.toHaveBeenCalled();
    expect(t.changes).toEqual([]);
    // The two mocked reads are not in the list.
    expect(t.calls.slice(0, 4)).toEqual([
      'claim',
      'writer',
      'baseline',
      'record',
    ]);
  });
});

describe('Retry compares with the event before the first try', () => {
  const listed = [SECOND, HOST, ANN];

  it('keeps what it needs when the first try goes wrong', async () => {
    const t = setup({ after: () => new Error('down') });
    await acceptVolunteer(t.deps, ask(), HOST, null);
    expect(t.rows[0]).toMatchObject({ status: 'needs_hand', baseline: BEFORE });
  });

  it('all as before: accepted, and nothing is kept', async () => {
    const t = setup({
      event: live({ hostIds: listed }),
      requests: [unfinished()],
    });
    expect(await acceptVolunteer(t.deps, unfinished(), HOST)).toBe('done');
    expect(t.rows[0]).toMatchObject({ status: 'accepted', baseline: null });
  });

  it.each([
    ['a host is lost', live({ hostIds: [HOST, ANN] }), /no longer listed/],
    ['the title', live({ hostIds: listed, title: 'Other' }), /title or RSVP/],
    ['the RSVP settings', live({ hostIds: listed, rsvp: '{}' }), /RSVP/],
  ])(
    'still needs a hand however often it is tried: %s',
    async (_what, event, reason) => {
      const t = setup({ event, requests: [unfinished()] });
      expect(await acceptVolunteer(t.deps, unfinished(), HOST)).toBe(
        'needs-hand',
      );
      const again = { ...t.rows[0] };
      expect(await acceptVolunteer(t.deps, again, HOST)).toBe('needs-hand');
      expect(t.rows[0]).toMatchObject({
        status: 'needs_hand',
        baseline: BEFORE,
      });
      expect(t.rows[0].failure).toMatch(reason);
      expect(t.write).not.toHaveBeenCalled();
      // Staff heard of it the first time.
      expect(t.alerts).toEqual([]);
    },
  );

  it('a crash between the write and the check: compared, and staff are told', async () => {
    const t = setup({
      event: live({ hostIds: [HOST, ANN] }),
      requests: [stuckFor('accepting')],
    });
    expect(await acceptVolunteer(t.deps, stuckFor('accepting'), HOST)).toBe(
      'needs-hand',
    );
    expect(t.rows[0].failure).toMatch(/no longer listed/);
    expect(t.alerts).toHaveLength(1);
  });

  it('adding them on a retry does not hide a host lost before it', async () => {
    const t = setup({
      event: live({ hostIds: [HOST] }),
      requests: [unfinished()],
    });
    expect(await acceptVolunteer(t.deps, unfinished(), HOST)).toBe(
      'needs-hand',
    );
    expect(t.write.mock.calls).toEqual([[EVENT, [HOST, ANN]]]);
    expect(t.rows[0].failure).toMatch(/no longer listed/);
    expect(t.rows[0].baseline).toEqual(BEFORE);
  });

  it.each([
    ['cancelled', live({ status: 'CANCELLED' })],
    ['full', live({ hostIds: ['1', '2', '3', '4', '5'] })],
  ])(
    'one that stops early (%s) keeps its reason and what to compare with',
    async (code, event) => {
      const t = setup({ event, requests: [unfinished()] });
      expect(await acceptVolunteer(t.deps, unfinished(), HOST)).toBe(code);
      expect(t.rows[0]).toMatchObject({
        status: 'needs_hand',
        failure: 'It broke.',
        baseline: BEFORE,
      });
    },
  );
});

describe('acceptAsItIs', () => {
  it('accepts the event as it is now, without a write', async () => {
    const t = setup({
      event: live({ hostIds: [ANN], title: 'New name' }),
      requests: [unfinished()],
    });
    expect(await acceptAsItIs(t.deps, unfinished(), HOST)).toBe('done');
    expect(t.rows[0]).toMatchObject({
      status: 'accepted',
      failure: null,
      decidedBy: HOST,
    });
    expect(t.write).not.toHaveBeenCalled();
  });

  it('only when Meetup lists the volunteer', async () => {
    const t = setup({ requests: [unfinished()] });
    expect(await acceptAsItIs(t.deps, unfinished(), HOST)).toBe('not-listed');
    expect(t.rows[0]).toEqual(unfinished());
  });

  it('changes nothing when the event, or whether they may, cannot be read', async () => {
    const t = setup({ requests: [unfinished()] });
    t.read.mockImplementation(down);
    expect(await acceptAsItIs(t.deps, unfinished(), HOST)).toBe('unavailable');
    t.deps.mayCohost.mockImplementation(down);
    expect(await acceptAsItIs(t.deps, unfinished(), HOST)).toBe('unavailable');
    t.deps.mayCohost.mockResolvedValue(false);
    expect(await acceptAsItIs(t.deps, unfinished(), HOST)).toBe('not-now');
    expect(t.rows[0]).toEqual(unfinished());
  });

  it('a request that moved on is stale', async () => {
    const t = setup({
      event: live({ hostIds: [ANN] }),
      requests: [unfinished({ version: 2 })],
    });
    expect(await acceptAsItIs(t.deps, unfinished(), HOST)).toBe('stale');
  });
});

describe('closeUnfinished', () => {
  it('not by someone Meetup no longer lists as a host', async () => {
    const t = setup({
      event: live({ hostIds: [SECOND] }),
      requests: [unfinished()],
    });
    expect(
      await closeUnfinished(t.deps, unfinished(), 'declined', HOST, null),
    ).toBe('not-host');
    expect(t.rows[0]).toEqual(unfinished());
  });

  it.each([
    ['declined', HOST, 'Sorry'],
    ['withdrawn', ANN, null],
  ] as const)(
    '%s when Meetup does not list them',
    async (status, actor, note: string | null) => {
      const t = setup({ requests: [unfinished()] });
      expect(
        await closeUnfinished(t.deps, unfinished(), status, actor, note),
      ).toBe('done');
      expect(t.rows[0]).toMatchObject({ status, decisionNote: note });
    },
  );

  it('not while Meetup lists them, or cannot be read', async () => {
    const t = setup({
      event: live({ hostIds: [HOST, ANN] }),
      requests: [unfinished()],
    });
    const run = () =>
      closeUnfinished(t.deps, unfinished(), 'declined', HOST, null);
    expect(await run()).toBe('still-host');
    t.read.mockImplementation(down);
    expect(await run()).toBe('unavailable');
    expect(t.rows[0]).toEqual(unfinished());
  });

  it('a Retry that started meanwhile wins', async () => {
    const t = setup({ requests: [unfinished({ version: 2 })] });
    expect(
      await closeUnfinished(t.deps, unfinished(), 'withdrawn', ANN, null),
    ).toBe('stale');
  });
});

describe('removing someone who still needs a hand', () => {
  const withAnn = live({ hostIds: [SECOND, HOST, ANN] });

  it.each([
    ['needs a hand', unfinished()],
    ['is stuck being added', stuckFor('accepting')],
    ['is stuck being removed', stuckFor('removing')],
  ])('works when the request %s', async (_what, request) => {
    const t = setup({ event: withAnn, requests: [request] });
    expect(await removeCohost(t.deps, request, HOST, 'removed')).toBe('done');
    expect(t.write.mock.calls).toEqual([[EVENT, [SECOND, HOST]]]);
    expect(t.rows[0]).toMatchObject({ status: 'removed', baseline: null });
  });

  it.each(['accepting', 'removing'] as const)(
    'not while the change is still running: %s',
    async (status) => {
      const fresh = ask({ status });
      const t = setup({ event: withAnn, requests: [fresh] });
      expect(await removeCohost(t.deps, fresh, HOST, 'removed')).toBe('stale');
    },
  );

  it('one that stops early is not called accepted', async () => {
    const t = setup({ event: withAnn, requests: [unfinished()] });
    t.read.mockImplementation(down);
    expect(await removeCohost(t.deps, unfinished(), HOST, 'removed')).toBe(
      'unavailable',
    );
    expect(t.rows[0]).toMatchObject({
      status: 'needs_hand',
      failure: 'It broke.',
      baseline: BEFORE,
    });
  });

  it('a second Remove that stops early keeps the reason of the first', async () => {
    const failed = ask({ status: 'accepted', failure: 'Still listed.' });
    const t = setup({ event: withAnn, requests: [failed] });
    t.read.mockImplementation(down);
    expect(await removeCohost(t.deps, failed, HOST, 'removed')).toBe(
      'unavailable',
    );
    expect(t.rows[0]).toMatchObject({
      status: 'accepted',
      failure: 'Still listed.',
    });
  });

  it('after a crash: gone, and staff are told if a host was lost too', async () => {
    const stuck = stuckFor('removing');
    const t = setup({ event: live({ hostIds: [HOST] }), requests: [stuck] });
    expect(await removeCohost(t.deps, stuck, HOST, 'removed')).toBe('done');
    expect(t.rows[0].status).toBe('removed');
    expect(JSON.stringify(t.alerts)).toContain('no longer listed');
  });
});

it('a request given back to waiting has no old answer on it', async () => {
  const again = stuckFor('accepting', { baseline: null, decisionNote: 'Yes' });
  const t = setup({
    event: live({ hostIds: ['1', '2', '3', '4', '5'] }),
    requests: [again],
  });
  expect(await acceptVolunteer(t.deps, again, HOST)).toBe('full');
  expect(t.rows[0]).toMatchObject({ status: 'pending', decisionNote: null });
});

describe('cohostWritesFromEnv', () => {
  const allows = (value: string | undefined, id = EVENT) =>
    cohostWritesFromEnv({ COHOST_WRITE_EVENTS: value })(id);

  it('unset or empty is none', () => {
    expect(cohostWritesFromEnv({})(EVENT)).toBe(false);
    for (const value of ['', '  ', ',', ' , ']) {
      expect(allows(value)).toBe(false);
      expect(allows(value, '')).toBe(false);
    }
  });

  it('all is every event', () => {
    expect(allows('all')).toBe(true);
    expect(allows(' all ')).toBe(true);
  });

  it('a list is exactly those events', () => {
    expect(allows(`1, ${EVENT}`)).toBe(true);
    expect(allows('311111')).toBe(false);
    expect(allows(`${EVENT}0`)).toBe(false);
    expect(allows('all,1')).toBe(false);
  });
});

describe('a removal that did not finish', () => {
  const withAnn = live({ hostIds: [SECOND, HOST, ANN] });
  const stuck = stuckFor('removing', { leaving: 'stepped_down' });

  it('tried again and stopped early, nobody can put them back', async () => {
    const t = setup({ event: withAnn, requests: [stuck] });
    t.read.mockImplementationOnce(down);
    expect(await removeCohost(t.deps, stuck, HOST, 'removed')).toBe(
      'unavailable',
    );
    const left = { ...t.rows[0] };
    expect(left).toMatchObject({
      status: 'needs_hand',
      leaving: 'stepped_down',
    });
    expect(await acceptVolunteer(t.deps, left, HOST)).toBe('stale');
    expect(t.write).not.toHaveBeenCalled();
    // Whoever finishes it, they are the one who left.
    expect(await removeCohost(t.deps, left, HOST, 'removed')).toBe('done');
    expect(t.write.mock.calls).toEqual([[EVENT, [SECOND, HOST]]]);
    expect(t.rows[0].status).toBe('stepped_down');
  });

  it('is remembered from the first try', async () => {
    const taken = ask({ status: 'accepted' });
    const t = setup({ event: withAnn, requests: [taken] });
    t.read.mockImplementation(down);
    await removeCohost(t.deps, taken, HOST, 'removed');
    expect(t.rows[0]).toMatchObject({ status: 'accepted', leaving: 'removed' });
  });

  it('with writes off it ends once Meetup no longer lists them, and never writes', async () => {
    const left = unfinished({ leaving: 'removed' });
    const listed = setup({ event: withAnn, requests: [left], allowed: false });
    expect(await removeCohost(listed.deps, left, HOST, 'removed')).toBe(
      'not-enabled',
    );
    expect(listed.write).not.toHaveBeenCalled();
    expect(listed.changes).toEqual([]);
    expect(listed.rows[0].status).toBe('needs_hand');
    const gone = setup({ requests: [left], allowed: false });
    expect(await removeCohost(gone.deps, left, HOST, 'removed')).toBe('done');
    expect(gone.write).not.toHaveBeenCalled();
    expect(gone.rows[0].status).toBe('removed');
  });

  it('one that moved to a copy of the event tells staff to look there', async () => {
    const taken = ask({ status: 'accepted' });
    const t = setup({ event: withAnn, requests: [taken] });
    t.store.finish.mockResolvedValue(undefined);
    await removeCohost(t.deps, taken, HOST, 'removed');
    expect(JSON.stringify(t.alerts)).toContain('new event');
  });
});

describe('Retry allows for what the site itself changed since the first try', () => {
  const before = { ...BEFORE, hostIds: [SECOND, HOST, BEN], lastChange: '4' };
  const mine = unfinished({ baseline: before });
  const change = (action: 'add' | 'remove', memberId = BEN) => ({
    eventId: EVENT,
    memberId,
    action,
  });
  const run = async (
    hostIds: string[],
    since: ReturnType<typeof change>[],
    others: CohostRequest[] = [],
  ) => {
    const t = setup({ event: live({ hostIds }), requests: [mine, ...others] });
    t.since.push(...since);
    const code = await acceptVolunteer(t.deps, mine, HOST);
    return { ...t, code };
  };

  it('a co-host the site removed is not a lost host', async () => {
    const listed = await run([SECOND, HOST, ANN], [change('remove')]);
    expect(listed.code).toBe('done');
    expect(listed.store.hostChangesAfter.mock.calls).toEqual([[EVENT, '4']]);
    // Also when they still have to be added.
    expect((await run([SECOND, HOST], [change('remove')])).code).toBe('done');
  });

  it('a host lost any other way still is', async () => {
    for (const [hosts, since] of [
      [[SECOND, HOST, ANN], []],
      [[HOST, ANN], [change('remove')]],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- one case after another
      const t = await run([...hosts], [...since]);
      expect(t.code).toBe('needs-hand');
      expect(t.rows[0].failure).toMatch(/no longer listed/);
    }
  });

  it('a co-host the site added since counts, once that is known to have worked', async () => {
    const CAT = '5003';
    const added = [change('add', CAT)];
    const cat = (status: CohostStatus) =>
      ask({ id: '8', meetupMemberId: CAT, status });
    const hosts = [SECOND, HOST, BEN, ANN];
    expect((await run(hosts, added, [cat('accepted')])).code).toBe(
      'needs-hand',
    );
    expect((await run(hosts, added, [cat('needs_hand')])).code).toBe('done');
  });

  it('that cannot be read: nothing is sent, and it still needs a hand', async () => {
    const t = setup({ requests: [mine] });
    t.store.hostChangesAfter.mockImplementation(down);
    expect(await acceptVolunteer(t.deps, mine, HOST)).toBe('unavailable');
    expect(t.write).not.toHaveBeenCalled();
    expect(t.rows[0]).toMatchObject({ status: 'needs_hand', baseline: before });
  });
});
