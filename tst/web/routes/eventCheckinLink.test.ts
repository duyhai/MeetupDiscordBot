/* eslint-disable no-await-in-loop -- one case after another */
/** Leadership's way in to an event's check-in, from its history page. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  eventHistoryFixture,
  eventSnapshotRow,
  fakeEventAudit,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

afterEach(closeServers);

const HOUR = 3_600_000;
const START = eventSnapshotRow().startAt.getTime();
const LINK = 'href="/host/events/311000001/checkin"';

async function open(
  options: {
    now?: number;
    leader?: boolean | Error;
    on?: boolean | Error | null;
    status?: string;
    deleted?: boolean;
  } = {},
) {
  const answer = (value: boolean | Error) => async () => {
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
  const history = eventHistoryFixture();
  history.state.latest.status = options.status ?? 'ACTIVE';
  history.state.deletedAt = options.deleted ? new Date() : null;
  const checkinOn = vi.fn(answer(options.on ?? true));
  const isLeadership = vi.fn(answer(options.leader ?? true));
  const now = options.now ?? START - 2 * HOUR;
  const { req } = await makeApp({
    now: () => now,
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          now: () => new Date(now),
          isLeadership,
          eventAudit: async () => fakeEventAudit([], { '311000001': history }),
          ...(options.on === null ? {} : { checkinOn }),
        }),
      }),
  });
  const cookie = await signIn(req);
  const res = await req
    .get('/dashboard/events/311000001')
    .set('Cookie', cookie);
  expect(res.status).toBe(200);
  return {
    page: res.text,
    text: res.text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '),
    isLeadership,
  };
}

describe('check-in from the staff page about one event', () => {
  it('leadership opens it from there, and reads when it opens', async () => {
    const before = await open();
    expect(before.page).toContain(LINK);
    expect(before.text).toMatch(
      /Check-in opens (Mon|Tue|Wed|Thu|Fri|Sat|Sun), [A-Z][a-z]{2} \d+ at \d+(:\d\d)? [AP]M\./,
    );
    expect((await open({ now: START - HOUR })).text).toContain(
      'Check-in is open now.',
    );
    // Two hours long.
    expect((await open({ now: START + 2 * HOUR })).text).toMatch(
      /Check-in : the event has ended. Hosts can change marks until /,
    );
    // Closed for hosts, not for leadership.
    const closed = await open({ now: START + 2 * HOUR + 7 * 24 * HOUR });
    expect(closed.page).toContain(LINK);
    expect(closed.text).toContain(
      'Check-in is closed. Leadership can still correct a mark.',
    );
  });

  it('nobody else sees it, and nobody when Discord cannot say who leads', async () => {
    for (const leader of [false, new Error('down')]) {
      expect((await open({ leader })).page).not.toContain('/checkin"');
    }
  });

  it('not while the switch is off or cannot be read', async () => {
    for (const on of [false, new Error('down'), null]) {
      const { page, isLeadership } = await open({ on });
      expect(page).not.toContain('/checkin"');
      // And with it Off, Discord is not asked about the viewer.
      expect(isLeadership).not.toHaveBeenCalled();
    }
  });

  it('not for a cancelled or deleted event', async () => {
    for (const options of [{ status: 'CANCELLED' }, { deleted: true }]) {
      expect((await open(options)).page).not.toContain('/checkin"');
    }
  });
});
