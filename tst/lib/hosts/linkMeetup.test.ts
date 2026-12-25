import { describe, expect, it, vi } from 'vitest';

import {
  GUEST_HOST_BLACKLIST,
  GUEST_HOST_MEETUP_BLACKLIST,
} from '../../../src/constants.js';
import { NonMemberError } from '../../../src/lib/helpers/onboardUser.js';
import {
  LinkMeetupDeps,
  linkMeetupAccount,
} from '../../../src/lib/hosts/linkMeetup.js';
import {
  MeetupIdConflictError,
  MemberRecord,
} from '../../../src/lib/repositories/types.js';

const DISCORD = '123456789012345678';
const OTHER_DISCORD = '223456789012345678';
const ORGANIZER = '999000111';
const SELF = { id: '4242', name: 'Dee Sample' };
const TOKENS = {
  accessToken: 'ACCESS-SECRET',
  refreshToken: 'REFRESH-SECRET',
  expiresAt: 1,
};
const SUMMARY = {
  meetupName: 'Dee Sample',
  meetupMemberUrl: 'https://www.meetup.com/members/4242/',
  rolesGranted: ['Guest Host'],
  hostedCount: 3,
  attendedCount: 12,
};
const INPUT = { discordUserId: DISCORD, code: 'mcode', site: 'host' as const };

const row = (over: Partial<MemberRecord> = {}): MemberRecord => ({
  discordUserId: DISCORD,
  meetupId: '4242',
  meetupName: 'Dee Sample',
  meetupMemberUrl: null,
  onboardMethod: 'self_onboard',
  onboardedBy: null,
  firstOnboardedAt: new Date(0),
  lastSyncedAt: new Date(0),
  ...over,
});

function setup(rows: MemberRecord[] = [], over: Partial<LinkMeetupDeps> = {}) {
  const store = {
    findByMeetupId: vi.fn(async (id: string) =>
      rows.find((r) => r.meetupId === id),
    ),
    findByDiscordId: vi.fn(async (id: string) =>
      rows.find((r) => r.discordUserId === id),
    ),
    linkUnlessLinkedElsewhere: vi.fn(
      async (m: Omit<MemberRecord, 'firstOnboardedAt' | 'lastSyncedAt'>) =>
        row(m),
    ),
  };
  const info = {
    meetupId: SELF.id,
    meetupName: SELF.name,
    meetupMemberUrl: SUMMARY.meetupMemberUrl,
  };
  const deps = {
    organizerMemberId: vi.fn().mockResolvedValue(ORGANIZER),
    exchangeCode: vi.fn().mockResolvedValue(TOKENS),
    fetchSelf: vi.fn().mockResolvedValue(SELF),
    watchBans: vi.fn().mockResolvedValue(undefined),
    isBanned: vi.fn().mockResolvedValue(false),
    members: vi.fn().mockResolvedValue(store),
    // The real steps: membership, then the save, then nickname and roles.
    verify: vi.fn<LinkMeetupDeps['verify']>(async (_token, _id, options) => {
      await options.saveLink(info);
      return SUMMARY;
    }),
    isServerMember: vi.fn().mockResolvedValue(true),
    keepTokens: vi.fn().mockResolvedValue(undefined),
    activity: vi.fn().mockResolvedValue(true),
    alert: vi.fn().mockResolvedValue(true),
  };
  Object.assign(deps, over);
  return { deps, store, info, run: () => linkMeetupAccount(deps, INPUT) };
}

const wroteNothing = (t: ReturnType<typeof setup>) => {
  expect(t.store.linkUnlessLinkedElsewhere).not.toHaveBeenCalled();
  expect(t.deps.keepTokens).not.toHaveBeenCalled();
  expect(t.deps.activity).not.toHaveBeenCalled();
};

describe('linkMeetupAccount', () => {
  it('links, runs the Verify steps, keeps the tokens and posts one line', async () => {
    const t = setup();
    expect(await t.run()).toEqual({
      kind: 'linked',
      meetupId: '4242',
      meetupName: 'Dee Sample',
      summary: SUMMARY,
    });
    expect(t.store.linkUnlessLinkedElsewhere).toHaveBeenCalledTimes(1);
    expect(t.deps.verify).toHaveBeenCalledWith('ACCESS-SECRET', DISCORD, {
      saveLink: expect.any(Function) as unknown,
      banWatch: false,
      attempt: 'host dashboard',
    });
    expect(t.deps.keepTokens).toHaveBeenCalledWith(DISCORD, TOKENS);
    expect(t.deps.activity).toHaveBeenCalledTimes(1);
    const line = JSON.stringify(t.deps.activity.mock.calls[0]);
    expect(line).toContain('Meetup account linked');
    expect(line).toContain(DISCORD);
    expect(line).toContain('4242');
    expect(line).toContain('host site');
    expect(t.deps.alert).not.toHaveBeenCalled();
  });

  it('names the staff dashboard when the link was made there', async () => {
    const t = setup();
    await linkMeetupAccount(t.deps, { ...INPUT, site: 'staff' });
    expect(JSON.stringify(t.deps.activity.mock.calls[0])).toContain(
      'leadership dashboard',
    );
  });

  it('the same pair again runs Verify again and posts no second line', async () => {
    const t = setup([row()]);
    expect((await t.run()).kind).toBe('linked');
    expect(t.deps.verify).toHaveBeenCalledTimes(1);
    expect(t.store.linkUnlessLinkedElsewhere).not.toHaveBeenCalled();
    expect(t.deps.activity).not.toHaveBeenCalled();
    expect(t.deps.keepTokens).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the Meetup account', row({ discordUserId: OTHER_DISCORD })],
    ['the Discord account', row({ meetupId: '777' })],
  ])('%s linked elsewhere: nothing is written', async (_name, existing) => {
    const t = setup([existing]);
    expect(await t.run()).toEqual({ kind: 'cannot-link' });
    wroteNothing(t);
    expect(t.deps.alert).toHaveBeenCalledTimes(1);
  });

  it('a link that lost a race is "cannot link", never "linked"', async () => {
    const t = setup();
    t.store.linkUnlessLinkedElsewhere.mockRejectedValue(
      new MeetupIdConflictError('4242'),
    );
    expect(await t.run()).toEqual({ kind: 'cannot-link' });
    expect(t.deps.keepTokens).not.toHaveBeenCalled();
    expect(t.deps.activity).not.toHaveBeenCalled();
  });

  it.each([
    ['a listed Meetup account', { id: GUEST_HOST_MEETUP_BLACKLIST[0] }, {}],
    [
      'a listed Discord account',
      {},
      { discordUserId: GUEST_HOST_BLACKLIST[0] },
    ],
    ['the shared organizer account', { id: ORGANIZER }, {}],
  ])(
    '%s gets the same answer and writes nothing',
    async (_name, self, input) => {
      const t = setup();
      t.deps.fetchSelf.mockResolvedValue({ ...SELF, ...self });
      expect(await linkMeetupAccount(t.deps, { ...INPUT, ...input })).toEqual({
        kind: 'cannot-link',
      });
      expect(t.deps.verify).not.toHaveBeenCalled();
      wroteNothing(t);
    },
  );

  it('a banned account gets the same answer and writes nothing', async () => {
    const t = setup();
    t.deps.isBanned.mockResolvedValue(true);
    expect(await t.run()).toEqual({ kind: 'cannot-link' });
    expect(t.deps.isBanned).toHaveBeenCalledWith({
      meetupIds: ['4242'],
      discordIds: [DISCORD],
    });
    expect(t.deps.verify).not.toHaveBeenCalled();
    wroteNothing(t);
  });

  it('asks ban watch once, before any refusal, with both ids', async () => {
    const t = setup();
    t.deps.isBanned.mockResolvedValue(true);
    t.deps.fetchSelf.mockResolvedValue({
      ...SELF,
      id: GUEST_HOST_MEETUP_BLACKLIST[0],
    });
    expect(await t.run()).toEqual({ kind: 'cannot-link' });
    expect(t.deps.watchBans).toHaveBeenCalledTimes(1);
    expect(t.deps.watchBans).toHaveBeenCalledWith({
      meetupId: GUEST_HOST_MEETUP_BLACKLIST[0],
      discordId: DISCORD,
      name: SELF.name,
    });
  });

  it('an unreadable ban list links nothing', async () => {
    const t = setup();
    t.deps.isBanned.mockRejectedValue(new Error('down'));
    expect(await t.run()).toEqual({ kind: 'unavailable' });
    expect(t.deps.verify).not.toHaveBeenCalled();
    wroteNothing(t);
  });

  it.each([
    ['not set', vi.fn().mockResolvedValue(undefined), 1],
    ['unreadable', vi.fn().mockRejectedValue(new Error('down')), 0],
  ])(
    'the organizer id %s stops before the code is used',
    async (_name, organizerMemberId, alerts) => {
      const t = setup([], { organizerMemberId });
      expect(await t.run()).toEqual({ kind: 'unavailable' });
      expect(t.deps.exchangeCode).not.toHaveBeenCalled();
      expect(t.deps.alert).toHaveBeenCalledTimes(alerts);
      wroteNothing(t);
    },
  );

  it('a code Meetup refuses changes nothing', async () => {
    const t = setup();
    t.deps.exchangeCode.mockRejectedValue(new Error('no [400] body'));
    expect(await t.run()).toEqual({ kind: 'meetup-failed' });
    wroteNothing(t);
  });

  it('someone not in the Meetup group is not saved', async () => {
    const t = setup();
    t.deps.verify.mockRejectedValue(new NonMemberError('Not a member. Join.'));
    expect(await t.run()).toEqual({
      kind: 'not-in-group',
      message: 'Not a member. Join.',
    });
    wroteNothing(t);
  });

  it('a save that failed is never "linked"', async () => {
    const t = setup();
    t.store.linkUnlessLinkedElsewhere.mockRejectedValue(new Error('db down'));
    expect(await t.run()).toEqual({ kind: 'unavailable' });
    expect(t.deps.keepTokens).not.toHaveBeenCalled();
    expect(t.deps.activity).not.toHaveBeenCalled();
  });

  it('Discord failing before the save is "unavailable"', async () => {
    const t = setup();
    t.deps.verify.mockRejectedValue(new Error('discord down'));
    expect(await t.run()).toEqual({ kind: 'unavailable' });
    wroteNothing(t);
  });

  const failsAfterSave = (t: ReturnType<typeof setup>) =>
    t.deps.verify.mockImplementation(async (_token, _id, options) => {
      await options.saveLink(t.info);
      throw new Error('unknown member');
    });

  it('saved, but they are not in our server', async () => {
    const t = setup();
    failsAfterSave(t);
    t.deps.isServerMember.mockResolvedValue(false);
    expect(await t.run()).toEqual({
      kind: 'not-in-server',
      meetupId: '4242',
      meetupName: 'Dee Sample',
    });
    expect(t.deps.activity).toHaveBeenCalledTimes(1);
    expect(t.deps.keepTokens).toHaveBeenCalledTimes(1);
    expect(t.deps.alert).not.toHaveBeenCalled();
  });

  it.each([
    ['they are in the server', vi.fn().mockResolvedValue(true)],
    ['Discord cannot say', vi.fn().mockRejectedValue(new Error('down'))],
  ])(
    'saved, but the roles failed (%s): staff are told once',
    async (_name, isServerMember) => {
      const t = setup([], { isServerMember });
      failsAfterSave(t);
      expect(await t.run()).toEqual({
        kind: 'roles-failed',
        meetupId: '4242',
        meetupName: 'Dee Sample',
      });
      expect(t.deps.keepTokens).toHaveBeenCalledTimes(1);
      expect(t.deps.alert).toHaveBeenCalledTimes(1);
    },
  );

  it('a different account in the Verify steps saves nothing', async () => {
    const t = setup();
    t.deps.verify.mockImplementation(async (_token, _id, options) => {
      await options.saveLink({ ...t.info, meetupId: '5555' });
      return SUMMARY;
    });
    expect(await t.run()).toEqual({ kind: 'unavailable' });
    wroteNothing(t);
  });

  it('tokens that cannot be kept, or posts that fail, do not undo a link', async () => {
    const t = setup();
    t.deps.keepTokens.mockRejectedValue(new Error('redis'));
    t.deps.activity.mockRejectedValue(new Error('discord'));
    expect((await t.run()).kind).toBe('linked');
  });
});
