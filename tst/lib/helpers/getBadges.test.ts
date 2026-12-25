import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GqlMeetupClient } from '../../../src/lib/client/meetup/gqlClient.js';
import { getBadges } from '../../../src/lib/helpers/getBadges.js';
import { syncRewardRoles } from '../../../src/lib/helpers/onboardUser.js';
import {
  NotThere,
  notThereOrNone,
} from '../../../src/lib/noShows/attendance.js';

vi.mock('../../../src/lib/helpers/onboardUser.js', () => ({
  syncRewardRoles: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/lib/noShows/attendance.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/lib/noShows/attendance.js')
  >()),
  notThereOrNone: vi.fn(),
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
    vi.mocked(notThereOrNone).mockResolvedValue(
      new NotThere([
        { eventId: 'e1', memberId: '1001', onList: true, storedCount: 9 },
      ]),
    );
    expect((await getBadges(client, USER)).attendedCount).toBe(4);
    expect(syncRewardRoles).toHaveBeenCalledWith(
      USER.guild,
      USER.userId,
      { hosting: undefined, attendance: 1 },
      { attendance: 5 },
    );
  });

  it('is as before with none', async () => {
    vi.mocked(notThereOrNone).mockResolvedValue(undefined);
    expect((await getBadges(client, USER)).attendedCount).toBe(5);
    expect(syncRewardRoles).toHaveBeenCalledWith(
      USER.guild,
      USER.userId,
      { hosting: undefined, attendance: 5 },
      {},
    );
  });
});
