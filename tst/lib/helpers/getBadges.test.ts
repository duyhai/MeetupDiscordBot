import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GqlMeetupClient } from '../../../src/lib/client/meetup/gqlClient.js';
import { getBadges } from '../../../src/lib/helpers/getBadges.js';
import { syncRewardRoles } from '../../../src/lib/helpers/onboardUser.js';
import { NotThere } from '../../../src/lib/noShows/attendance.js';

// The no-show switch as it ships: Off.
vi.mock(
  '../../../src/lib/repositories/postgresFeatureFlagRepository.js',
  async () => (await import('../../fixtures/flagsOff.js')).flagsOff(),
);

vi.mock('../../../src/lib/helpers/onboardUser.js', () => ({
  syncRewardRoles: vi.fn().mockResolvedValue(undefined),
}));

const USER = {
  guild: {} as never,
  userId: '123456789012345678',
  username: 'Sample Ann',
};
/** Meetup counts five events, right at a badge level. */
const client = {
  getUserInfo: async () => ({ self: { id: '1001' } }),
  getSelfPastRsvpCount: async () => 5,
  getSelfPastRsvpEvents: async () => ({
    meetupId: '1001',
    events: ['e1', 'e2', 'e3', 'e4', 'e5'].map((id) => ({ id })),
  }),
  getGroupEvents: async () => ({
    groupByUrlname: {
      id: 'g',
      events: {
        edges: [],
        pageInfo: { hasNextPage: false, endCursor: null },
        totalCount: 0,
      },
    },
  }),
} as unknown as GqlMeetupClient;

describe('getBadges with a no-show marked on our site', () => {
  beforeEach(() => vi.mocked(syncRewardRoles).mockClear());

  it('the badge follows the smaller count, and one they already have may stay', async () => {
    const marks = new NotThere([
      { eventId: 'e1', memberId: '1001', onList: true, storedCount: 9 },
    ]);
    expect(
      (await getBadges(client, USER, async () => marks)).attendedCount,
    ).toBe(4);
    expect(syncRewardRoles).toHaveBeenCalledWith(
      USER.guild,
      USER.userId,
      { hosting: undefined, attendance: 1 },
      { attendance: 5 },
    );
  });

  it('is as before with none', async () => {
    // Off, as it ships.
    expect((await getBadges(client, USER)).attendedCount).toBe(5);
    expect(syncRewardRoles).toHaveBeenCalledWith(
      USER.guild,
      USER.userId,
      { hosting: undefined, attendance: 5 },
      {},
    );
  });

  it('our marks unreadable: attendance badges are left alone, hosting ones are not', async () => {
    const down = () => Promise.reject(new Error('marks are down'));
    expect((await getBadges(client, USER, down)).attendedCount).toBe(5);
    expect(syncRewardRoles).toHaveBeenCalledWith(
      USER.guild,
      USER.userId,
      { hosting: undefined },
      {},
    );
  });
});
