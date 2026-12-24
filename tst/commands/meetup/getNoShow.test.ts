import { expect, it, vi } from 'vitest';

import { MeetupNoShowCommands } from '../../../src/commands/meetup/getNoShow.js';

vi.mock('../../../src/util/discord.js', () => ({
  discordCommandWrapper: (_i: unknown, fn: () => Promise<void>) => fn(),
}));
vi.mock('../../../src/util/meetup.js', () => ({
  withMeetupClient: (_i: unknown, fn: (client: unknown) => Promise<void>) =>
    fn({
      getUserMembershipInfo: async () => ({
        groupByUrlname: {
          membershipMetadata: { rsvpStats: { noShowCount: 2 } },
        },
      }),
    }),
}));

it('/meetup_get_no_show says whose marks it counts', async () => {
  const followUp = vi.fn();
  await new MeetupNoShowCommands().meetupGetUserRolesHandler({
    user: { username: 'sample' },
    followUp,
  } as never);
  expect(followUp).toHaveBeenCalledWith({
    content: 'Your no show count is 2. Counts marks on Meetup only.',
    ephemeral: true,
  });
});
