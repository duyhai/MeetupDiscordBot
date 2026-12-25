import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SuspensionPageRow,
  SuspensionState,
} from '../../../src/lib/repositories/postgresSuspensionRepository.js';
import {
  DashboardPageDeps,
  registerAllProtectedRoutes,
} from '../../../src/web/routes/dashboardPages.js';
import type { SuspensionReview } from '../../../src/lib/suspensions/add.js';
import type { DateEditCode } from '../../../src/lib/suspensions/dateEdit.js';
import { isDateEditResult } from '../../../src/web/routes/suspensions.js';
import { ORIGIN, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  fakeOrganizerDeps,
  fakePageDeps,
  fakeSuspensionActions,
  fakeSuspensions,
  suspensionRow,
} from './pageFakes.js';

afterEach(closeServers);

const PAGE = '/dashboard/suspensions';

async function setup(
  rows: Partial<Record<SuspensionState, SuspensionPageRow[]>> = {
    active: [suspensionRow()],
  },
  pages: Partial<DashboardPageDeps> = {},
  now: Date = PAGE_NOW,
) {
  const reader = fakeSuspensions(rows);
  const { req } = await makeApp({
    now: () => now.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          now: () => now,
          suspensions: async () => reader,
          ...pages,
        }),
      }),
  });
  const cookie = await signIn(req);
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  return { reader, get };
}

/** Page text with tags dropped and whitespace collapsed, for sentence checks. */
const words = (body: string) =>
  body
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const tbodyRows = (body: string) => {
  const tbody = /<tbody>([\s\S]*?)<\/tbody>/.exec(body)?.[1] ?? '';
  return tbody.match(/<tr>/g)?.length ?? 0;
};

describe('suspension records page', () => {
  it('defaults to active and passes Pacific today', async () => {
    // 11:30pm PDT on Sept 30: UTC has already rolled over to Oct 1.
    const { reader, get } = await setup(
      undefined,
      {},
      new Date('2026-10-01T06:30:00Z'),
    );
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(reader.listPage).toHaveBeenCalledWith({
      state: 'active',
      today: '2026-09-30',
      offset: 0,
      limit: 50,
    });
    expect(reader.countByState).toHaveBeenCalledWith('2026-09-30');
    expect(words(res.text)).toContain(
      'Same split as /meetup_list_suspensions: active through the last suspended day, Pacific time.',
    );
  });

  it('junk state falls back to active', async () => {
    const { reader, get } = await setup();
    for (const q of ['?state=everything', '?state=', '?state[]=voided']) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await get(`${PAGE}${q}`);
      expect(res.status, q).toBe(200);
      expect(reader.listPage, q).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: 'active' }),
      );
    }
  });

  it('shows each tab with its count, linking the other tabs', async () => {
    const { reader, get } = await setup({
      active: [suspensionRow(), suspensionRow()],
      past: [suspensionRow()],
      voided: [],
    });
    const res = await get(`${PAGE}?state=past`);
    expect(reader.listPage).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'past' }),
    );
    const text = words(res.text);
    expect(text).toContain('Active (2)');
    expect(text).toContain('Past (1)');
    expect(text).toContain('Voided (0)');
    expect(res.text).toContain('href="/dashboard/suspensions?state=active"');
    expect(res.text).toContain('href="/dashboard/suspensions?state=voided"');
    expect(text).not.toContain('Same split as');
  });

  it('shows a record: id, member, dates, duration and notes', async () => {
    const { get } = await setup({
      active: [
        suspensionRow({
          id: 42,
          memberId: '123456',
          memberName: 'Alice',
          suspendedAt: new Date('2026-09-15T00:00:00Z'),
          durationDays: 60,
          lastDay: '2026-11-13',
          notes: 'third no-show',
        }),
      ],
    });
    const res = await get(PAGE);
    const text = words(res.text);
    expect(text).toContain('#42');
    expect(text).toContain('Alice');
    expect(text).toContain('2026-09-15 through 2026-11-13');
    expect(text).toContain('60 days');
    expect(text).toContain('third no-show');
    expect(res.text).toContain('href="https://www.meetup.com/members/123456/"');
    expect(res.text).toContain(
      'href="/dashboard/no-show-history/members/123456"',
    );
    // Active rows have no void columns.
    expect(text).not.toContain('Voided by');
  });

  it('marks a record whose date was not recorded, in its Suspended cell only', async () => {
    const { get } = await setup({
      past: [
        suspensionRow({ id: 7, dateEstimated: true }),
        suspensionRow({ id: 8 }),
        // Anything but true is unmarked.
        suspensionRow({ id: 9, dateEstimated: 'yes' as unknown as boolean }),
      ],
      // A voided record counts nowhere: no badge, flagged or not.
      voided: [
        suspensionRow({
          id: 10,
          dateEstimated: true,
          voidedAt: new Date('2026-11-20T02:00:00Z'),
          voidedBy: '223456789012345678',
          voidReason: 'duplicate',
        }),
      ],
    });
    const voided = await get(`${PAGE}?state=voided`);
    expect(voided.status).toBe(200);
    expect(words(voided.text)).toContain('#10');
    expect(voided.text).not.toContain('Date not recorded');
    const res = await get(`${PAGE}?state=past`);
    expect(res.status).toBe(200);
    const rows = [...res.text.matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
      .map((m) => m[1])
      .filter((r) => r.includes('data-label="Record"'));
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => words(r).includes('Date not recorded'))).toEqual([
      true,
      false,
      false,
    ]);
    const cell = /<td data-label="Suspended"[^>]*>([\s\S]*?)<\/td>/.exec(
      rows[0],
    )?.[1];
    expect(words(cell ?? '')).toContain(
      '2026-09-01 through 2026-09-30 Date not recorded',
    );
  });

  it('names: the stored name, then the linked name, then the id', async () => {
    const { get } = await setup({
      active: [
        suspensionRow({
          memberId: '111',
          memberName: 'Stored Sam',
          linkedName: 'Linked Lin',
        }),
        suspensionRow({
          memberId: '222',
          memberName: null,
          linkedName: 'Linked Lou',
          linkedDiscordId: '323456789012345678',
        }),
        suspensionRow({ memberId: '333', memberName: null, linkedName: null }),
      ],
    });
    const res = await get(PAGE);
    const text = words(res.text);
    expect(text).toContain('Stored Sam');
    expect(text).not.toContain('Linked Lin');
    expect(text).toContain('Linked Lou');
    expect(res.text).toContain('<bdi>333</bdi>');
    expect(res.text).toContain(
      'href="https://discord.com/users/323456789012345678"',
    );
  });

  it('shows void reason and who voided', async () => {
    const { get } = await setup({
      voided: [
        suspensionRow({
          voidedAt: new Date('2026-09-03T02:00:00Z'),
          voidedBy: '123456789012345678',
          voidReason: '<b>x</b>',
        }),
        suspensionRow({
          voidedAt: new Date('2026-09-02T02:00:00Z'),
          voidedBy: 'not-a-discord-id',
          voidReason: 'typo‮',
        }),
      ],
    });
    const res = await get(`${PAGE}?state=voided`);
    expect(res.status).toBe(200);
    expect(res.text).toContain(
      'href="https://discord.com/users/123456789012345678"',
    );
    expect(res.text).toContain('<bdi>&lt;b&gt;x&lt;/b&gt;</bdi>');
    expect(res.text).not.toContain('<b>x</b>');
    expect(res.text).toContain('<bdi>typo‮</bdi>');
    expect(res.text).not.toContain('not-a-discord-id');
    const text = words(res.text);
    // 7pm PDT on Sept 2.
    expect(text).toContain('Sep 2, 2026 7:00 PM');
    expect(text).toContain('staff member');
  });

  it('names who voided, from the staff name lookup (Hai, 2026-11-17)', async () => {
    const { get } = await setup(
      {
        voided: [
          suspensionRow({
            voidedAt: new Date('2026-09-03T02:00:00Z'),
            voidedBy: '123456789012345678',
          }),
        ],
      },
      { staffNames: async () => ({ '123456789012345678': 'Hai' }) },
    );
    const res = await get(`${PAGE}?state=voided`);
    expect(res.text).toContain('<bdi>Hai</bdi>');
    expect(res.text).not.toContain('>staff member<');
  });

  it('escapes names and notes', async () => {
    const { get } = await setup({
      active: [
        suspensionRow({
          memberName: '<script>alert(1)</script>‮',
          notes: '"><img src=x onerror=alert(1)>',
        }),
      ],
    });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<script>alert(1)');
    expect(res.text).not.toContain('<img src=x');
    expect(res.text).toContain(
      '<bdi>&lt;script&gt;alert(1)&lt;/script&gt;‮</bdi>',
    );
    expect(res.text).toContain(
      '<bdi>&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</bdi>',
    );
  });

  it('member links only from digit ids', async () => {
    const { get } = await setup({
      active: [
        suspensionRow({
          memberId: 'abc',
          memberName: 'No Link',
          linkedDiscordId: '12',
        }),
      ],
    });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(words(res.text)).toContain('No Link');
    expect(res.text).not.toContain('meetup.com/members');
    expect(res.text).not.toContain('/no-show-history/members/');
    expect(res.text).not.toContain('discord.com/users/12"');
  });

  it('paginates at 50', async () => {
    const many = Array.from({ length: 120 }, () => suspensionRow());
    const { reader, get } = await setup({ past: many });
    const first = await get(`${PAGE}?state=past`);
    expect(tbodyRows(first.text)).toBe(50);
    expect(first.text).toContain(
      'href="/dashboard/suspensions?state=past&amp;page=2"',
    );
    const second = await get(`${PAGE}?state=past&page=2`);
    expect(reader.listPage).toHaveBeenLastCalledWith({
      state: 'past',
      today: '2026-10-05',
      offset: 50,
      limit: 50,
    });
    expect(tbodyRows(second.text)).toBe(50);
    expect(second.text).toContain(
      'href="/dashboard/suspensions?state=past&amp;page=1"',
    );
    const third = await get(`${PAGE}?state=past&page=3`);
    expect(tbodyRows(third.text)).toBe(20);
    expect(third.text).not.toContain('page=4');
  });

  it('says plainly when a tab is empty', async () => {
    const { get } = await setup({ active: [] });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(words(res.text)).toContain('No active suspensions.');
  });

  it('503 when the read fails, without details', async () => {
    const { get } = await setup(undefined, {
      suspensions: () => Promise.reject(new Error('password=hunter2')),
    });
    const res = await get(PAGE);
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('hunter2');
    expect(words(res.text)).toContain('Suspension records cannot be loaded');
  });

  it('503 when a query rejects', async () => {
    const reader = fakeSuspensions();
    reader.listPage.mockRejectedValue(new Error('connection reset'));
    const { get } = await setup(undefined, {
      suspensions: async () => reader,
    });
    const res = await get(PAGE);
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('connection reset');
  });

  it('503, not 500, when a row has the wrong shape', async () => {
    for (const bad of [
      { suspendedAt: 'not a date' as unknown as Date },
      { suspendedAt: new Date('nope') },
      { lastDay: 42 as unknown as string },
      { durationDays: '30' as unknown as number },
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one app at a time
      const { get } = await setup({ active: [suspensionRow(bad)] });
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await get(PAGE);
      expect(res.status, JSON.stringify(bad)).toBe(503);
    }
  });

  it('503 when a voided row lacks a valid voidedAt or a text field has the wrong type', async () => {
    const voided = (o: Partial<SuspensionPageRow>) =>
      suspensionRow({
        voidedAt: new Date('2026-09-02T17:00:00Z'),
        voidedBy: '123456789012345678',
        voidReason: 'dup',
        ...o,
      });
    const bad = <T>(v: unknown) => v as T;
    const cases: [SuspensionState, SuspensionPageRow][] = [
      ['voided', voided({ voidedAt: null })],
      ['voided', voided({ voidedAt: bad<Date>('2026-09-02T17:00:00Z') })],
      ['voided', voided({ voidedAt: new Date('nope') })],
      ['voided', voided({ voidReason: bad<string>(42) })],
      ['voided', voided({ voidedBy: bad<string>({ id: 1 }) })],
      ['active', suspensionRow({ notes: bad<string>(['x']) })],
      ['active', suspensionRow({ memberName: bad<string>(7) })],
      ['active', suspensionRow({ linkedName: bad<string>(true) })],
      ['active', suspensionRow({ linkedDiscordId: bad<string>(123) })],
    ];
    for (const [state, row] of cases) {
      // eslint-disable-next-line no-await-in-loop -- one app at a time
      const { get } = await setup({ [state]: [row] });
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await get(`${PAGE}?state=${state}`);
      expect(res.status, `${state} ${JSON.stringify(row)}`).toBe(503);
    }
    // undefined text fields are fine.
    const { get } = await setup({
      voided: [
        voided({
          notes: bad<string>(undefined),
          linkedName: bad<string>(undefined),
        }),
      ],
    });
    expect((await get(`${PAGE}?state=voided`)).status).toBe(200);
  });
});

describe('Edit date (Hai, 2026-11-17)', () => {
  const LEAD = '223456789012345678';

  async function editSetup(leader: boolean | Error = true) {
    const reader = fakeSuspensions(
      {
        active: [
          suspensionRow({
            id: 12,
            suspendedAt: new Date('2026-09-20T00:00:00Z'),
          }),
        ],
        past: [suspensionRow({ id: 13 })],
        voided: [
          suspensionRow({
            id: 14,
            voidedAt: new Date('2026-09-03T02:00:00Z'),
            voidedBy: LEAD,
          }),
        ],
      },
      [],
      [],
      [
        {
          recordId: 12,
          oldDay: '2026-09-22',
          newDay: '2026-09-20',
          oldDurationDays: 30,
          newDurationDays: 60,
          editedBy: LEAD,
          editedAt: new Date('2026-09-23T17:00:00Z'),
        },
        // A placeholder date confirmed as the real one: old and new agree.
        {
          recordId: 13,
          oldDay: '2026-09-01',
          newDay: '2026-09-01',
          oldDurationDays: 30,
          newDurationDays: 30,
          editedBy: LEAD,
          editedAt: new Date('2026-11-24T18:00:00Z'),
        },
      ],
    );
    const editDate = vi.fn(async () => ({ code: 'date-changed' as const }));
    const isLeadership = vi.fn(async () => {
      if (leader instanceof Error) {
        throw leader;
      }
      return leader;
    });
    const { req } = await makeApp({
      now: () => PAGE_NOW.getTime(),
      protectedRoutes: (r) =>
        registerAllProtectedRoutes(r, {
          organizer: fakeOrganizerDeps(),
          pages: fakePageDeps({
            suspensions: async () => reader,
            isLeadership,
            suspensionActions: { ...fakeSuspensionActions(), editDate },
            staffNames: async () => ({ [LEAD]: 'Hai' }),
          }),
        }),
    });
    const cookie = await signIn(req);
    const home = await req.get('/dashboard').set('Cookie', cookie);
    const token = /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '';
    const get = (path: string) => req.get(path).set('Cookie', cookie);
    const post = (path: string, body: Record<string, string>) =>
      req
        .post(path)
        .set('Cookie', cookie)
        .set('Origin', ORIGIN)
        .type('form')
        .send({ _csrf: token, ...body });
    return { get, post, editDate, isLeadership };
  }

  it('Leadership gets Edit date on active and past records, never on voided ones', async () => {
    const { get } = await editSetup(true);
    const active = await get(PAGE);
    expect(active.text).toContain('action="/dashboard/suspensions/12/date"');
    expect(active.text).toMatch(/name="date"[^>]*value="2026-09-20"/);
    expect(active.text).toContain('name="state" value="active"');
    const past = await get(`${PAGE}?state=past`);
    expect(past.text).toContain('action="/dashboard/suspensions/13/date"');
    expect(past.text).toContain('name="state" value="past"');
    const voided = await get(`${PAGE}?state=voided`);
    expect(voided.text).not.toContain('/date"');
  });

  it('a Moderator sees no Edit date', async () => {
    const { get } = await editSetup(false);
    expect((await get(PAGE)).text).not.toContain('Edit date');
  });

  it('shows the old date, the new one, who and when on the record', async () => {
    const { get } = await editSetup(false);
    const text = words((await get(PAGE)).text);
    expect(text).toContain(
      'Was 2026-09-22 (30 days), changed to 2026-09-20 (60 days) by Hai on Sep 23, 2026',
    );
  });

  it('a confirmed date reads as confirmed, not as a change', async () => {
    const { get } = await editSetup(false);
    const text = words((await get(`${PAGE}?state=past`)).text);
    expect(text).toContain(
      'Date confirmed as 2026-09-01 by Hai on Nov 24, 2026',
    );
    expect(text).not.toContain('changed to 2026-09-01');
  });

  it('POST: Leadership is asked live, the session user edits, back to the tab', async () => {
    const { post, editDate, isLeadership } = await editSetup(true);
    const res = await post('/dashboard/suspensions/12/date', {
      date: '2026-09-18',
      state: 'past',
      actor: '999999999999999999',
    });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      '/dashboard/suspensions?state=past&result=date-changed',
    );
    expect(isLeadership).toHaveBeenCalled();
    expect(editDate).toHaveBeenCalledWith({
      // The signed-in user (the harness's), never the form's actor field.
      actor: '123456789012345678',
      id: 12,
      date: '2026-09-18',
      leadershipConfirmed: true,
    });
  });

  it('POST: a Moderator or an unreachable Discord changes nothing', async () => {
    for (const [leader, code] of [
      [false, 'not-leadership'],
      [new Error('discord down'), 'leadership-unavailable'],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- one app at a time
      const { post, editDate } = await editSetup(leader);
      // eslint-disable-next-line no-await-in-loop
      const res = await post('/dashboard/suspensions/12/date', {
        date: '2026-09-18',
        state: '<b>',
      });
      expect(res.headers.location).toBe(
        `/dashboard/suspensions?state=active&result=${code}`,
      );
      expect(editDate).not.toHaveBeenCalled();
    }
  });

  it('POST: a junk id is a 404; a repeated date is invalid', async () => {
    const { post, editDate } = await editSetup(true);
    expect(
      (await post('/dashboard/suspensions/abc/date', { date: '2026-09-18' }))
        .status,
    ).toBe(404);
    const repeated = await post('/dashboard/suspensions/12/date', {
      date: ['2026-09-18', '2026-09-19'] as unknown as string,
    });
    expect(repeated.headers.location).toContain('result=invalid');
    expect(editDate).not.toHaveBeenCalled();
  });

  it.each([
    [
      'overlaps',
      'On that date this suspension would overlap another of this member’s suspensions. Nothing changed.',
    ],
    [
      'reorders',
      'Another suspension sits between the old and new dates; void and re-record instead. Nothing changed.',
    ],
    [
      'linked-month',
      'This suspension is linked to a no-show workspace card, and that date is ' +
        'outside the card’s month. Void it on the card and record it again to ' +
        'move it to another month.',
    ],
    [
      'date-taken',
      'This member already has another suspension on that date. Nothing changed.',
    ],
  ])('?result=%s shows its own message', async (code, message) => {
    const { get } = await editSetup(false);
    const res = await get(`${PAGE}?result=${code}`);
    expect(res.text).toContain(`<p class="note attn">${message}</p>`);
  });

  it('every editSuspensionDate code has a message', () => {
    const codes: DateEditCode[] = [
      'date-changed',
      'date-confirmed',
      'date-unchanged',
      'not-live',
      'date-taken',
      'overlaps',
      'reorders',
      'linked-month',
      'bad-date',
      'invalid',
      'error',
    ];
    for (const code of codes) {
      expect(isDateEditResult(code), code).toBe(true);
    }
  });

  it('result codes are fixed text; unknown ones render nothing', async () => {
    const { get } = await editSetup(false);
    const ok = await get(`${PAGE}?result=date-changed`);
    expect(ok.text).toContain('<p class="note info">Date changed.');
    const confirmed = await get(`${PAGE}?result=date-confirmed`);
    expect(confirmed.text).toContain('<p class="note info">Date confirmed.');
    const junk = await get(`${PAGE}?result=%3Cb%3Ex`);
    expect(junk.text).not.toContain('<b>x');
    expect(junk.text).not.toContain('class="note attn"');
  });
});

describe('Add suspension', () => {
  const ADD = '/dashboard/suspensions/add';
  const FORM = {
    memberId: '424242',
    durationDays: '30',
    suspendedOn: '2026-09-28',
    notes: 'Shared a private event link',
  };
  const REVIEW: SuspensionReview = {
    memberId: '424242',
    memberName: 'Ann <b>',
    durationDays: 30,
    suspendedOn: '2026-09-28',
    suspendedAt: new Date('2026-09-28T00:00:00Z'),
    notes: 'Shared a <i>private</i> event link',
    lastDay: '2026-10-27',
    priorCount: 0,
    expectedDays: 30,
    banned: false,
  };

  async function addSetup(
    leader: boolean | Error,
    actions: Partial<DashboardPageDeps['suspensionActions']> = {},
  ) {
    const suspensionActions = { ...fakeSuspensionActions(), ...actions };
    const isLeadership = vi.fn(async () => {
      if (leader instanceof Error) {
        throw leader;
      }
      return leader;
    });
    const { req } = await makeApp({
      now: () => PAGE_NOW.getTime(),
      protectedRoutes: (r) =>
        registerAllProtectedRoutes(r, {
          organizer: fakeOrganizerDeps(),
          pages: fakePageDeps({
            suspensions: async () => fakeSuspensions({ active: [] }),
            isLeadership,
            suspensionActions,
          }),
        }),
    });
    const cookie = await signIn(req);
    const home = await req.get('/dashboard').set('Cookie', cookie);
    const token = /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '';
    const get = (path: string) => req.get(path).set('Cookie', cookie);
    const post = (
      path: string,
      body: Record<string, string>,
      headers: Record<string, string> = { Origin: ORIGIN },
    ) =>
      req
        .post(path)
        .set('Cookie', cookie)
        .set(headers)
        .type('form')
        .send({ _csrf: token, ...body });
    const raw = (path: string, body: string) =>
      req
        .post(path)
        .set('Cookie', cookie)
        .set('Origin', ORIGIN)
        .type('form')
        .send(`_csrf=${encodeURIComponent(token)}&${body}`);
    return { get, post, raw, suspensionActions, isLeadership };
  }

  const addForm = (body: string) =>
    /<form\s+class="ban-add"[\s\S]*?<\/form>/.exec(body)?.[0] ?? '';

  it('Leadership gets the form above the tabs, dated Pacific today', async () => {
    const { get } = await addSetup(true);
    const res = await get(PAGE);
    const form = addForm(res.text);
    expect(res.text).toContain('Add a suspension');
    expect(form).toContain('action="/dashboard/suspensions/add"');
    for (const name of ['memberId', 'durationDays', 'suspendedOn', 'notes']) {
      expect(form).toContain(`name="${name}"`);
    }
    // PAGE_NOW in Pacific.
    expect(form).toMatch(/name="suspendedOn"[^>]*max="2026-10-05"/);
    expect(form).toMatch(/name="suspendedOn"[^>]*value="2026-10-05"/);
    expect(form).toMatch(/<textarea[^>]*maxlength="500"[^>]*required/);
    expect(res.text.indexOf('Add a suspension')).toBeLessThan(
      res.text.indexOf('aria-label="Suspension records"'),
    );
  });

  it('a Moderator sees no form', async () => {
    const { get } = await addSetup(false);
    const res = await get(PAGE);
    expect(addForm(res.text)).toBe('');
    expect(res.text).not.toContain('Add a suspension');
  });

  it('POST: a Moderator or an unreachable Discord is refused before any lookup or write', async () => {
    for (const [leader, code] of [
      [false, 'not-leadership'],
      [new Error('discord down'), 'leadership-unavailable'],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- one app at a time
      const { post, suspensionActions } = await addSetup(leader);
      for (const path of [ADD, PAGE]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await post(path, FORM);
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe(
          `/dashboard/suspensions?added=${code}`,
        );
      }
      expect(suspensionActions.review).not.toHaveBeenCalled();
      expect(suspensionActions.add).not.toHaveBeenCalled();
    }
  });

  it('POST: a bad CSRF token, a foreign Origin or a cross-site fetch is refused', async () => {
    const { post, suspensionActions, isLeadership } = await addSetup(true);
    for (const path of [ADD, PAGE]) {
      // eslint-disable-next-line no-await-in-loop
      const badToken = await post(path, { ...FORM, _csrf: 'nope' });
      expect(badToken.status).toBe(403);
      // eslint-disable-next-line no-await-in-loop
      const foreign = await post(path, FORM, {
        Origin: 'https://evil.example',
      });
      expect(foreign.status).toBe(403);
      // eslint-disable-next-line no-await-in-loop
      const crossSite = await post(path, FORM, {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'cross-site',
      });
      expect(crossSite.status).toBe(403);
    }
    expect(isLeadership).not.toHaveBeenCalled();
    expect(suspensionActions.review).not.toHaveBeenCalled();
    expect(suspensionActions.add).not.toHaveBeenCalled();
  });

  it('review: shows Meetup’s name escaped, the dates and a confirm form carrying the fields', async () => {
    const review = vi.fn(async () => ({
      code: 'review' as const,
      review: REVIEW,
    }));
    const { post } = await addSetup(true, { review });
    const res = await post(ADD, { ...FORM, actor: '999999999999999999' });
    expect(res.status).toBe(200);
    expect(review).toHaveBeenCalledWith({
      // The signed-in user, never the form's actor field.
      actor: '123456789012345678',
      leadershipConfirmed: true,
      ...FORM,
    });
    const text = words(res.text);
    expect(text).toContain('Check this suspension');
    expect(text).toContain('Nothing has been recorded yet.');
    expect(res.text).toContain('Ann &lt;b&gt;');
    expect(res.text).not.toContain('Ann <b>');
    expect(res.text).not.toContain('<i>private</i>');
    expect(text).toContain('2026-09-28 through 2026-10-27 (30 days)');
    expect(text).toContain(
      '0 earlier live suspensions, so the policy length is 30 days.',
    );
    const confirm =
      /<form[^>]*action="\/dashboard\/suspensions"[^>]*>[\s\S]*?<\/form>/.exec(
        res.text,
      )?.[0] ?? '';
    expect(confirm).toContain('name="memberId" value="424242"');
    expect(confirm).toMatch(/name="durationDays"\s+value="30"/);
    expect(confirm).toContain('name="suspendedOn" value="2026-09-28"');
    expect(confirm).toContain('Record suspension');
  });

  it('review: not a current member, an off-policy length, a conflict or a ban', async () => {
    const cases: [Partial<SuspensionReview>, string, boolean][] = [
      [
        { memberName: undefined },
        'Meetup does not list member 424242 as a current member of the group.',
        true,
      ],
      [
        { durationDays: 90 },
        '90 days is not the policy length. It will be recorded as typed and flagged in the moderation log.',
        true,
      ],
      [
        {
          conflict: {
            id: 9,
            from: '2026-09-20',
            through: '2026-10-19',
            covers: true,
          },
        },
        'This member already has suspension #9, 2026-09-20 through 2026-10-19, which covers 2026-09-28.',
        false,
      ],
      [
        {
          conflict: {
            id: 9,
            from: '2026-10-01',
            through: '2026-10-30',
            covers: false,
          },
        },
        'These days would overlap suspension #9, 2026-10-01 through 2026-10-30.',
        false,
      ],
      [{ banned: true }, 'This member has an active ban', false],
    ];
    for (const [patch, sentence, canRecord] of cases) {
      const review = vi.fn(async () => ({
        code: 'review' as const,
        review: { ...REVIEW, ...patch },
      }));
      // eslint-disable-next-line no-await-in-loop
      const { post } = await addSetup(true, { review });
      // eslint-disable-next-line no-await-in-loop
      const res = await post(ADD, FORM);
      expect(words(res.text)).toContain(sentence);
      expect(res.text.includes('Record suspension</button>'), sentence).toBe(
        canRecord,
      );
    }
  });

  it('review: a refused form comes back filled in with its notice', async () => {
    const review = vi.fn(async () => ({ code: 'notes-required' as const }));
    const { post } = await addSetup(true, { review });
    const res = await post(ADD, { ...FORM, memberId: '42"><b>x', notes: '' });
    expect(res.status).toBe(422);
    expect(words(res.text)).toContain(
      'Write the reason in Notes, then try again. Nothing was recorded.',
    );
    const form = addForm(res.text);
    expect(form).toContain('value="42&quot;&gt;&lt;b&gt;x"');
    expect(form).toMatch(/name="suspendedOn"[^>]*value="2026-09-28"/);
    expect(res.text).not.toContain('"><b>x');
  });

  it('review: a wrong member id says what a member id looks like', async () => {
    const review = vi.fn(async () => ({ code: 'bad-member-id' as const }));
    const { post } = await addSetup(true, { review });
    const res = await post(ADD, { ...FORM, memberId: '0123' });
    expect(res.status).toBe(422);
    expect(words(res.text)).toContain(
      'digits only, not starting with 0, at most 16 digits',
    );
  });

  it('review: a Discord id in the member field says so and keeps the form', async () => {
    const review = vi.fn(async () => ({
      code: 'member-id-looks-like-discord' as const,
    }));
    const { post } = await addSetup(true, { review });
    const res = await post(ADD, { ...FORM, memberId: '333333333333333333' });
    expect(res.status).toBe(422);
    expect(words(res.text)).toContain('That looks like a Discord id');
    const form = addForm(res.text);
    expect(form).toContain('value="333333333333333333"');
    expect(form).toMatch(/name="suspendedOn"[^>]*value="2026-09-28"/);
  });

  it('review: Meetup unavailable is a 503 with nothing recorded', async () => {
    const review = vi.fn(async () => ({ code: 'lookup-unavailable' as const }));
    const { post, suspensionActions } = await addSetup(true, { review });
    const res = await post(ADD, FORM);
    expect(res.status).toBe(503);
    expect(words(res.text)).toContain(
      'Meetup could not be reached to check who that member id is, so nothing was recorded.',
    );
    expect(suspensionActions.add).not.toHaveBeenCalled();
  });

  it('review: Change something brings the form back filled in, with no lookup', async () => {
    const { post, suspensionActions } = await addSetup(true);
    const res = await post(ADD, { ...FORM, edit: '1' });
    expect(res.status).toBe(200);
    expect(suspensionActions.review).not.toHaveBeenCalled();
    expect(addForm(res.text)).toContain('value="424242"');
    expect(res.text).toContain('Shared a private event link</textarea');
  });

  it('a repeated field is refused as invalid, before any lookup or write', async () => {
    const { suspensionActions, raw } = await addSetup(true);
    for (const path of [ADD, PAGE]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await raw(path, 'memberId=1&memberId=2&durationDays=30');
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe('/dashboard/suspensions?added=invalid');
    }
    expect(suspensionActions.review).not.toHaveBeenCalled();
    expect(suspensionActions.add).not.toHaveBeenCalled();
  });

  it('record: the session user records, then back to the records with the result', async () => {
    const add = vi.fn(async () => ({
      code: 'recorded' as const,
      recordId: 77,
    }));
    const { post, get } = await addSetup(true, { add });
    const res = await post(PAGE, { ...FORM, actor: '999999999999999999' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      '/dashboard/suspensions?added=recorded&record=77',
    );
    expect(add).toHaveBeenCalledWith({
      actor: '123456789012345678',
      leadershipConfirmed: true,
      ...FORM,
    });
    const page = await get(String(res.headers.location));
    expect(words(page.text)).toContain('#77: Suspension recorded');
  });

  it('record: a refusal is its fixed notice; junk codes and record numbers show nothing', async () => {
    const add = vi.fn(async () => ({ code: 'already-suspended' as const }));
    const { post, get } = await addSetup(true, { add });
    const res = await post(PAGE, FORM);
    expect(res.headers.location).toBe(
      '/dashboard/suspensions?added=already-suspended',
    );
    expect(words((await get(String(res.headers.location))).text)).toContain(
      'This member already has a live suspension covering that date. Nothing was recorded.',
    );
    const junk = await get(`${PAGE}?added=%3Cb%3Ex&record=%3Cb%3E`);
    expect(junk.text).not.toContain('<b>');
    expect(junk.text).not.toContain('class="note attn"');
    const badId = await get(`${PAGE}?added=recorded&record=1e3`);
    expect(words(badId.text)).toContain('Suspension recorded');
    expect(badId.text).not.toContain('#1e3');
  });

  it('record: a failing or hung service answers error, never a 500', async () => {
    const add = vi.fn(async () => {
      throw new Error('pg down');
    });
    const { post } = await addSetup(true, { add });
    const res = await post(PAGE, FORM);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/dashboard/suspensions?added=error');
  });
});
