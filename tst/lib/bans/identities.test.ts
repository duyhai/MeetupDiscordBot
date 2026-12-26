import { describe, expect, it, vi } from 'vitest';

import type { BanEvents } from '../../../src/lib/bans/events.js';
import {
  BanIdentityDeps,
  addBanIdentity,
  parseIdentityValue,
  removeBanIdentity,
} from '../../../src/lib/bans/identities.js';
import {
  BanHolder,
  BanIdentity,
  BanIdentityKind,
  BanIdentityOutcome,
} from '../../../src/lib/bans/types.js';

const LEAD = '223456789012345678';
const DISCORD = '333333333333333333';
const NOW = new Date('2026-12-20T18:00:00Z');

const identity = (overrides: Partial<BanIdentity> = {}): BanIdentity => ({
  id: 5,
  banId: 7,
  kind: 'meetup',
  value: '1044',
  addedBy: LEAD,
  createdAt: NOW,
  ...overrides,
});

function fakeDeps() {
  const repo = {
    addIdentity: vi.fn(
      async (
        banId: number,
        kind: BanIdentityKind,
        value: string,
        addedBy: string,
      ): Promise<BanIdentityOutcome> => ({
        ok: true,
        identity: identity({ banId, kind, value, addedBy }),
      }),
    ),
    identityRefusal: vi.fn(
      async (): Promise<'not-active' | 'duplicate' | 'too-many' | undefined> =>
        undefined,
    ),
    bansHolding: vi.fn(async (): Promise<BanHolder[]> => []),
    removeIdentity: vi.fn(async (): Promise<BanIdentity | undefined> =>
      identity(),
    ),
  };
  const deps = {
    now: () => NOW,
    repository: vi.fn(async () => repo),
    moderationLog: vi.fn(async (_entry: unknown) => true),
    isLeadership: vi.fn(async () => true),
    isStaffAccount: vi.fn(async () => false),
  } satisfies BanIdentityDeps;
  return { deps, repo };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const input = (overrides: Record<string, unknown> = {}) => ({
  actor: LEAD,
  banId: 7,
  kind: 'meetup' as unknown,
  value: '1044' as unknown,
  confirm: undefined as unknown,
  ...overrides,
});

const HOLDER: BanHolder = {
  banId: 12,
  memberId: '1002',
  memberName: 'Sample Other',
  active: true,
};

describe('parseIdentityValue', () => {
  const parse = (kind: BanIdentityKind, raw: string) =>
    parseIdentityValue(kind, raw, NOW);

  it('takes a Meetup id, or the member number out of a profile link', () => {
    for (const raw of [
      '1044',
      '  1044 ',
      'https://www.meetup.com/members/1044/',
      'http://meetup.com/members/1044',
      'www.meetup.com/members/1044?x=1',
      'https://www.meetup.com/some-group/members/1044/#top',
      'https://www.meetup.com/en-US/some-group/members/1044/',
      'https://www.meetup.com/members/1044/group/38240635/',
      'https://www.meetup.com/members/1044/profile/?x=1',
    ]) {
      expect(parse('meetup', raw)).toEqual({ ok: true, value: '1044' });
    }
  });

  it('refuses anything else as a Meetup id', () => {
    for (const raw of [
      '',
      '0',
      '0123',
      '-5',
      '+5',
      '1e9',
      '12a4',
      '١٢٣',
      '10 44',
      '1'.repeat(21),
      'https://example.com/members/1044/',
      'https://meetup.com.example.com/members/1044/',
      'https://www.meetup.com/members/',
      'https://www.meetup.com/members/1044x/',
      `https://www.meetup.com/members/${DISCORD}/`,
      '<https://www.meetup.com/members/81/> <https://www.meetup.com/members/82/>',
      '1044\u0000',
    ]) {
      expect(parse('meetup', raw), raw).toEqual({
        ok: false,
        code: 'identity-bad-meetup-id',
      });
    }
    expect(parse('meetup', '9'.repeat(16))).toMatchObject({ ok: true });
  });

  it('reads the number from a phone link and one in angle brackets', () => {
    for (const raw of [
      'm.meetup.com/members/1044',
      'https://m.meetup.com/some-group/members/1044/',
      '<https://www.meetup.com/members/1044/>',
      '<https://www.meetup.com/members/1044>',
    ]) {
      expect(parse('meetup', raw), raw).toEqual({ ok: true, value: '1044' });
    }
  });

  it('says so when a Discord mention or profile link is given as a Meetup id', () => {
    for (const raw of [
      `<@${DISCORD}>`,
      `<@!${DISCORD}>`,
      `@${DISCORD}`,
      `https://discord.com/users/${DISCORD}`,
    ]) {
      expect(parse('meetup', raw), raw).toEqual({
        ok: false,
        code: 'identity-looks-like-discord',
      });
    }
  });

  it('says so when a Meetup id looks like a Discord id', () => {
    for (const raw of [
      DISCORD,
      ` ${DISCORD} `,
      '1'.repeat(17),
      '1234567890123456789',
      '9'.repeat(20),
    ]) {
      expect(parse('meetup', raw), raw).toEqual({
        ok: false,
        code: 'identity-looks-like-discord',
      });
    }
  });

  it('takes a Discord id only as a real 64-bit snowflake', () => {
    expect(parse('discord', ` ${DISCORD} `)).toEqual({
      ok: true,
      value: DISCORD,
    });
    for (const raw of [
      '',
      '123',
      '1'.repeat(16),
      '033333333333333333',
      '18446744073709551616',
      '99999999999999999999',
      // Inside 64 bits, but made after today.
      '18446744073709551615',
      '<@123>',
      `<@${DISCORD}> <@${DISCORD}>`,
      `https://example.com/users/${DISCORD}`,
      '<@18446744073709551615>',
      '3333333333333333.3',
      '٣٣٣٣٣٣٣٣٣٣٣٣٣٣٣٣٣٣',
    ]) {
      expect(parse('discord', raw), raw).toEqual({
        ok: false,
        code: 'identity-bad-discord-id',
      });
    }
  });

  it('reads the Discord id from a mention or a profile link', () => {
    for (const raw of [
      `<@${DISCORD}>`,
      ` <@!${DISCORD}> `,
      `@${DISCORD}`,
      `https://discord.com/users/${DISCORD}`,
      `<https://discord.com/users/${DISCORD}>`,
      `https://discordapp.com/users/${DISCORD}/`,
      `discord://-/users/${DISCORD}`,
    ]) {
      expect(parse('discord', raw), raw).toEqual({ ok: true, value: DISCORD });
    }
  });

  it('cleans a name: trimmed, one line, no bidi, invisible or control characters', () => {
    expect(
      parse('name', ' \u202eT.\u200b\t Per\u0007\u0085son\u2066 \r\n Two '),
    ).toEqual({ ok: true, value: 'T. Per son Two' });
    // Vietnamese typed with combining marks is stored composed.
    expect(parse('name', 'Trâ\u0300n')).toEqual({ ok: true, value: 'Trần' });
    // Markup is text; the page escapes it.
    expect(parse('name', '<b>x</b>')).toEqual({ ok: true, value: '<b>x</b>' });
  });

  it('refuses an id or a profile link given as a name', () => {
    for (const raw of [
      DISCORD,
      ` ${DISCORD}\u200b `,
      '1'.repeat(17),
      '9'.repeat(20),
      '３３３３３３３３３３３３３３３３３３',
      'https://www.meetup.com/members/9500/',
      'meetup.com/some-group/members/9500/profile/',
      '<https://www.meetup.com/members/9500/>',
      '<https://www.meetup.com/members/9500>',
      'm.meetup.com/members/9500',
      `<@${DISCORD}>`,
      ` <@!${DISCORD}> `,
      `@${DISCORD}`,
      `https://discord.com/users/${DISCORD}`,
      `discord.com/users/${DISCORD}/`,
      `<https://discord.com/users/${DISCORD}>`,
      `https://www.discord.com/users/${DISCORD}?x=1`,
      `https://discordapp.com/users/${DISCORD}`,
      `https://ptb.discord.com/users/${DISCORD}`,
      `canary.discord.com/users/${DISCORD}`,
      `discord://-/users/${DISCORD}`,
      `discord://discord.com/users/${DISCORD}`,
      '<https://www.meetup.com/members/81/> <https://www.meetup.com/members/82/>',
      `<@${DISCORD}> <@${DISCORD}>`,
    ]) {
      expect(parse('name', raw), raw).toEqual({
        ok: false,
        code: 'identity-name-is-account',
      });
    }
  });

  it('keeps ordinary names that hold digits or mention a site', () => {
    for (const raw of [
      '1044',
      'Sample 88',
      '2 Fast',
      'sample1234567890123456789',
      `Sample ${DISCORD}`,
      '1'.repeat(16),
      '1'.repeat(21),
      'members of meetup.com',
      'https://www.meetup.com/some-group/',
      '@sample.birch',
      '@1044',
      '<3 Sample',
      '<Sample>',
      `Sample <@${DISCORD}>`,
      `<@${DISCORD}> Sample`,
      `@${DISCORD} Sample`,
      `notdiscord.com/users/${DISCORD}`,
      `ptbxdiscord.com/users/${DISCORD}`,
      `discord.com.example.com/users/${DISCORD}`,
      'discord.com/users/sample',
      'xm.meetup.com/members/9500',
    ]) {
      expect(parse('name', raw), raw).toEqual({ ok: true, value: raw });
    }
  });

  it('refuses a name that draws nothing', () => {
    for (const raw of [
      '\u2800',
      '\u2800 \u2800',
      '\ufe0f',
      '\u{e0061}\u{e0062}',
      '\u3164',
      '\u200b',
    ]) {
      expect(parse('name', raw), JSON.stringify(raw)).toEqual({
        ok: false,
        code: 'identity-bad-name',
      });
    }
    // Drawn with a joiner and a variation selector: kept whole.
    for (const raw of ['\u2764\ufe0f', '\u{1f469}\u200d\u{1f373}', 'Trần']) {
      expect(parse('name', raw)).toEqual({ ok: true, value: raw });
    }
  });

  it('refuses a name with nothing to see, or over 500 characters', () => {
    for (const raw of ['', '   ', '\u202e\u200b', '\u0000']) {
      expect(parse('name', raw), JSON.stringify(raw)).toEqual({
        ok: false,
        code: 'identity-bad-name',
      });
    }
    expect(parse('name', '\u{1F600}a'.repeat(250))).toMatchObject({ ok: true });
    expect(parse('name', 'a'.repeat(501))).toEqual({
      ok: false,
      code: 'identity-name-too-long',
    });
    // Counted after it is composed and cleaned.
    expect(parse('name', '\ufdfa'.repeat(400))).toEqual({
      ok: false,
      code: 'identity-name-too-long',
    });
  });
});

describe('addBanIdentity', () => {
  it('stores each kind, cleaned, as the actor', async () => {
    for (const [kind, raw, stored] of [
      ['meetup', 'https://www.meetup.com/members/1044/', '1044'],
      ['discord', DISCORD, DISCORD],
      ['name', '  T.  Person ', 'T. Person'],
    ]) {
      const { deps, repo } = fakeDeps();
      // eslint-disable-next-line no-await-in-loop
      const result = await addBanIdentity(deps, input({ kind, value: raw }));
      expect(result).toEqual({ code: 'identity-added' });
      expect(repo.addIdentity).toHaveBeenCalledWith(7, kind, stored, LEAD);
    }
  });

  it('logs the ban number and the kind, never the value', async () => {
    const { deps } = fakeDeps();
    await addBanIdentity(deps, input({ kind: 'name', value: 'Sample Secret' }));
    await settle();
    expect(deps.moderationLog).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(deps.moderationLog.mock.calls[0][0]);
    expect(text).toContain(`<@${LEAD}>`);
    expect(text).toContain('#7');
    expect(text).toContain('Other name');
    expect(text).not.toContain('Secret');
  });

  it('refuses bad input before the gate and touches nothing', async () => {
    for (const [over, code] of [
      [{ kind: 'email' }, 'invalid'],
      [{ kind: ['meetup'] }, 'invalid'],
      [{ kind: undefined }, 'invalid'],
      [{ value: undefined }, 'identity-bad-meetup-id'],
      [{ value: ['1044'] }, 'invalid'],
      [{ banId: 0 }, 'invalid'],
      [{ banId: 2 ** 31 }, 'invalid'],
      [{ actor: 'nobody' }, 'invalid'],
    ] as const) {
      const { deps } = fakeDeps();
      // eslint-disable-next-line no-await-in-loop
      expect(await addBanIdentity(deps, input(over))).toEqual({ code });
      expect(deps.isLeadership).not.toHaveBeenCalled();
      expect(deps.repository).not.toHaveBeenCalled();
      expect(deps.isStaffAccount).not.toHaveBeenCalled();
    }
  });

  it('only Leadership adds, and an unanswered check adds nothing', async () => {
    const { deps } = fakeDeps();
    deps.isLeadership.mockResolvedValueOnce(false);
    expect(await addBanIdentity(deps, input())).toEqual({
      code: 'not-leadership',
    });
    deps.isLeadership.mockRejectedValueOnce(new Error('down'));
    expect(await addBanIdentity(deps, input())).toEqual({
      code: 'leadership-unavailable',
    });
    expect(deps.repository).not.toHaveBeenCalled();
  });

  it('answers a duplicate, a full ban and a lifted one, and logs none', async () => {
    for (const [reason, code] of [
      ['duplicate', 'identity-duplicate'],
      ['too-many', 'identity-too-many'],
      ['not-active', 'not-active'],
    ] as const) {
      const { deps, repo } = fakeDeps();
      repo.addIdentity.mockResolvedValue({ ok: false, reason });
      // eslint-disable-next-line no-await-in-loop
      expect(await addBanIdentity(deps, input())).toEqual({ code });
      // eslint-disable-next-line no-await-in-loop
      await settle();
      expect(deps.moderationLog).not.toHaveBeenCalled();
    }
  });

  it('warns first when the account belongs to staff, and adds only once confirmed', async () => {
    const { deps, repo } = fakeDeps();
    deps.isStaffAccount.mockResolvedValue(true);
    const first = await addBanIdentity(deps, input());
    expect(first).toEqual({
      code: 'identity-check',
      warnings: [{ kind: 'staff' }],
      confirm: expect.any(String) as string,
    });
    expect(deps.isStaffAccount).toHaveBeenCalledWith('meetup', '1044');
    expect(repo.addIdentity).not.toHaveBeenCalled();
    if (!('confirm' in first)) throw new Error('no warning');
    const second = await addBanIdentity(
      deps,
      input({ confirm: first.confirm }),
    );
    expect(second).toEqual({ code: 'identity-added' });
    expect(repo.addIdentity).toHaveBeenCalledTimes(1);
  });

  it('warns with the other bans the account is on, whatever their state', async () => {
    const { deps, repo } = fakeDeps();
    const lifted = { ...HOLDER, banId: 3, active: false };
    repo.bansHolding.mockResolvedValue([HOLDER, lifted]);
    expect(await addBanIdentity(deps, input())).toMatchObject({
      code: 'identity-check',
      warnings: [
        { kind: 'other-ban', ban: HOLDER },
        { kind: 'other-ban', ban: lifted },
      ],
    });
    expect(repo.bansHolding).toHaveBeenCalledWith('meetup', '1044', 7);
    expect(repo.addIdentity).not.toHaveBeenCalled();
  });

  it('a confirmation is for one value and one set of warnings', async () => {
    const { deps, repo } = fakeDeps();
    deps.isStaffAccount.mockResolvedValue(true);
    const first = await addBanIdentity(deps, input());
    if (!('confirm' in first)) throw new Error('no warning');
    // Another value, typed after ticking the box.
    expect(
      await addBanIdentity(
        deps,
        input({ value: '1055', confirm: first.confirm }),
      ),
    ).toMatchObject({ code: 'identity-check' });
    // The same value, but something new to be warned about.
    repo.bansHolding.mockResolvedValue([HOLDER]);
    expect(
      await addBanIdentity(deps, input({ confirm: first.confirm })),
    ).toMatchObject({
      code: 'identity-check',
      warnings: [{ kind: 'staff' }, { kind: 'other-ban' }],
    });
    // Another ban.
    repo.bansHolding.mockResolvedValue([]);
    expect(
      await addBanIdentity(deps, input({ banId: 8, confirm: first.confirm })),
    ).toMatchObject({ code: 'identity-check' });
    expect(
      await addBanIdentity(deps, input({ confirm: [first.confirm] })),
    ).toMatchObject({ code: 'identity-check' });
    expect(repo.addIdentity).not.toHaveBeenCalled();
  });

  it('says so when the staff check cannot answer, or is slow', async () => {
    const { deps, repo } = fakeDeps();
    deps.isStaffAccount.mockRejectedValue(new Error('down'));
    expect(await addBanIdentity(deps, input())).toMatchObject({
      code: 'identity-check',
      warnings: [{ kind: 'staff-unknown' }],
    });
    vi.useFakeTimers();
    try {
      deps.isStaffAccount.mockReturnValue(new Promise(() => {}));
      const slow = addBanIdentity(deps, input());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await slow).toMatchObject({
        code: 'identity-check',
        warnings: [{ kind: 'staff-unknown' }],
      });
    } finally {
      vi.useRealTimers();
    }
    expect(repo.addIdentity).not.toHaveBeenCalled();
  });

  it('a value the ban already has is a duplicate, never a warning to confirm', async () => {
    const { deps, repo } = fakeDeps();
    deps.isStaffAccount.mockResolvedValue(true);
    repo.identityRefusal.mockResolvedValue('duplicate');
    expect(await addBanIdentity(deps, input())).toEqual({
      code: 'identity-duplicate',
    });
  });

  it('a name is never checked against accounts', async () => {
    const { deps, repo } = fakeDeps();
    deps.isStaffAccount.mockResolvedValue(true);
    repo.bansHolding.mockResolvedValue([HOLDER]);
    expect(
      await addBanIdentity(deps, input({ kind: 'name', value: 'T. Person' })),
    ).toEqual({ code: 'identity-added' });
    expect(deps.isStaffAccount).not.toHaveBeenCalled();
    expect(repo.bansHolding).not.toHaveBeenCalled();
  });
});

describe('removeBanIdentity', () => {
  const remove = (overrides: Record<string, unknown> = {}) => ({
    actor: LEAD,
    banId: 7,
    identityId: 5,
    ...overrides,
  });

  it('removes through its ban and logs the kind, never the value', async () => {
    const { deps, repo } = fakeDeps();
    expect(await removeBanIdentity(deps, remove())).toEqual({
      code: 'identity-removed',
    });
    expect(repo.removeIdentity).toHaveBeenCalledWith(7, 5);
    await settle();
    const text = JSON.stringify(deps.moderationLog.mock.calls[0][0]);
    expect(text).toContain('#7');
    expect(text).toContain('Meetup id');
    expect(text).not.toContain('1044');
  });

  it('says when it was already gone, and logs nothing', async () => {
    const { deps, repo } = fakeDeps();
    repo.removeIdentity.mockResolvedValue(undefined);
    expect(await removeBanIdentity(deps, remove())).toEqual({
      code: 'identity-gone',
    });
    await settle();
    expect(deps.moderationLog).not.toHaveBeenCalled();
  });

  it('only Leadership removes; bad ids touch nothing', async () => {
    const { deps } = fakeDeps();
    deps.isLeadership.mockResolvedValueOnce(false);
    expect(await removeBanIdentity(deps, remove())).toEqual({
      code: 'not-leadership',
    });
    expect(await removeBanIdentity(deps, remove({ identityId: 0 }))).toEqual({
      code: 'invalid',
    });
    expect(await removeBanIdentity(deps, remove({ actor: 'x' }))).toEqual({
      code: 'invalid',
    });
    expect(deps.repository).not.toHaveBeenCalled();
  });
});

describe('adding an account of someone with an event coming up', () => {
  const EVENTS = {
    known: true as const,
    feesKnown: true,
    events: [
      {
        id: '10',
        title: 'Sample event',
        eventUrl: '',
        startsAt: '2027-01-09T19:00:00-08:00',
        endsAt: '2027-01-10T06:00:00.000Z',
        onNow: false,
        otherHosts: [],
      },
    ],
  };
  const setup = (events: BanEvents) => {
    const { deps, repo } = fakeDeps();
    const eventsOf = vi.fn(async () => events);
    return { deps: { ...deps, eventsOf }, repo, eventsOf };
  };

  it('is asked about in the check step, and added once confirmed without looking again', async () => {
    const { deps, repo, eventsOf } = setup(EVENTS);
    const first = await addBanIdentity(deps, input());
    expect(first).toMatchObject({
      code: 'identity-check',
      warnings: [{ kind: 'events', events: EVENTS }],
    });
    expect(repo.addIdentity).not.toHaveBeenCalled();
    if (!('confirm' in first)) throw new Error('no warning');
    // Meetup stops answering in between: it does not matter any more.
    eventsOf.mockResolvedValue({ known: false });
    expect(
      await addBanIdentity(deps, input({ confirm: first.confirm })),
    ).toEqual({ code: 'identity-added', stepsFor: 7 });
    expect(eventsOf).toHaveBeenCalledTimes(1);
  });

  it('beside another warning, both are shown and one tick answers both', async () => {
    const { deps, repo } = setup({ known: false });
    repo.bansHolding.mockResolvedValue([HOLDER]);
    const first = await addBanIdentity(deps, input());
    if (!('confirm' in first)) throw new Error('no warning');
    expect(first.warnings.map((w) => w.kind)).toEqual(['other-ban', 'events']);
    expect(
      await addBanIdentity(deps, input({ confirm: first.confirm })),
    ).toMatchObject({ code: 'identity-added' });
  });

  it('a Discord account is looked up as one, and a name not at all', async () => {
    const { deps, eventsOf } = setup({ ...EVENTS, events: [] });
    expect(
      await addBanIdentity(deps, input({ kind: 'discord', value: DISCORD })),
    ).toEqual({ code: 'identity-added' });
    expect(eventsOf).toHaveBeenCalledWith({
      meetupIds: [],
      discordIds: [DISCORD],
    });
    eventsOf.mockClear();
    await addBanIdentity(deps, input({ kind: 'name', value: 'Sample Wren' }));
    expect(eventsOf).not.toHaveBeenCalled();
  });
});
