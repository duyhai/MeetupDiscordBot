/** The production wiring of the ways in to check-in on Home and My hosting. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { productionFeatures } from '../../../src/lib/features/service.js';
import { openNoShowSiteFacts } from '../../../src/lib/noShows/facts.js';
import { PostgresCheckinRepository } from '../../../src/lib/repositories/postgresCheckinRepository.js';
import {
  checkinEntryDeps,
  checkinRouteDeps,
} from '../../../src/web/host/hostDeps.js';

vi.mock('../../../src/lib/noShows/facts.js', async (original) => ({
  ...(await original<object>()),
  openNoShowSiteFacts: vi.fn(),
}));
afterEach(() => vi.restoreAllMocks());

const events = { fetchGroupEvents: vi.fn(), now: () => new Date(0) };

describe('checkinEntryDeps', () => {
  it("uses the check-in page's own switch, event reader and store, and Home's list", async () => {
    const deps = checkinEntryDeps(events);
    const page = checkinRouteDeps();
    expect(deps.features).toBe(productionFeatures());
    expect(deps.features).toBe(page.features);
    // The same reader, so Home and the page share what was read.
    expect(deps.event).toBe(page.event);
    expect(deps.groupEvents).toBe(events.fetchGroupEvents);
    const store = {} as PostgresCheckinRepository;
    vi.spyOn(PostgresCheckinRepository, 'instance').mockResolvedValue(store);
    expect(await deps.store()).toBe(store);
  });

  it('knows from when marks here count in the staff numbers, or that they do not', async () => {
    const since = new Date('2026-12-01T00:00:00Z');
    vi.mocked(openNoShowSiteFacts).mockResolvedValueOnce({ since } as never);
    expect(await checkinEntryDeps(events).countedSince()).toBe(since);
    vi.mocked(openNoShowSiteFacts).mockResolvedValueOnce(undefined);
    expect(await checkinEntryDeps(events).countedSince()).toBeUndefined();
  });
});
