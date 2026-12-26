/**
 * A ban's other accounts and names on the Banned page: the tags on the row,
 * the add and remove forms in the Manage pop-up, and the Reference view.
 * Every person and id here is made up.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SERVER_ROLES } from '../../../src/constants.js';
import type { BanIdentity, BanRow } from '../../../src/lib/bans/types.js';
import { dashboardRoleChecks } from '../../../src/web/roleGate.js';
import { STYLE } from '../../../src/web/pages.js';
import { BAN_REQUEST_DEADLINE_MS } from '../../../src/web/routes/bans.js';
import {
  DashboardPageDeps,
  registerAllProtectedRoutes,
} from '../../../src/web/routes/dashboardPages.js';
import { ORIGIN, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  DISCORD_SUBJECT,
  PAGE_NOW,
  banIdentity,
  banRow,
  fakeBanActions,
  fakeBans,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  return closeServers();
});

const TAB = '/dashboard/bans';
const DISCORD = '333333333333333333';
const BIRCH = () =>
  banRow({ id: 4, memberId: '9004', memberName: 'Sample Birch Tran' });
const ALDER = () =>
  banRow({ id: 3, memberId: '9003', memberName: 'Sample Alder Nguyen' });
const THREE = (): BanIdentity[] => [
  banIdentity({ id: 61, banId: 4, value: '9104' }),
  banIdentity({ id: 62, banId: 4, kind: 'discord', value: DISCORD }),
  banIdentity({ id: 63, banId: 4, kind: 'name', value: 'Birchy T (sample)' }),
];

async function setup(
  options: {
    active?: BanRow[];
    lifted?: BanRow[];
    identities?: BanIdentity[];
    leader?: boolean;
    pages?: Partial<DashboardPageDeps>;
  } = {},
) {
  const { leader = true } = options;
  const bans = fakeBans(
    { active: options.active ?? [ALDER(), BIRCH()], lifted: options.lifted },
    {},
    options.identities ?? THREE(),
  );
  const banActions = fakeBanActions();
  const role = leader ? SERVER_ROLES.leadership : SERVER_ROLES.moderator;
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    ...dashboardRoleChecks(async () => [role]),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership: async () => leader,
          banActions,
          bans: async () => bans,
          ...options.pages,
        }),
      }),
  });
  const cookie = await signIn(req);
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const token = /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '';
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  const post = (path: string, body: Record<string, string | string[]> = {}) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token, ...body });
  const postNoToken = (path: string, body: Record<string, string> = {}) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send(body);
  return { bans, banActions, get, post, postNoToken };
}

const words = (body: string) =>
  body
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** One ban's list row, pop-up included. */
function rowOf(body: string, id: number): string {
  const rest = body.split(`<li data-ban="${id}">`)[1] ?? '';
  return rest.split('<li data-ban=')[0].split('</main>')[0];
}
const slim = (row: string) => row.split('<div class="c-act">')[0];
const popup = (row: string) => row.split('<div class="c-act">')[1] ?? '';
const isOpen = (row: string) =>
  /<details class="ui-modal" data-modal open>/.test(row);

describe('tags', () => {
  it('sit under the name in the row, in words, and again in the pop-up', async () => {
    const { get } = await setup();
    const res = await get(TAB);
    const birch = rowOf(res.text, 4);
    for (const part of [slim(birch), popup(birch)]) {
      const text = words(part);
      expect(text).toContain('Meetup id: 9104');
      expect(text).toContain(`Discord id: ${DISCORD}`);
      expect(text).toContain('Other name: Birchy T (sample)');
    }
    const alder = rowOf(res.text, 3);
    expect(slim(alder)).not.toContain('ban-tag');
    expect(words(popup(alder))).toContain('No other accounts or names.');
  });

  it.each([true, false])(
    'say what a name is for, without pointing moderators to a page they cannot open (leader: %s)',
    async (leader) => {
      const { get } = await setup({ leader });
      const text = words(popup(rowOf((await get(TAB)).text, 4)));
      expect(text).toContain(
        'A name never leads to an alert. It only helps the Leadership Team compare new members.',
      );
      expect(text).not.toContain('New members page');
    },
  );

  it('a name is escaped and isolated', async () => {
    const { get } = await setup({
      identities: [
        banIdentity({ banId: 4, kind: 'name', value: '<b>x</b>"onload="' }),
      ],
    });
    const { text } = await get(TAB);
    expect(text).toContain(
      '<bdi>&lt;b&gt;x&lt;/b&gt;&quot;onload=&quot;</bdi>',
    );
    expect(text).not.toContain('<b>x</b>');
  });

  it('a row shows four and counts the rest; the pop-up shows them all', async () => {
    const identities = Array.from({ length: 7 }, (_, i) =>
      banIdentity({ banId: 4, value: String(9100 + i) }),
    );
    const { get } = await setup({ identities });
    const birch = rowOf((await get(TAB)).text, 4);
    expect(slim(birch).match(/Meetup id: /g)).toHaveLength(4);
    expect(words(slim(birch))).toContain('and 3 more');
    expect(
      popup(birch).match(/<span[^>]*>Meetup id: 91\d\d<\/span>/g),
    ).toHaveLength(7);
  });

  it('fifty bans are one identity read, by their ids', async () => {
    const active = Array.from({ length: 50 }, (_, i) =>
      banRow({ id: 100 + i, memberId: String(8000 + i) }),
    );
    const { get, bans } = await setup({ active, identities: [] });
    expect((await get(TAB)).status).toBe(200);
    expect(bans.identitiesOf).toHaveBeenCalledTimes(1);
    expect(bans.identitiesOf).toHaveBeenCalledWith(active.map((b) => b.id));
  });

  it('a failed or malformed read is the 503 page, never a list missing its tags', async () => {
    const { get, bans } = await setup();
    bans.identitiesOf.mockRejectedValueOnce(new Error('down'));
    expect((await get(TAB)).status).toBe(503);
    bans.identitiesOf.mockResolvedValueOnce(
      new Map([[4, [{ ...banIdentity(), kind: 'email' } as never]]]),
    );
    expect((await get(TAB)).status).toBe(503);
  });

  it('the lifted list shows them to read, with nothing to send', async () => {
    const { get } = await setup({
      lifted: [
        {
          ...BIRCH(),
          liftedAt: new Date('2026-10-01T17:00:00Z'),
          liftedBy: DISCORD_SUBJECT,
          liftReason: 'Made-up reason.',
        },
      ],
    });
    const birch = rowOf((await get(`${TAB}?show=lifted`)).text, 4);
    expect(words(birch)).toContain('Meetup id: 9104');
    expect(birch).not.toContain('<form');
  });

  it('a Moderator reads the tags and gets no form', async () => {
    const { get } = await setup({ leader: false });
    const birch = rowOf((await get(TAB)).text, 4);
    expect(words(slim(birch))).toContain('Meetup id: 9104');
    expect(words(popup(birch))).toContain('Other name: Birchy T (sample)');
    expect(birch).not.toContain('<form');
    expect(words(birch)).not.toContain('Remove');
  });
});

describe('the pop-up forms', () => {
  it('Add is folded, with the three kinds and a value', async () => {
    const { get } = await setup();
    const birch = popup(rowOf((await get(TAB)).text, 4));
    const form =
      /<form[^>]*action="\/dashboard\/bans\/4\/identities"[\s\S]*?<\/form>/.exec(
        birch,
      )?.[0] ?? '';
    expect(words(form)).toContain('What it is');
    for (const [value, label] of [
      ['meetup', 'Meetup id or profile link'],
      ['discord', 'Discord id'],
      ['name', 'Other name'],
    ]) {
      expect(form).toContain(`<option value="${value}">${label}</option>`);
    }
    expect(form).toContain('name="_csrf"');
    expect(form).not.toContain('type="checkbox"');
    const folded = birch.slice(0, birch.indexOf(form));
    expect(folded.slice(folded.lastIndexOf('<details'))).toMatch(
      /^<details class="ui-collapsible"><summary>[\s\S]*Add another account or name/,
    );
  });

  it('Remove asks once: the button that sends is behind it, with who added it and when', async () => {
    // Someone who recorded, lifted or uploaded nothing.
    const ADDER = '444444444444444444';
    const staffNames = vi.fn(async (_ids: readonly string[]) => ({
      [ADDER]: 'Sample Dee',
    }));
    const { get } = await setup({
      identities: [
        banIdentity({ id: 61, banId: 4, value: '9104', addedBy: ADDER }),
      ],
      pages: { staffNames },
    });
    const birch = popup(rowOf((await get(TAB)).text, 4));
    const ask =
      /<details class="ban-tag-remove">(?:(?!<\/details>)[\s\S])*identities\/61\/remove[\s\S]*?<\/details>/.exec(
        birch,
      )?.[0] ?? '';
    expect(ask).toMatch(
      /<summary aria-label="Remove Meetup id 9104">Remove<\/summary>/,
    );
    expect(words(ask)).toContain('Added by Sample Dee on Sep 20, 2026.');
    // The names of those who added accounts are asked for.
    expect(staffNames.mock.calls.flatMap(([ids]) => [...ids])).toContain(ADDER);
    expect(ask).toMatch(/<button type="submit" class="danger">/);
    expect(ask).toContain('name="_csrf"');
  });
});

describe('POST add', () => {
  const PATH = '/dashboard/bans/4/identities';

  it('passes what was typed, as the session user, and answers with a code only', async () => {
    const { post, banActions } = await setup();
    const res = await post(PATH, {
      kind: 'name',
      value: 'T. Person',
      confirm: 'x',
      actor: '999999999999999999',
    });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${TAB}?result=identity-added`);
    expect(banActions.addIdentity.mock.calls[0][0]).toEqual({
      actor: DISCORD_SUBJECT,
      banId: 4,
      kind: 'name',
      value: 'T. Person',
      confirm: 'x',
      leadershipConfirmed: true,
    });
  });

  it('a not-Leadership answer names accounts and names too', async () => {
    const { get } = await setup();
    expect(words((await get(`${TAB}?result=not-leadership`)).text)).toContain(
      'Only the 1.5 Leadership Team can record, import, upload or lift a ban, or change its other accounts and names. Nothing was changed.',
    );
  });

  it('needs the CSRF token', async () => {
    const { postNoToken, banActions } = await setup();
    const add = await postNoToken(PATH, { kind: 'meetup', value: '9104' });
    expect(add.status).toBe(403);
    const remove = await postNoToken(`${PATH}/61/remove`);
    expect(remove.status).toBe(403);
    expect(banActions.addIdentity).not.toHaveBeenCalled();
    expect(banActions.removeIdentity).not.toHaveBeenCalled();
  });

  it('a Moderator is refused live', async () => {
    const { post, banActions } = await setup({ leader: false });
    const res = await post(PATH, { kind: 'meetup', value: '9104' });
    expect(res.headers.location).toBe(`${TAB}?result=not-leadership`);
    const gone = await post(`${PATH}/61/remove`);
    expect(gone.headers.location).toBe(`${TAB}?result=not-leadership`);
    expect(banActions.addIdentity).not.toHaveBeenCalled();
    expect(banActions.removeIdentity).not.toHaveBeenCalled();
  });

  it.each([
    ['identity-bad-meetup-id', 'That is not a Meetup member id'],
    ['identity-looks-like-discord', 'That looks like a Discord id'],
    ['identity-bad-discord-id', 'That is not a Discord id'],
    ['identity-bad-name', 'Type the other name'],
    ['identity-name-is-account', 'That is an id or a profile link, not a name'],
    ['identity-name-too-long', 'That name is too long'],
    ['identity-duplicate', 'already on this ban'],
    ['identity-too-many', 'already has 20 other accounts and names'],
  ] as const)(
    '%s reopens that ban’s pop-up with what was typed and the reason',
    async (code, message) => {
      const { post, banActions } = await setup();
      banActions.addIdentity.mockResolvedValue({ code });
      const res = await post(PATH, { kind: 'discord', value: '12"><b>' });
      expect(res.status).toBe(422);
      expect(res.headers['cache-control']).toMatch(/no-store/);
      const birch = rowOf(res.text, 4);
      expect(isOpen(birch)).toBe(true);
      expect(isOpen(rowOf(res.text, 3))).toBe(false);
      expect(words(popup(birch))).toContain(message);
      expect(birch).toContain('value="12&quot;&gt;&lt;b&gt;"');
      expect(birch).toContain(
        '<option value="discord" selected>Discord id</option>',
      );
      expect(birch).toMatch(
        /<details class="ui-collapsible" open><summary>\s*<span class="ui-collapsible-title">Add another account or name/,
      );
      // The other rows' forms are as they were.
      expect(rowOf(res.text, 3)).not.toContain('selected');
    },
  );

  it('a warning names what to look at and asks for a tick before it is added', async () => {
    const { post, banActions } = await setup();
    banActions.addIdentity.mockResolvedValue({
      code: 'identity-check',
      confirm: '4:meetup:9003:staff:ban-3',
      warnings: [
        { kind: 'staff' },
        {
          kind: 'other-ban',
          ban: {
            banId: 3,
            memberId: '9003',
            memberName: 'Sample <Alder>',
            active: true,
          },
        },
        {
          kind: 'other-ban',
          ban: { banId: 2, memberId: '9002', memberName: '', active: false },
        },
      ],
    });
    const res = await post(PATH, { kind: 'meetup', value: '9003' });
    expect(res.status).toBe(422);
    const birch = popup(rowOf(res.text, 4));
    const text = words(birch);
    expect(text).toContain('Nothing was added yet.');
    expect(text).toContain('belongs to someone on the staff');
    expect(birch).toContain('<bdi>Sample &lt;Alder&gt;</bdi>');
    expect(text).toMatch(/already on the active ban of\s+Sample &lt;Alder&gt;/);
    expect(text).toMatch(/on a lifted ban of\s+9002/);
    expect(birch).toMatch(
      /<input type="checkbox" name="confirm" value="4:meetup:9003:staff:ban-3"\s*\/?>/,
    );
    expect(birch).not.toMatch(/name="confirm"[^>]*checked/);
    expect(birch).toContain('value="9003"');
  });

  it('says when the staff check could not answer', async () => {
    const { post, banActions } = await setup();
    banActions.addIdentity.mockResolvedValue({
      code: 'identity-check',
      confirm: 'c',
      warnings: [{ kind: 'staff-unknown' }],
    });
    const res = await post(PATH, { kind: 'meetup', value: '9003' });
    expect(words(popup(rowOf(res.text, 4)))).toContain(
      'could not check whether this account belongs to someone on the staff',
    );
  });

  it('comes back to the page it was sent from, twice in a row', async () => {
    const active = [
      ...Array.from({ length: 50 }, (_, i) => banRow({ id: 100 + i })),
      BIRCH(),
    ];
    const { post, banActions } = await setup({ active });
    banActions.addIdentity.mockResolvedValue({ code: 'identity-duplicate' });
    const res = await post(PATH, { kind: 'meetup', value: '9104', page: '2' });
    const birch = rowOf(res.text, 4);
    expect(isOpen(birch)).toBe(true);
    expect(birch).toContain('<input type="hidden" name="page" value="2"');
  });

  it('a ban lifted meanwhile says so above the list', async () => {
    const { post, banActions } = await setup({ active: [ALDER()] });
    banActions.addIdentity.mockResolvedValue({ code: 'not-active' });
    const res = await post(PATH, { kind: 'meetup', value: '9104' });
    expect(res.status).toBe(422);
    expect(res.text).not.toContain('data-modal open');
    expect(words(res.text)).toContain('That ban is not active');
  });

  it('when Discord cannot confirm the role, what was typed is there to copy and nothing is sent', async () => {
    const { post, banActions } = await setup({
      pages: {
        isLeadership: async () => {
          throw new Error('down');
        },
      },
    });
    const res = await post(PATH, { kind: 'name', value: 'Sample <Typed>' });
    expect(res.status).toBe(503);
    expect(res.text).toContain('Sample &lt;Typed&gt;</textarea>');
    expect(words(res.text)).toContain('Account or name');
    expect(banActions.addIdentity).not.toHaveBeenCalled();
  });

  it('a list that cannot be read still answers with what was typed', async () => {
    const { post, bans, banActions } = await setup();
    banActions.addIdentity.mockResolvedValue({ code: 'identity-duplicate' });
    bans.identitiesOf.mockRejectedValue(new Error('down'));
    const res = await post(PATH, { kind: 'name', value: 'Sample Typed' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Sample Typed</textarea>');
    expect(words(res.text)).toContain('already on this ban');
  });

  it('a posted confirm is never put back: only the server’s warning brings the box', async () => {
    const { post, banActions } = await setup();
    banActions.addIdentity.mockResolvedValue({ code: 'identity-duplicate' });
    const res = await post(PATH, {
      kind: 'meetup',
      value: '9104',
      confirm: 'mine',
    });
    expect(res.text).not.toContain('name="confirm"');
  });

  it('a repeated field reaches no service', async () => {
    const { post, banActions } = await setup();
    const res = await post(PATH, { kind: 'meetup', value: ['1', '2'] });
    expect(res.status).toBe(422);
    expect(banActions.addIdentity).not.toHaveBeenCalled();
    expect(isOpen(rowOf(res.text, 4))).toBe(true);
  });

  it('a service that throws or hangs answers error, with what was typed', async () => {
    const { post, banActions } = await setup();
    banActions.addIdentity.mockRejectedValueOnce(new Error('9104 down'));
    const res = await post(PATH, { kind: 'meetup', value: '9104' });
    expect(res.status).toBe(503);
    expect(words(popup(rowOf(res.text, 4)))).toContain('That did not save.');
    expect(rowOf(res.text, 4)).toContain('value="9104"');
    expect(BAN_REQUEST_DEADLINE_MS).toBe(20_000);
  });

  it('a bad ban id is a 404', async () => {
    const { post, banActions } = await setup();
    for (const path of [
      '/dashboard/bans/abc/identities',
      '/dashboard/bans/0/identities',
      '/dashboard/bans/abc/identities/1/remove',
      '/dashboard/bans/4/identities/x/remove',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      expect((await post(path)).status, path).toBe(404);
    }
    expect(banActions.addIdentity).not.toHaveBeenCalled();
    expect(banActions.removeIdentity).not.toHaveBeenCalled();
  });
});

describe('POST remove', () => {
  it('removes that one through its ban', async () => {
    const { post, get, banActions } = await setup();
    const res = await post('/dashboard/bans/4/identities/62/remove');
    expect(res.headers.location).toBe(`${TAB}?result=identity-removed`);
    expect(banActions.removeIdentity.mock.calls[0][0]).toEqual({
      actor: DISCORD_SUBJECT,
      banId: 4,
      identityId: 62,
      leadershipConfirmed: true,
    });
    expect(words((await get(res.headers.location ?? '')).text)).toContain(
      'Removed from the ban.',
    );
  });

  it('already gone: back in the pop-up, saying so', async () => {
    const { post, get, banActions } = await setup();
    banActions.removeIdentity.mockResolvedValue({ code: 'identity-gone' });
    const res = await post('/dashboard/bans/4/identities/62/remove');
    expect(res.headers.location).toBe(
      `${TAB}?result=identity-gone&open=identity-4`,
    );
    const birch = rowOf((await get(res.headers.location ?? '')).text, 4);
    expect(isOpen(birch)).toBe(true);
    expect(words(birch)).toContain('already removed');
    // Only this part is about the refusal: no add form unfolds, no photo note.
    expect(birch).not.toContain('<details class="ui-collapsible" open>');
    expect(birch).not.toContain('Pick it again');
  });
});

describe('Reference view', () => {
  const REF = `${TAB}?show=reference`;
  const cardOf = (body: string, id: number) =>
    body
      .split(/(?=<li data-banref-key)/)
      .find((c) => c.startsWith('<li') && c.includes(`#${id}<`)) ?? '';

  it('shows the other names and how many Meetup accounts, and no Discord id', async () => {
    const { get } = await setup();
    const { text } = await get(REF);
    const birch = cardOf(text, 4);
    expect(words(birch)).toContain('Other names Birchy T (sample) #4');
    // Isolated, so right-to-left text cannot reorder what is around it.
    expect(birch).toContain('<li><bdi>Birchy T (sample)</bdi></li>');
    // The count comes last, after the date, as drawn.
    expect(words(birch)).toMatch(/Banned [\d-]+ 2 Meetup accounts on this ban/);
    expect(birch).not.toContain(DISCORD);
    const alder = cardOf(text, 3);
    expect(words(alder)).not.toContain('Other names');
    expect(words(alder)).not.toContain('on this ban');
  });

  it('the filter key holds every name, folded, one per line; the order is still by the ban’s name', async () => {
    const { get } = await setup({
      identities: [
        banIdentity({ banId: 4, kind: 'name', value: 'Aaron Élan' }),
      ],
    });
    const { text } = await get(REF);
    expect(cardOf(text, 4)).toContain(
      'data-banref-key="sample birch tran\naaron elan"',
    );
    expect(text.indexOf('Sample Alder Nguyen')).toBeLessThan(
      text.indexOf('Sample Birch Tran'),
    );
  });

  it('200 bans are one identity read', async () => {
    const active = Array.from({ length: 200 }, (_, i) =>
      banRow({ id: 100 + i, memberId: String(8000 + i) }),
    );
    const { get, bans } = await setup({ active, identities: [] });
    expect((await get(REF)).status).toBe(200);
    expect(bans.identitiesOf).toHaveBeenCalledTimes(1);
    expect(bans.identitiesOf.mock.calls[0][0]).toHaveLength(200);
  });

  it('a failed identity read is the 503 page', async () => {
    const { get, bans } = await setup();
    bans.identitiesOf.mockRejectedValue(new Error('down'));
    expect((await get(REF)).status).toBe(503);
  });

  it('a Moderator still gets the list, not the view', async () => {
    const { get } = await setup({ leader: false });
    expect((await get(REF)).text).not.toContain('data-banref-key');
  });
});

describe('the stylesheet', () => {
  it('Remove is a full-size target on a phone', () => {
    expect(STYLE.value).toMatch(
      /\(pointer:coarse\)\{\.ban-tag-remove>summary\{[^}]*min-height:44px/,
    );
  });

  it('a long name or id wraps inside its tag', () => {
    expect(STYLE.value).toMatch(/\.ban-tag\{[^}]*overflow-wrap:anywhere/);
    expect(STYLE.value).toMatch(/\.ban-tag\{[^}]*max-width:100%/);
  });
});
