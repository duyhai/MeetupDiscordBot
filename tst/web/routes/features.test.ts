import { afterEach, describe, expect, it, vi } from 'vitest';

import { FEATURES, FeatureKey } from '../../../src/lib/features/flags.js';
import {
  BetaTester,
  StoredFlag,
} from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { escapeHtml } from '../../../src/web/html.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { PAGE_ADDRESS_SCRIPT } from '../../../src/web/pageKit.js';
import { FEATURE_RESULT_MESSAGES } from '../../../src/web/routes/features.js';
import {
  ORIGIN,
  USER,
  closeServers,
  makeApp,
  signIn,
} from '../dashboardHarness.js';
import {
  PAGE_NOW,
  fakeFeatureFlags,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeServers();
});

const KEY = 'test-feature' as FeatureKey;
const REGISTRY = {
  [KEY]: { name: 'Test feature', description: 'Only in tests.', built: true },
};
const NOT_BUILT = { [KEY]: { ...REGISTRY[KEY], built: false } };
const PAGE = '/dashboard/features';
const FLAG = `${PAGE}/${KEY}`;
const TESTERS = `${PAGE}/testers`;
const OTHER = '323456789012345678';

const tester = (id: string): BetaTester => ({
  meetupMemberId: id,
  addedBy: OTHER,
  addedAt: new Date('2026-08-01T19:00:00Z'),
});

async function setup(
  options: {
    leader?: boolean | Error;
    flag?: Partial<StoredFlag>;
    testers?: BetaTester[];
    names?: Record<string, string>;
    /** NOT_BUILT, or undefined for the real one; REGISTRY by default. */
    registry?: typeof REGISTRY | undefined;
  } = {},
) {
  const store = fakeFeatureFlags(options.flag, options.testers);
  const isLeadership = vi.fn(async (_id: string) => {
    if (options.leader instanceof Error) {
      throw options.leader;
    }
    return options.leader ?? true;
  });
  const audit = vi.fn().mockResolvedValue(true);
  const forget = vi.fn();
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership,
          audit,
          featureFlags: async () => store,
          features: { forget },
          featureRegistry: 'registry' in options ? options.registry : REGISTRY,
          staffNames: async () => options.names ?? {},
        }),
      }),
  });
  const cookie = await signIn(req);
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const token = /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '';
  const get = async (path = PAGE) => req.get(path).set('Cookie', cookie);
  const post = async (body: Record<string, string>, path = FLAG) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token, ...body });
  return { store, isLeadership, audit, forget, get, post };
}

const squash = (text: string) => text.replace(/\s+/g, ' ');
const resultOf = (res: { headers: Record<string, unknown> }) =>
  new URL(String(res.headers.location), 'http://x').searchParams.get('result');

/** Refused with the page itself: 422, one message, and no address to follow. */
const expectRefused = (
  res: { status: number; text: string; headers: Record<string, unknown> },
  code: keyof typeof FEATURE_RESULT_MESSAGES,
) => {
  expect(res.status).toBe(422);
  expect(res.headers.location).toBeUndefined();
  expect(squash(res.text)).toContain(
    `id="feature-refused">${FEATURE_RESULT_MESSAGES[code]}</p>`,
  );
};

describe('Features page', () => {
  it('shows each feature with its stage', async () => {
    const never = await (await setup()).get();
    expect(never.status).toBe(200);
    expect(never.text).toContain('Test feature');
    expect(never.text).toContain('Only in tests.');
    expect(never.text).toMatch(/<span class="badge neutral">Off<\/span>/);
    expect(never.text).toContain('Never changed');

    const { get } = await setup({
      flag: {
        stage: 'percent',
        percent: 25,
        version: 3,
        changedBy: OTHER,
        changedAt: new Date('2026-08-02T03:00:00Z'),
      },
      names: { [OTHER]: 'Lee <b>' },
    });
    const { text } = await get();
    expect(text).toMatch(/Some members \(25%\)<\/span>/);
    // Pacific: Aug 1, though it is Aug 2 in UTC.
    expect(text).toContain('Aug 1, 2026');
    expect(text).toContain('Lee &lt;b&gt;');
    expect(text).toContain('name="version" value="3"');
    expect(text).toContain('value="25"');
    for (const label of [
      'Off',
      'Leadership',
      'Beta testers',
      'Some members',
      'Everyone',
    ]) {
      expect(text).toMatch(
        new RegExp(`<option[^>]*>\\s*${label}\\s*</option>`),
      );
    }
    expect(text).toMatch(/<option value="percent" selected>/);
  });

  it('lists the beta testers with a Meetup link and who added them', async () => {
    const { get } = await setup({ testers: [tester('4242')] });
    const { text } = await get();
    expect(text).toContain('https://www.meetup.com/members/4242/');
    expect(text).toContain(`https://discord.com/users/${OTHER}`);
    expect(text).toContain('Aug 1, 2026');
    const empty = await (await setup()).get();
    expect(empty.text).toContain('No one is on the list yet.');
  });

  it('a store that cannot be read is a 503, never "Off"', async () => {
    const { get, store } = await setup();
    store.get.mockRejectedValue(new Error('db down'));
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('>Off<');
  });

  it('only fixed text comes from ?result=', async () => {
    const { get } = await setup();
    expect((await get(`${PAGE}?result=changed`)).text).toContain(
      FEATURE_RESULT_MESSAGES.changed,
    );
    const odd = await get(`${PAGE}?result=toString`);
    expect(odd.status).toBe(200);
    expect(odd.text).not.toContain('native code');
  });
});

describe('changing a stage', () => {
  it('leadership can change the stage, and the change is audited', async () => {
    const { post, store, audit, forget, isLeadership } = await setup();
    isLeadership.mockClear();
    const res = await post({ stage: 'leadership', percent: '', version: '0' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${PAGE}?result=changed`);
    // Live, on the POST itself.
    expect(isLeadership).toHaveBeenCalledWith(USER.id);
    expect(store.set).toHaveBeenCalledWith(
      KEY,
      { stage: 'leadership', percent: 0 },
      0,
      USER.id,
    );
    expect(audit).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith({
      title: 'Feature stage changed',
      fields: [
        { name: 'Feature', value: 'Test feature', inline: true },
        { name: 'From', value: 'Off', inline: true },
        { name: 'To', value: 'Leadership', inline: true },
        { name: 'By', value: `<@${USER.id}>`, inline: true },
      ],
    });
  });

  it('Some members keeps the percentage, and the audit names it', async () => {
    const { post, store, audit } = await setup();
    await post({ stage: 'percent', percent: '25', version: '0' });
    expect(store.set.mock.calls[0][1]).toEqual({
      stage: 'percent',
      percent: 25,
    });
    expect(JSON.stringify(audit.mock.calls)).toContain('Some members (25%)');
  });

  it('a moderator sees no form and a POST is refused', async () => {
    const { get, post, store, audit } = await setup({
      leader: false,
      testers: [tester('4242')],
    });
    const page = await get();
    expect(page.status).toBe(200);
    expect(page.text).toContain('Test feature');
    expect(page.text).toContain('/members/4242/');
    expect(page.text).not.toContain(`action="${PAGE}`);
    expect(page.text).toContain('Only the 1.5 Leadership Team can change');
    const res = await post({ stage: 'on', version: '0', confirm: '1' });
    expect(resultOf(res)).toBe('not-leadership');
    await post({ change: 'add', memberId: '777' }, TESTERS);
    await post({ change: 'remove', memberId: '4242' }, TESTERS);
    expect(store.set).not.toHaveBeenCalled();
    expect(store.addTester).not.toHaveBeenCalled();
    expect(store.removeTester).not.toHaveBeenCalled();
    // Refusals are noted once a minute, not once a click.
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0][0]).toMatchObject({
      title: 'Feature change refused',
    });
  });

  it('Discord unreachable: refused, nothing saved', async () => {
    const { get, post, store } = await setup({ leader: new Error('down') });
    expect((await get()).text).not.toContain(`action="${PAGE}`);
    const res = await post({ stage: 'leadership', version: '0' });
    expect(resultOf(res)).toBe('leadership-unavailable');
    expect(
      resultOf(await post({ change: 'add', memberId: '777' }, TESTERS)),
    ).toBe('leadership-unavailable');
    expect(store.set).not.toHaveBeenCalled();
    expect(store.addTester).not.toHaveBeenCalled();
  });

  it('a missing CSRF token is refused', async () => {
    const { post, store } = await setup();
    const res = await post({ _csrf: '', stage: 'leadership', version: '0' });
    expect(res.status).toBe(403);
    expect(
      (await post({ _csrf: '', change: 'add', memberId: '777' }, TESTERS))
        .status,
    ).toBe(403);
    expect(store.set).not.toHaveBeenCalled();
    expect(store.addTester).not.toHaveBeenCalled();
  });

  it('an unknown key is 404', async () => {
    const { get, post, store } = await setup();
    const body = { stage: 'leadership', version: '0' };
    expect((await post(body, `${PAGE}/nope`)).status).toBe(404);
    expect((await post(body, `${PAGE}/toString`)).status).toBe(404);
    expect((await get(FLAG)).status).toBe(404);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('percent outside 1-99 is refused at Some members', async () => {
    const { post, store } = await setup();
    for (const percent of ['', '0', '100', '-5', '2.5', 'abc', '1e1']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await post({ stage: 'percent', percent, version: '0' });
      expectRefused(res, 'percent-invalid');
    }
    expect(store.set).not.toHaveBeenCalled();
  });

  it('an unknown stage or version is refused', async () => {
    const { post, store } = await setup();
    expect(resultOf(await post({ stage: 'all', version: '0' }))).toBe(
      'invalid',
    );
    expect(resultOf(await post({ stage: 'beta', version: '-1' }))).toBe(
      'invalid',
    );
    expect(resultOf(await post({ stage: 'beta' }))).toBe('invalid');
    expect(store.set).not.toHaveBeenCalled();
  });

  it('a stale version says it was changed by someone else and shows the current stage', async () => {
    const { post, audit, forget } = await setup({
      flag: {
        stage: 'beta',
        version: 2,
        changedBy: OTHER,
        changedAt: PAGE_NOW,
      },
    });
    const res = await post({ stage: 'leadership', version: '1' });
    expect(res.status).toBe(409);
    const text = squash(res.text);
    expect(text).toContain(
      'Test feature was changed by someone else while you had this page open',
    );
    expect(text).toContain('It is now Beta testers.');
    // The form is ready to try again from what is stored now.
    expect(text).toContain('name="version" value="2"');
    expect(audit).not.toHaveBeenCalled();
    // The other change may have come from another process.
    expect(forget).toHaveBeenCalled();
  });

  it('a second click on a saved change says it is already saved', async () => {
    const { post, store, audit } = await setup();
    await post({ stage: 'leadership', version: '0' });
    const res = await post({ stage: 'leadership', version: '0' });
    expect(res.status).toBe(200);
    expect(squash(res.text)).toContain(
      'Already saved. Test feature is now Leadership.',
    );
    expect(res.text).not.toContain('not saved');
    expect(res.text).not.toContain('someone else');
    expect(audit).toHaveBeenCalledTimes(1);
    await expect(store.get(KEY)).resolves.toMatchObject({ version: 1 });
  });

  it('a second click on "Show it to everyone" says it is already saved', async () => {
    const { post } = await setup();
    const body = { stage: 'on', version: '0', confirm: '1' };
    await post(body);
    expect(squash((await post(body)).text)).toContain(
      'Already saved. Test feature is now Everyone.',
    );
  });

  it('someone else making the same change is also "already saved"', async () => {
    const { post } = await setup({
      flag: { stage: 'beta', version: 2, changedBy: OTHER },
    });
    const res = await post({ stage: 'beta', version: '1' });
    expect(squash(res.text)).toContain(
      'Already saved. Test feature is now Beta testers.',
    );
    expect(res.text).not.toContain('not saved');
  });

  it('a different percentage is not "already saved"', async () => {
    const { post } = await setup();
    await post({ stage: 'percent', percent: '25', version: '0' });
    const res = await post({ stage: 'percent', percent: '30', version: '0' });
    expect(res.status).toBe(409);
    const text = squash(res.text);
    expect(text).toContain('You already changed Test feature');
    expect(text).toContain('This change was not saved.');
    expect(text).toContain('It is now Some members (25%).');
  });

  it('moving to Everyone asks for confirmation', async () => {
    const { post, store, audit } = await setup({
      flag: { stage: 'beta', version: 2, changedBy: OTHER },
    });
    const ask = await post({ stage: 'on', version: '2' });
    expect(ask.status).toBe(200);
    expect(ask.text).toContain('Show Test feature to everyone?');
    expect(squash(ask.text)).toContain('You can change it back');
    expect(ask.text).toContain('name="confirm" value="1"');
    expect(ask.text).toContain('name="version" value="2"');
    expect(ask.text).toContain(`action="${FLAG}"`);
    expect(store.set).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    const done = await post({ stage: 'on', version: '2', confirm: '1' });
    expect(resultOf(done)).toBe('changed');
    await expect(store.get(KEY)).resolves.toMatchObject({
      stage: 'on',
      version: 3,
    });
  });

  it('a stale move to Everyone is told so before the confirm step', async () => {
    const { post } = await setup({
      flag: { stage: 'beta', version: 2, changedBy: OTHER },
    });
    const res = await post({ stage: 'on', version: '1' });
    expect(res.status).toBe(409);
    expect(res.text).toContain('someone else');
  });

  it('a change made between the confirm step and the click is not overwritten', async () => {
    const { post, store } = await setup({
      flag: { stage: 'beta', version: 2, changedBy: OTHER },
    });
    await post({ stage: 'on', version: '2' });
    await store.set(KEY, { stage: 'off', percent: 0 }, 2, OTHER);
    const res = await post({ stage: 'on', version: '2', confirm: '1' });
    expect(res.status).toBe(409);
    expect(squash(res.text)).toContain('It is now Off.');
    await expect(store.get(KEY)).resolves.toMatchObject({
      stage: 'off',
    });
  });

  it('the same stage again is "nothing to change"', async () => {
    const { post, audit } = await setup();
    expect(resultOf(await post({ stage: 'off', version: '0' }))).toBe(
      'unchanged',
    );
    expect(audit).not.toHaveBeenCalled();
  });

  it('a failed save says so, and drops the kept flag in case it landed', async () => {
    const { post, store, audit, forget } = await setup();
    store.set.mockRejectedValueOnce(new Error('db down'));
    const res = await post({ stage: 'leadership', version: '0' });
    expect(resultOf(res)).toBe('error');
    expect(audit).not.toHaveBeenCalled();
    expect(forget).toHaveBeenCalled();
  });
});

describe('a typed percentage without Some members', () => {
  it.each(['off', 'leadership', 'beta', 'on'])(
    'at %s: says to choose Some members and changes nothing',
    async (stage) => {
      const { post, store, audit } = await setup({
        flag: { stage: 'beta', version: 2, changedBy: OTHER },
      });
      const res = await post({ stage, percent: '25', version: '2' });
      expectRefused(res, 'percent-needs-stage');
      expect(store.set).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
      expect(FEATURE_RESULT_MESSAGES['percent-needs-stage']).toContain(
        'To use a percentage, choose Some members.',
      );
    },
  );

  it('the percentage the form filled in itself does not count', async () => {
    const flag = {
      stage: 'percent',
      percent: 25,
      version: 3,
      changedBy: OTHER,
    } as const;
    const kept = await setup({ flag });
    expect(
      resultOf(
        await kept.post({ stage: 'leadership', percent: '25', version: '3' }),
      ),
    ).toBe('changed');
    const everyone = await setup({ flag });
    const ask = await everyone.post({
      stage: 'on',
      percent: '25',
      version: '3',
    });
    expect(ask.text).toContain('Show Test feature to everyone?');
    // Typed over: that is a percentage they meant to use.
    const typed = await setup({ flag });
    expectRefused(
      await typed.post({ stage: 'leadership', percent: '40', version: '3' }),
      'percent-needs-stage',
    );
  });
});

describe('a feature that is not built', () => {
  const ON = {
    stage: 'percent',
    percent: 25,
    version: 3,
    changedBy: OTHER,
    changedAt: new Date('2026-08-02T03:00:00Z'),
  } as const;

  it('says so, offers no form at Off, and still lets leadership edit the beta list', async () => {
    const { get, post, store } = await setup({ registry: NOT_BUILT });
    const { text } = await get();
    expect(text).toContain('Test feature');
    expect(squash(text)).toContain(
      "Not built yet: it can't be switched on.".replace("'", '&#39;'),
    );
    expect(text).not.toContain(`action="${FLAG}"`);
    expect(text).toContain(`action="${TESTERS}"`);
    expect(
      resultOf(await post({ change: 'add', memberId: '4242' }, TESTERS)),
    ).toBe('tester-added');
    expect(store.addTester).toHaveBeenCalledTimes(1);
  });

  it('the server refuses every stage but Off, confirmed or not', async () => {
    const { post, store, audit } = await setup({
      registry: NOT_BUILT,
      flag: ON,
    });
    for (const stage of ['leadership', 'beta', 'percent', 'on', 'x', '']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await post({
        stage,
        percent: '30',
        version: '3',
        confirm: '1',
      });
      expect(resultOf(res), stage).toBe('not-built');
    }
    expect(store.set).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('left at another stage, it offers only Off, and Off is saved and audited', async () => {
    const { get, post, store, audit, forget } = await setup({
      registry: NOT_BUILT,
      flag: ON,
    });
    const { text } = await get();
    expect(text).toContain(`action="${FLAG}"`);
    expect(text).toMatch(/type="hidden" name="stage" value="off"/);
    expect(text).toMatch(/type="hidden" name="version" value="3"/);
    expect(text).toContain('>Set to Off</button>');
    expect(text).not.toContain('<select name="stage"');

    expect(resultOf(await post({ stage: 'off', version: '3' }))).toBe(
      'changed',
    );
    expect(store.set).toHaveBeenCalledWith(
      KEY,
      { stage: 'off', percent: 0 },
      3,
      USER.id,
    );
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0][0]).toMatchObject({
      title: 'Feature stage changed',
    });
    expect(forget).toHaveBeenCalled();
    expect((await get()).text).not.toContain(`action="${FLAG}"`);
  });

  it('Off keeps the live Leadership check: a moderator sees no form and is refused', async () => {
    const { get, post, store } = await setup({
      registry: NOT_BUILT,
      flag: ON,
      leader: false,
    });
    expect((await get()).text).not.toContain(`action="${FLAG}"`);
    expect(resultOf(await post({ stage: 'off', version: '3' }))).toBe(
      'not-leadership',
    );
    expect(store.set).not.toHaveBeenCalled();
  });

  it('Off keeps the CSRF check', async () => {
    const { post, store } = await setup({ registry: NOT_BUILT, flag: ON });
    const res = await post({ stage: 'off', version: '3', _csrf: 'nope' });
    expect(res.status).toBe(403);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('Off on an old version says it was changed by someone else', async () => {
    const { post, audit } = await setup({ registry: NOT_BUILT, flag: ON });
    const res = await post({ stage: 'off', version: '2' });
    expect(res.status).toBe(409);
    expect(squash(res.text)).toContain('was changed by someone else');
    expect(audit).not.toHaveBeenCalled();
  });

  it('a built feature has the form and no note', async () => {
    const { text } = await (await setup()).get();
    expect(text).toContain(`action="${FLAG}"`);
    expect(text).not.toContain('Not built yet');
  });
});

it('the hosting path is on the page and can be changed', async () => {
  const { get } = await setup({ registry: undefined });
  const { text } = await get();
  expect(text).toContain('Become a host');
  expect(text).toContain(`action="${PAGE}/hosting-path"`);
});

describe('the activity log failing', () => {
  it.each([
    ['rejects', () => Promise.reject(new Error('discord down'))],
    [
      'throws',
      () => {
        throw new Error('discord down');
      },
    ],
  ])('a log that %s does not turn a save into an error', async (_n, fail) => {
    const { post, audit } = await setup();
    audit.mockImplementation(fail);
    expect(resultOf(await post({ stage: 'beta', version: '0' }))).toBe(
      'changed',
    );
    expect(
      resultOf(await post({ change: 'add', memberId: '4242' }, TESTERS)),
    ).toBe('tester-added');
    expect(audit).toHaveBeenCalledTimes(2);
  });
});

describe('the beta list', () => {
  it('adding a tester needs a numeric Meetup id', async () => {
    const { post, store } = await setup();
    for (const memberId of ['', 'abc', '0', '12a', '1'.repeat(21)]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await post({ change: 'add', memberId }, TESTERS);
      expect(resultOf(res), memberId).toBe('member-id-invalid');
    }
    expect(store.addTester).not.toHaveBeenCalled();
  });

  it('refuses to add a number as long as a Discord id, and still removes a stored one', async () => {
    const { get, post, store } = await setup({ testers: [tester(OTHER)] });
    for (const memberId of [
      OTHER,
      '1'.repeat(17),
      `https://www.meetup.com/members/${OTHER}/`,
    ]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await post({ change: 'add', memberId }, TESTERS);
      expect(resultOf(res), memberId).toBe('member-id-looks-like-discord');
    }
    expect(store.addTester).not.toHaveBeenCalled();
    const { text } = await get(`${PAGE}?result=member-id-looks-like-discord`);
    expect(squash(text)).toContain('That looks like a Discord id');
    await post({ change: 'remove', memberId: OTHER }, TESTERS);
    expect(store.removeTester).toHaveBeenCalledWith(OTHER, USER.id);
  });

  it.each([
    'https://www.meetup.com/members/4242/',
    'meetup.com/members/4242',
    ' https://www.meetup.com/some-group/members/4242/profile/?x=1 ',
  ])('takes the number from a profile address: %s', async (memberId) => {
    const { get, post, store } = await setup();
    expect(resultOf(await post({ change: 'add', memberId }, TESTERS))).toBe(
      'tester-added',
    );
    expect(store.addTester).toHaveBeenCalledWith('4242', USER.id);
    // The field must not cut an address short.
    const length = /name="memberId"[^>]*maxlength="(\d+)"/.exec(
      (await get()).text,
    )?.[1];
    expect(Number(length)).toBeGreaterThanOrEqual(200);
  });

  it.each([
    'https://example.com/members/4242/',
    'https://example.com/meetup.com/members/4242/',
    'https://meetup.com.example.com/members/4242/',
    'https://notmeetup.com/members/4242/',
    'https://www.meetup.com@example.com/members/4242/',
    'https://www.meetup.com/some-group/events/4242/',
    'https://www.meetup.com/members/',
    'https://www.meetup.com/members/0/',
  ])('refuses any other address: %s', async (memberId) => {
    const { post, store } = await setup();
    expect(resultOf(await post({ change: 'add', memberId }, TESTERS))).toBe(
      'member-id-invalid',
    );
    expect(store.addTester).not.toHaveBeenCalled();
  });

  it('adds and removes a tester at /features/testers, audited', async () => {
    const { post, store, audit, forget } = await setup();
    const add = await post({ change: 'add', memberId: ' 4242 ' }, TESTERS);
    expect(resultOf(add)).toBe('tester-added');
    expect(store.addTester).toHaveBeenCalledWith('4242', USER.id);
    expect(audit).toHaveBeenLastCalledWith({
      title: 'Beta tester added',
      fields: [
        { name: 'Meetup member', value: '4242', inline: true },
        { name: 'By', value: `<@${USER.id}>`, inline: true },
      ],
    });
    const remove = await post({ change: 'remove', memberId: '4242' }, TESTERS);
    expect(resultOf(remove)).toBe('tester-removed');
    expect(audit.mock.calls.at(-1)?.[0]).toMatchObject({
      title: 'Beta tester removed',
    });
    expect(store.list).toEqual([]);
    expect(forget).toHaveBeenCalledTimes(2);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('adding twice or removing someone absent says so, unaudited', async () => {
    const { post, audit } = await setup({ testers: [tester('4242')] });
    expect(
      resultOf(await post({ change: 'add', memberId: '4242' }, TESTERS)),
    ).toBe('already-tester');
    expect(
      resultOf(await post({ change: 'remove', memberId: '777' }, TESTERS)),
    ).toBe('not-tester');
    expect(
      resultOf(await post({ change: 'swap', memberId: '777' }, TESTERS)),
    ).toBe('invalid');
    expect(audit).not.toHaveBeenCalled();
  });
});

const row = (text: string) =>
  squash(/<ul class="ft-list">([\s\S]*?)<\/ul>/.exec(text)?.[1] ?? '');
const popup = (text: string, name = 'Test feature') =>
  row(text)
    .split('<li>')
    .find((li) => li.includes(`<h2>${name}</h2>`)) ?? '';

describe('one row each, with the form in a pop-up', () => {
  it('leadership: the form is in a pop-up behind a named Edit button', async () => {
    const { text } = await (await setup()).get();
    const li = popup(text);
    expect(li).toContain(
      '<summary class="button ghost" aria-label="Edit Test feature">Edit</summary>',
    );
    expect(li).toContain('Test feature: who sees it</h2>');
    // The whole form is inside the details, so it is there without scripts.
    const details = /<details class="ui-modal" data-modal>.*<\/details>/.exec(
      li,
    )?.[0];
    expect(details).toContain(`method="post" action="${FLAG}"`);
    expect(details).toMatch(/name="_csrf" value="[^"]+"/);
    expect(details).toContain('name="version" value="0"');
    expect(details).toContain('<select name="stage">');
    expect(details).toContain('name="percent"');
    expect(details).toContain('<button type="submit">Save</button>');
    expect(li).not.toContain('data-modal open');
  });

  it('a moderator sees the same rows with no Edit and nothing to send', async () => {
    const { text } = await (
      await setup({ leader: false, testers: [tester('4242')] })
    ).get();
    expect(popup(text)).toContain('Never changed.');
    const main = /<main[\s\S]*<\/main>/.exec(text)?.[0] ?? '';
    expect(main).toContain('Beta testers');
    expect(main).not.toMatch(/<form|_csrf|>Edit<|data-modal/);
  });

  it('keeps the explanation of the stages and of the beta list, folded', async () => {
    const { text } = await (await setup({ testers: [tester('4242')] })).get();
    const said = squash(text);
    expect(said).toContain('How the stages work');
    expect(said).toContain(
      'Each stage includes everyone in the ones before it: Leadership, Beta testers, Some members, Everyone.',
    );
    expect(said).toContain('1 person, one list for every feature');
    expect(said).toContain(
      'They see a feature from the Beta testers stage on.',
    );
    expect(said).not.toContain('<details class="ui-collapsible" open>');
  });

  it('every built feature has its row and its own form, a new one too; one not built has the row only', async () => {
    const added = {
      ...FEATURES,
      'added-later': {
        name: `Sample's "A & B" <later>`,
        description: `A flag another branch adds: a member's "x" & <y>.`,
        built: true,
      },
    };
    const { get } = await setup({
      registry: added,
    });
    const { text } = await get();
    const all = Object.entries(added);
    const built = all.filter(([, info]) => info.built);
    expect(text.match(/<summary class="button ghost"/g)).toHaveLength(
      built.length,
    );
    for (const [key, info] of all.filter(([, { built: is }]) => !is)) {
      expect(text).toContain(escapeHtml(info.name));
      expect(text).not.toContain(`action="${PAGE}/${key}"`);
    }
    for (const [key, info] of built) {
      // The page writes ' " & < > as entities: compare with what it writes.
      const name = escapeHtml(info.name);
      const li = popup(text, name);
      expect(li).toContain(`action="${PAGE}/${key}"`);
      expect(li).toContain(`aria-label="Edit ${name}"`);
      expect(li).toContain(escapeHtml(info.description));
    }
    // Spelled out for the invented one, so escapeHtml is not its own proof.
    const li = popup(text, 'Sample&#39;s &quot;A &amp; B&quot; &lt;later&gt;');
    expect(li).toContain(
      'A flag another branch adds: a member&#39;s &quot;x&quot; &amp; &lt;y&gt;.',
    );
    expect(text).not.toMatch(/<later>|<y>/);
  });
});

describe('a refused form opens again with what was typed', () => {
  const flag = { stage: 'beta', version: 2, changedBy: OTHER } as const;
  const BAD = { stage: 'percent', percent: '250', version: '2' };
  /** The pop-up's fields as they show, and the stored ones that wait in it. */
  const formOf = (text: string) => {
    const li = popup(text);
    const stored =
      /<template data-modal-stored>(.*?)<\/template>/.exec(li)?.[1] ?? '';
    return { li, shown: li.replace(stored, ''), stored };
  };

  it('a percentage out of range: open, kept, marked, with the message inside', async () => {
    const { post } = await setup({ flag });
    const res = await post(BAD);
    expectRefused(res, 'percent-invalid');
    const { shown } = formOf(res.text);
    expect(shown).toContain('<details class="ui-modal" data-modal open>');
    expect(shown).toMatch(/<option value="percent" selected>/);
    expect(shown).toMatch(
      /value="250" aria-invalid="true" aria-describedby="feature-refused" autofocus/,
    );
    expect(shown).toContain('id="feature-refused"');
    expect(res.text.match(/id="feature-refused"/g)).toHaveLength(1);
    expect(res.text.match(/data-modal open/g)).toHaveLength(1);
  });

  it('a percentage without Some members: both kept, the stage takes the focus', async () => {
    const { post } = await setup({ flag });
    const { shown } = formOf(
      (await post({ stage: 'leadership', percent: '30', version: '2' })).text,
    );
    expect(shown).toMatch(/<option value="leadership" selected>/);
    expect(shown).toContain('value="30"');
    expect(shown).toContain(
      '<select name="stage" aria-describedby="feature-refused" autofocus>',
    );
  });

  it('the stored values wait beside the refused ones, for the next Edit', async () => {
    const { post } = await setup({ flag });
    const { stored } = formOf((await post(BAD)).text);
    expect(stored).toMatch(/<option value="beta" selected>/);
    expect(stored).toContain('name="version" value="2"');
    expect(stored).toContain('step="1" value=""');
    expect(stored).not.toMatch(/250|autofocus|aria-invalid|feature-refused/);
  });

  it('keeps the version it was built on, so a change in between is still caught', async () => {
    const { post, store } = await setup({ flag });
    await store.set(KEY, { stage: 'off', percent: 0 }, 2, OTHER);
    const { shown, stored } = formOf((await post(BAD)).text);
    expect(shown).toContain('name="version" value="2"');
    expect(stored).toContain('name="version" value="3"');
    expect((await post({ ...BAD, percent: '25' })).status).toBe(409);
  });

  it('changed by someone else: open with what was picked, on the version now stored', async () => {
    const { post } = await setup({ flag });
    const res = await post({ stage: 'percent', percent: '40', version: '1' });
    expect(res.status).toBe(409);
    const { shown, stored } = formOf(res.text);
    expect(shown).toContain('data-modal open');
    expect(shown).toContain('It is now Beta testers.');
    expect(shown).toContain('name="version" value="2"');
    expect(shown).toMatch(/<option value="percent" selected>/);
    expect(shown).toContain('value="40"');
    expect(stored).toMatch(/<option value="beta" selected>/);
  });

  it('typed text is escaped', async () => {
    const { post } = await setup({ flag });
    const { text } = await post({ ...BAD, percent: '"><b>x' });
    expect(text).not.toContain('<b>x');
    expect(formOf(text).shown).toContain('value="&quot;&gt;&lt;b&gt;x"');
  });

  it('a reload or Back after a refusal reads the page: its address is the page, with nothing typed', async () => {
    const { post, get } = await setup({ flag });
    const { text: plain } = await get();
    expect(plain).not.toContain('data-address');
    for (const body of [BAD, { ...BAD, percent: '40', version: '1' }]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { text } = await post(body);
      expect(text).toContain(
        ` data-address="${PAGE}">${PAGE_ADDRESS_SCRIPT.value}</script>`,
      );
    }
    // What a reload then reads: the stored form, closed, and no message.
    const again = popup((await get()).text);
    expect(again).toMatch(/<option value="beta" selected>/);
    expect(again).not.toMatch(/data-modal open|feature-refused|250/);
  });

  it('Safari reloads a refusal by sending the form to the page: it reads the page and saves nothing', async () => {
    for (const leader of [true, false]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { post, store } = await setup({ flag, leader });
      for (const body of [BAD, { ...BAD, percent: '25' }]) {
        // eslint-disable-next-line no-await-in-loop -- in order
        const res = await post(body, PAGE);
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe(PAGE);
      }
      expect(store.set).not.toHaveBeenCalled();
    }
  });

  it('an address never fills or opens a form, whatever it holds', async () => {
    const leader = await setup({ flag });
    const plain = popup((await leader.get()).text);
    for (const result of [
      'percent-invalid',
      'percent-needs-stage',
      'changed',
      'nope',
    ]) {
      for (const version of ['0', '2', '9']) {
        // eslint-disable-next-line no-await-in-loop -- in order
        const { status, text } = await leader.get(
          `${PAGE}?result=${result}&open=${KEY}&stage=percent&percent=99&version=${version}`,
        );
        expect(status).toBe(200);
        // Byte for byte the form of the page itself.
        expect(popup(text)).toBe(plain);
      }
    }
  });

  it('the address may still say which line to show, above the list', async () => {
    const { get } = await setup({ flag });
    const { text } = await get(`${PAGE}?result=percent-invalid`);
    expect(squash(text)).toContain(FEATURE_RESULT_MESSAGES['percent-invalid']);
    expect(popup(text)).not.toContain('feature-refused');
  });
});

it('the beta list is unfolded after a change to it, or a refused one, and not by an address of its own', async () => {
  const OPEN = '<details class="ui-collapsible" open>';
  const { get, post } = await setup();
  for (const memberId of ['4242', 'abc']) {
    // eslint-disable-next-line no-await-in-loop -- in order
    const res = await post({ change: 'add', memberId }, TESTERS);
    expect(String(res.headers.location)).toMatch(/\?result=[a-z-]+$/);
    // eslint-disable-next-line no-await-in-loop -- in order
    expect((await get(res.headers.location)).text).toContain(OPEN);
  }
  expect((await get(`${PAGE}?open=testers`)).text).not.toContain(OPEN);
});

it('on paper the folds of this page show what is in them', async () => {
  const { text } = await (await setup()).get();
  expect(text.match(/<div class="card paper-open">/g)).toHaveLength(2);
  expect(text.match(/<details class="ui-collapsible">/g)).toHaveLength(2);
});
