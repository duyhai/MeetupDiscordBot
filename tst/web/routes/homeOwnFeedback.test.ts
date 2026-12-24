import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EventRequest } from '../../../src/lib/repositories/postgresEventRequestRepository.js';
import { renderHomeReports } from '../../../src/web/routes/home.js';
import { memoryFeedbackStore } from '../../lib/hostingPath/feedbackFakes.js';
import { USER, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  eventRequestRow,
  fakeEventRequests,
  fakePageDeps,
} from './pageFakes.js';

afterEach(closeServers);

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(PAGE_NOW.getTime() - days * DAY);
const BEN = '4242';
const ANN = '3131';
const waiting = [
  eventRequestRow({ id: '17', meetupMemberId: BEN, title: 'Sample lunch' }),
  eventRequestRow({ id: '18', meetupMemberId: ANN, title: 'Sample hike' }),
];
/** Sent as Ben, with the viewer's Discord account, and decided since. */
const sentAsBen = eventRequestRow({
  id: '3',
  status: 'denied',
  meetupMemberId: BEN,
  discordUserId: USER.id,
});

async function home(rows: EventRequest[], linked: string, lookup?: Error) {
  const { store: feedback } = memoryFeedbackStore(
    ago(60),
    [BEN, ANN].map((aboutId) => ({
      eventId: `9${aboutId}`,
      aboutId,
      askedId: '5151',
      eventAt: ago(10),
      closesAt: new Date(PAGE_NOW.getTime() + 4 * DAY),
      answer: 'not-yet' as const,
      answeredAt: ago(1),
      version: 2,
    })),
  );
  const store = fakeEventRequests(rows);
  if (lookup) {
    store.meetupIdsOf.mockRejectedValue(lookup);
  }
  const newAnswers = vi.fn(async (since: Date) =>
    feedback.answeredSince(since),
  );
  const newHosts = vi.fn(async (ids: string[]) => ({
    records: new Map(ids.map((id) => [id, { newHost: true, hosted: [] }])),
    names: new Map<string, string>(),
    asOf: ago(1),
  }));
  const deps = fakePageDeps({
    now: () => PAGE_NOW,
    isLeadership: async () => true,
    hostingPathOn: async () => true,
    eventRequests: async () => store,
    viewerMeetupId: async () => linked,
    memberNames: async () =>
      new Map([
        [BEN, 'Sample Ben'],
        [ANN, 'Sample Ann'],
      ]),
    newAnswers,
    newHosts,
  });
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    staffRoles: async () => ['leadership'],
    hostingPathOn: async () => true,
    homeReports: (viewer) => renderHomeReports(deps, viewer),
  });
  const cookie = await signIn(req);
  const out = (await req.get('/dashboard').set('Cookie', cookie)).text.replace(
    /\s+/g,
    ' ',
  );
  return { out, newAnswers, newHosts };
}

describe('what Home counts about co-hosts, without the viewer', () => {
  it('leaves out a leader who has since linked another Meetup account', async () => {
    const { out, newHosts } = await home([...waiting, sentAsBen], '1010');
    expect(out).toContain('1 event request waiting, from a new host');
    expect(out).toContain('Sample hike');
    expect(newHosts).toHaveBeenCalledWith([ANN]);
    expect(out).toContain('1 new answer about a co-host');
    expect(out).toContain('Sample Ann');
    expect(out).not.toContain('Sample Ben');
  });

  it('counts everything for a leader it is not about', async () => {
    const { out } = await home(waiting, '1010');
    expect(out).toContain('2 event requests waiting, from new hosts');
    expect(out).toContain('2 new answers about co-hosts');
  });

  it("reads nothing and says so when their earlier requests can't be read", async () => {
    const { out, newAnswers, newHosts } = await home(
      waiting,
      '1010',
      new Error('db down'),
    );
    expect(out).toContain(
      "New answers about co-hosts can't be read right now.",
    );
    expect(out).toContain("Requests from new hosts can't be read right now.");
    expect(newAnswers).not.toHaveBeenCalled();
    expect(newHosts).not.toHaveBeenCalled();
  });
});
