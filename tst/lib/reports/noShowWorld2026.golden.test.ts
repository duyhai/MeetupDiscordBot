import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GqlMeetupClient } from '../../../src/lib/client/meetup/gqlClient.js';
import { paymentNote } from '../../../src/lib/helpers/noShowReport.js';
import { organizerMonthReports } from '../../../src/lib/reports/buildJob.js';
import type { OrganizerMeetupDeps } from '../../../src/lib/reports/organizerMeetup.js';
import {
  buildAsOf,
  suspensionCutoff,
} from '../../../src/lib/reports/period.js';
import type { NoShowPayload } from '../../../src/lib/reports/types.js';
import {
  actByFor,
  organizerFetchMany,
} from '../../../src/lib/workspace/upcoming.js';
import { fakeSuspensionRepository } from '../../fixtures/meetup/fakeSuspensions.js';
import { installMeetupResponder } from '../../fixtures/meetup/graphqlResponder.js';
import {
  SUSPENSIONS_2026,
  WORLD_2026,
} from '../../fixtures/meetup/world2026.js';

// The no-show report and a card's upcoming RSVPs, as the dashboard reads
// them: the real Meetup client over HTTP, two entries a page, invented people.
const TOKEN = 'golden-organizer-token';
const organizer: OrganizerMeetupDeps = {
  getToken: () => Promise.resolve(TOKEN),
  makeClient: (token) => new GqlMeetupClient(token, { bypassCache: true }),
};

let responder: ReturnType<typeof installMeetupResponder>;

beforeEach(() => {
  responder = installMeetupResponder(WORLD_2026, { maxPageSize: 2 });
});

afterEach(() => {
  // Cleanup first, so a failed expectation below cannot leak fake timers or
  // interceptors into the next test.
  nock.cleanAll();
  vi.useRealTimers();
  expect(responder.unhandled()).toEqual([]);
  // A handler error would reach the code as a GraphQL error; a later
  // try/catch or allSettled must not be able to hide one.
  expect(responder.failures()).toEqual([]);
  expect(responder.calls.length).toBeGreaterThan(0);
  responder.calls.forEach((call) => {
    expect(call.authorization).toBe(`Bearer ${TOKEN}`);
  });
});

/** The finished month as buildMonth asks for it when built at `iso`. */
async function report(
  year: number,
  month: number,
  iso: string,
): Promise<NoShowPayload> {
  // Only Date is faked: undici and nock need the real timers.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso) });
  const period = { year, month };
  const { noShow } = await organizerMonthReports(
    undefined,
    fakeSuspensionRepository(SUSPENSIONS_2026),
    organizer,
    () => Promise.resolve(undefined),
  )(period, buildAsOf(period, new Date(iso)), suspensionCutoff(period));
  return noShow;
}

const golden = (payload: NoShowPayload) =>
  `${JSON.stringify(payload, null, 2)}\n`;
const lines = (payload: NoShowPayload) =>
  payload.cases.map(
    (c) =>
      `${c.member.name} ${c.classification} ${c.counted.length} since ${c.since.day}, ` +
      `prior ${c.priorSuspensions}, ${c.recommendedDays} days`,
  );

describe('the no-show report over a whole invented year', () => {
  it('September 2026: warnings, suspensions, cleared and departed', async () => {
    const payload = await report(2026, 9, '2026-10-05T17:00:00Z');

    expect(lines(payload).sort()).toEqual([
      'Dana Lee suspension 2 since 2025-10-01, prior 0, 30 days',
      'Eli Park suspension 2 since 2026-03-01, prior 1, 60 days',
      'Hana Kim suspension 2 since 2025-10-01, prior 0, 30 days',
      'Lou Diaz warning 1 since 2025-10-01, prior 0, 30 days',
      'Max Ortiz warning 1 since 2025-10-01, prior 0, 30 days',
    ]);
    // Max was suspended after the month ended, so this month still lists a warning.
    expect(
      payload.cleared.map((c) => `${c.member.name} ${c.lastSuspendedDay}`),
    ).toEqual(['Fay Wong 2026-09-20']);
    expect(payload.departed.map((m) => m.name)).toEqual(['Gus Tran']);
    await expect(golden(payload)).toMatchFileSnapshot(
      './__goldens__/noShowWorld-2026-09.golden.txt',
    );
  });

  it('August 2026 has no no-shows', async () => {
    const payload = await report(2026, 8, '2026-09-05T17:00:00Z');

    expect(payload.summary.members).toBe(0);
    expect(payload.cases).toEqual([]);
    await expect(golden(payload)).toMatchFileSnapshot(
      './__goldens__/noShowWorld-2026-08.golden.txt',
    );
  });

  it('November 2026, across the end of daylight saving time', async () => {
    const payload = await report(2026, 11, '2026-12-03T17:00:00Z');

    const titles = payload.cases.flatMap((c) => c.counted.map((e) => e.title));
    expect(payload.cases.map((c) => c.member.name)).toContain('Kai Ito');
    // After the month's last day.
    expect(titles).not.toContain('December Kickoff');
    expect(titles).toContain('Fall Back Fondue');
    expect(titles).toContain('Last Night of November');
    expect(titles).not.toContain('Halloween Late Show');
    await expect(golden(payload)).toMatchFileSnapshot(
      './__goldens__/noShowWorld-2026-11.golden.txt',
    );
  });
});

it("a card's upcoming RSVPs: every page, what may cost money, and when to act", async () => {
  const now = new Date('2026-10-05T17:00:00Z');
  const read = await organizerFetchMany(
    () => undefined,
    organizer,
  )(['201', '202', '204', '205']);

  const marked = (id: string) =>
    read.get(id)?.map((e) => `${e.title}: ${paymentNote(e) ?? 'free'}`);
  expect(marked('201')).toEqual(['Coffee Crawl: description mentions payment']);
  expect(marked('202')?.sort()).toEqual([
    'Coffee Crawl: description mentions payment',
    'Paid Cooking Class: $15 event fee',
  ]);
  expect(marked('205')).toEqual([]);
  // Left the group.
  expect(read.has('204')).toBe(true);
  expect(read.get('204')).toBeUndefined();
  const [crawl] = read.get('201') ?? [];
  expect(
    actByFor(
      { state: 'ok', events: [{ ...crawl, payment: null }] } as never,
      now,
    ),
  ).toEqual({ actBy: '2026-10-05', actNow: true });
});
