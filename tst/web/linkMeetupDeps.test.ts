import { afterEach, describe, expect, it, vi } from 'vitest';

import { linkMeetupAccount } from '../../src/lib/hosts/linkMeetup.js';
import { PostgresBanRepository } from '../../src/lib/repositories/postgresBanRepository.js';
import { linkMeetupDeps } from '../../src/web/linkMeetupDeps.js';

const DISCORD = '323456789012345678';
const MEETUP = { id: '4242', name: 'Ann Sample' };

afterEach(() => vi.restoreAllMocks());

/** The production ban check; stand-ins for Meetup, the member store and the roles. */
function link() {
  const verify = vi.fn(async () => {
    throw new Error('not reached');
  });
  const members = vi.fn(async () => {
    throw new Error('not reached');
  });
  const run = () =>
    linkMeetupAccount(
      {
        ...linkMeetupDeps(() => undefined),
        organizerMemberId: async () => '1',
        exchangeCode: async () => ({
          accessToken: 'sample-token',
          refreshToken: 'sample-refresh',
        }),
        fetchSelf: async () => MEETUP,
        members,
        verify,
      },
      { discordUserId: DISCORD, code: 'sample-code', site: 'staff' },
    );
  return { run, verify, members };
}

describe('the production ban check before a link is saved', () => {
  it('asks the ban store about both accounts, and links nobody it names', async () => {
    const isBanned = vi.fn(async () => true);
    vi.spyOn(PostgresBanRepository, 'instance').mockResolvedValue({
      isBanned,
    } as never);
    const { run, verify, members } = link();
    expect(await run()).toEqual({ kind: 'cannot-link' });
    expect(isBanned).toHaveBeenCalledExactlyOnceWith({
      meetupIds: [MEETUP.id],
      discordIds: [DISCORD],
    });
    expect(verify).not.toHaveBeenCalled();
    expect(members).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the store cannot be opened',
      () => Promise.reject(new Error('postgres down')),
    ],
    [
      'the read fails',
      () =>
        Promise.resolve({
          isBanned: async () => {
            throw new Error('postgres down');
          },
        }),
    ],
  ])('says unavailable and links nobody when %s', async (_what, instance) => {
    vi.spyOn(PostgresBanRepository, 'instance').mockImplementation(
      instance as never,
    );
    const { run, verify, members } = link();
    expect(await run()).toEqual({ kind: 'unavailable' });
    expect(verify).not.toHaveBeenCalled();
    expect(members).not.toHaveBeenCalled();
  });
});
