import { describe, expect, it, vi } from 'vitest';

import {
  ChangeHostsDeps,
  STUCK_CLAIM_MS,
  acceptVolunteer,
  cohostWritesFromEnv,
  removeCohost,
} from '../../../src/lib/hostingPath/changeHosts.js';
import type { LiveEvent } from '../../../src/lib/hostingPath/liveEvent.js';
import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import type {
  CohostRequest,
  CohostStatus,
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
  const changes: Omit<SiteHostChange, 'at'>[] = [];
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
      ) => {
        const row = rows.find((r) => r.id === id);
        const from: CohostStatus[] =
          to === 'accepting' ? ['pending', 'needs_hand'] : ['accepted'];
        if (
          row?.version !== version ||
          !(
            from.includes(row.status) ||
            (row.status === to && row.updatedAt < stuckBefore)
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
          version: version + 1,
          ...(extra.note === undefined ? {} : { decisionNote: extra.note }),
        });
        return { ...row };
      },
    ),
    recordHostChange: vi.fn(async (change: Omit<SiteHostChange, 'at'>) => {
      calls.push('record');
      changes.push(change);
    }),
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
  const deps = {
    store,
    read,
    write,
    writesAllowed: () => options.allowed ?? true,
    alert: vi.fn(async (entry: LogEntry) => alerts.push(entry)),
    requestUrl: (id: string) => `https://site.test/request?id=${id}`,
    now: () => NOW,
  } satisfies ChangeHostsDeps;
  return { deps, store, read, write, rows, calls, changes, alerts };
}

const down = async (): Promise<never> => {
  throw new Error('down');
};

describe('acceptVolunteer', () => {
  it('adds the volunteer after the hosts already there, and checks it by reading back', async () => {
    const t = setup();
    expect(await acceptVolunteer(t.deps, ask(), HOST, 'See you there')).toBe(
      'done',
    );
    expect(t.calls).toEqual([
      'claim',
      'read',
      'record',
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

  it.each([down, async () => undefined])(
    'added but not saved: staff are told, and nobody says it was refused',
    async (broken) => {
      const t = setup();
      t.store.finish.mockImplementation(broken);
      expect(await acceptVolunteer(t.deps, ask(), HOST, null)).toBe('done');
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

  it.each(['pending', 'needs_hand', 'declined'] as const)(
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
