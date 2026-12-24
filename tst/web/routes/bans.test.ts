import vm from 'node:vm';

import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BanRow, BanState } from '../../../src/lib/bans/types.js';
import {
  DashboardPageDeps,
  registerAllProtectedRoutes,
} from '../../../src/web/routes/dashboardPages.js';
import { liftBan } from '../../../src/lib/bans/service.js';
import { baseSecurityHeaders } from '../../../src/web/dashboardRouter.js';
import {
  BAN_PHOTO_SCRIPT,
  PAGE_ADDRESS_SCRIPT,
} from '../../../src/web/pageKit.js';
import { STYLE } from '../../../src/web/pages.js';
import {
  BAN_REQUEST_DEADLINE_MS,
  BAN_RESULT_MESSAGES,
  registerBanRoutes,
} from '../../../src/web/routes/bans.js';
import { LEADERSHIP_CHECK_DEADLINE_MS } from '../../../src/web/routes/workspaceActions.js';
import { clientFor } from '../../setup/loopbackServer.js';
import {
  Client,
  ORIGIN,
  USER,
  closeServers,
  listen,
  makeApp,
  signIn,
} from '../dashboardHarness.js';
import {
  PAGE_NOW,
  WEBP_BYTES,
  DISCORD_SUBJECT,
  banRow,
  fakeBanActions,
  fakeBans,
  fakeOrganizerDeps,
  fakePageDeps,
  fakeSuspensions,
  suspensionRow,
} from './pageFakes.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  return closeServers();
});

const TAB = '/dashboard/bans';
const UPLOADER = '223456789012345678';
const LIFTER = '323456789012345678';

async function setup(
  rows: Partial<Record<BanState, BanRow[]>> = { active: [banRow()] },
  photos: Record<number, Buffer> = {},
  pages: Partial<DashboardPageDeps> = {},
) {
  const bans = fakeBans(rows, photos);
  const suspensions = fakeSuspensions({
    active: [suspensionRow()],
    past: [],
    voided: [],
  });
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          bans: async () => bans,
          suspensions: async () => suspensions,
          ...pages,
        }),
      }),
  });
  const cookie = await signIn(req);
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  return { bans, suspensions, get, req };
}

/** Page text with tags dropped and whitespace collapsed, for sentence checks. */
const words = (body: string) =>
  body
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The list of bans, pop-ups included: from the <ul> to the end of the page's content. */
const tbody = (body: string) =>
  /<ul class="ban-list[^"]*">([\s\S]*?)<\/main>/.exec(body)?.[1] ?? '';

describe('Banned tab', () => {
  it('is its own page; the old Suspensions ?state=banned link redirects here (Hai, 2026-11-17)', async () => {
    const { get } = await setup({ active: [banRow()] });
    const page = await get(TAB);
    expect(page.status).toBe(200);
    expect(page.text).toContain('<h1>Banned members</h1>');
    const old = await get('/dashboard/suspensions?state=banned');
    expect(old.status).toBe(302);
    expect(old.headers.location).toBe('/dashboard/bans');
    const lifted = await get(
      '/dashboard/suspensions?state=banned&show=lifted&result=%3Cb%3E',
    );
    expect(lifted.headers.location).toBe('/dashboard/bans?show=lifted');
    const paged = await get('/dashboard/suspensions?state=banned&page=3');
    expect(paged.headers.location).toBe('/dashboard/bans?page=3');
    const junkPage = await get('/dashboard/suspensions?state=banned&page=x');
    expect(junkPage.headers.location).toBe('/dashboard/bans');
    const records = await get('/dashboard/suspensions');
    expect(words(records.text)).not.toContain('Banned (');
  });

  it('the Banned tab shows photo, member link, id, date or Date unknown, recorder, notes and photo source', async () => {
    const uploaded = banRow({
      id: 11,
      memberId: '424242',
      memberName: 'Ann Banned',
      notes: 'Harassed members at two events',
      hasPhoto: true,
      photoSource: 'upload',
      photoUpdatedAt: new Date('2026-10-02T17:00:00Z'),
      photoUpdatedBy: UPLOADER,
    });
    const profile = banRow({
      id: 12,
      memberId: '515151',
      memberName: 'Bo Banned',
      bannedOn: null,
      hasPhoto: true,
      photoSource: 'profile',
      photoUpdatedAt: new Date('2026-10-03T17:00:00Z'),
    });
    const thumb = banRow({
      id: 13,
      memberId: '616161',
      memberName: 'Cy Banned',
      hasPhoto: true,
      photoSource: 'identity-thumb',
      photoUpdatedAt: new Date('2026-10-04T17:00:00Z'),
    });
    const { get, bans } = await setup({ active: [uploaded, profile, thumb] });
    const res = await get(TAB);
    expect(res.status).toBe(200);
    expect(bans.listPage).toHaveBeenCalledWith({
      state: 'active',
      offset: 0,
      limit: 50,
    });
    const body = tbody(res.text);
    const img = /<img[^>]*src="\/dashboard\/bans\/11\/photo"[^>]*>/.exec(
      body,
    )?.[0];
    expect(img).toBeDefined();
    for (const attr of [
      'class="ban-face"',
      'width="44"',
      'height="44"',
      'alt="Photo of the banned member"',
      'loading="lazy"',
    ]) {
      expect(img).toContain(attr);
    }
    expect(body).toContain('src="/dashboard/bans/12/photo"');
    expect(body).toContain('href="https://www.meetup.com/members/424242/"');
    expect(body).toContain('<bdi>Ann Banned</bdi>');
    const text = words(body);
    expect(text).toContain('(424242)');
    expect(text).toContain('2026-09-15');
    expect(text).toContain('Date unknown');
    expect(text).toContain('Harassed members at two events');
    expect(text).toContain('Uploaded by staff member on Oct 2, 2026');
    expect(text).toContain('From their profile on Oct 3, 2026');
    // Hai, 2026-10-22: a stored identity thumbnail says so.
    expect(text).toContain('From a stored profile thumbnail on Oct 4, 2026');
    expect(body).toContain(`href="https://discord.com/users/${UPLOADER}"`);
    // Recorder and photo source are in each ban's pop-up, with the record.
    for (const label of ['Banned on', 'Recorded by', 'Notes']) {
      expect(body).toContain(`<dt>${label}</dt>`);
    }
    expect(body).not.toContain('<dt>Lifted</dt>');
    expect(words(res.text)).toContain('Active (3)');
    expect(words(res.text)).toContain('Lifted (0)');
  });

  it('a ban without a photo has a drawn tile named "No photo on file" and no img', async () => {
    const { get } = await setup({ active: [banRow({ hasPhoto: false })] });
    const res = await get(TAB);
    const body = tbody(res.text);
    expect(body).toContain('role="img" aria-label="No photo on file"');
    expect(words(body)).toContain('No photo on file.');
    expect(body).not.toContain('<img');
  });

  it('a member id that is not all digits gets no Meetup link', async () => {
    const { get } = await setup({
      active: [banRow({ memberId: '12a4', memberName: '' })],
    });
    const res = await get(TAB);
    expect(res.status).toBe(200);
    const body = tbody(res.text);
    expect(body).not.toContain('meetup.com');
    expect(words(body)).toContain('12a4');
    expect(words(body)).toContain('(12a4)');
  });

  it('member names and notes are escaped inside bdi', async () => {
    const { get } = await setup({
      active: [
        banRow({
          memberName: '<script>alert(1)</script>',
          notes: '<b>bold</b>',
        }),
      ],
    });
    const res = await get(TAB);
    const body = tbody(res.text);
    expect(body).toContain('<bdi>&lt;script&gt;alert(1)&lt;/script&gt;</bdi>');
    expect(body).toContain('<bdi>&lt;b&gt;bold&lt;/b&gt;</bdi>');
    expect(body).not.toContain('<script>');
  });

  it('lifted bans show who lifted, when and why, and keep the photo', async () => {
    const lifted = banRow({
      id: 21,
      hasPhoto: true,
      photoSource: 'profile',
      photoUpdatedAt: new Date('2026-09-20T17:00:00Z'),
      liftedAt: new Date('2026-10-04T17:00:00Z'),
      liftedBy: LIFTER,
      liftReason: 'Appeal granted',
    });
    const { get, bans } = await setup({ active: [banRow()], lifted: [lifted] });
    const res = await get(`${TAB}?show=lifted`);
    expect(res.status).toBe(200);
    expect(bans.listPage).toHaveBeenCalledWith({
      state: 'lifted',
      offset: 0,
      limit: 50,
    });
    const body = tbody(res.text);
    expect(body).toContain('src="/dashboard/bans/21/photo"');
    for (const label of ['Lifted', 'Lifted by', 'Reason']) {
      expect(body).toContain(`<dt>${label}</dt>`);
    }
    expect(body).toContain(`href="https://discord.com/users/${LIFTER}"`);
    expect(words(body)).toContain('Oct 4, 2026');
    expect(body).toContain('<bdi>Appeal granted</bdi>');
    expect(res.text).toContain('href="/dashboard/bans?show=active"');
  });

  it('an unknown show value falls back to active', async () => {
    const { get, bans } = await setup();
    const res = await get(`${TAB}?show=everything`);
    expect(res.status).toBe(200);
    expect(bans.listPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'active' }),
    );
  });

  it('the Banned tab never reads the suspension list', async () => {
    const { get, suspensions } = await setup();
    const res = await get(TAB);
    expect(res.status).toBe(200);
    expect(suspensions.listPage).not.toHaveBeenCalled();
    expect(suspensions.countByState).not.toHaveBeenCalled();
    expect(words(res.text)).toContain('Active (1)');
  });

  it('a malformed ban row renders 503, not 500', async () => {
    for (const bad of [
      { ...banRow(), id: 'x' },
      { ...banRow(), memberId: 7 },
      { ...banRow(), createdAt: 'yesterday' },
      { ...banRow(), hasPhoto: 'yes' },
      null,
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one app at a time
      const { get } = await setup({ active: [bad as unknown as BanRow] });
      // eslint-disable-next-line no-await-in-loop
      const res = await get(TAB);
      expect(res.status).toBe(503);
    }
  });

  it('never reads the suspension counts', async () => {
    const { get, suspensions } = await setup({
      active: [banRow({ memberName: 'Still Shown' })],
    });
    suspensions.countByState.mockRejectedValue(new Error('down'));
    const res = await get(TAB);
    expect(res.status).toBe(200);
    expect(tbody(res.text)).toContain('<bdi>Still Shown</bdi>');
    expect(suspensions.countByState).not.toHaveBeenCalled();
  });

  it('a failing bans read still says what was just saved', async () => {
    const { get } = await setup(undefined, undefined, {
      bans: () => Promise.reject(new Error('down')),
    });
    for (const code of ['recorded', 'recorded-others-unknown'] as const) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { status, text } = await get(`${TAB}?result=${code}`);
      expect(status).toBe(503);
      expect(text).toContain(
        `<p class="note info">${BAN_RESULT_MESSAGES[code]}</p>`,
      );
      expect(text).toContain('Bans cannot be loaded right now.');
    }
    const { text } = await get(`${TAB}?result=nope`);
    expect(text).toContain('Bans cannot be loaded right now.');
    expect(text).not.toContain('class="note');
  });

  it('a failing bans read is the 503 page', async () => {
    const { get } = await setup(undefined, undefined, {
      bans: () => Promise.reject(new Error('down')),
    });
    expect((await get(TAB)).status).toBe(503);
  });
});

describe('Banned tab names staff and links history (Hai, 2026-11-17)', () => {
  const B = '223456789012345678';
  const C = '323456789012345678';

  it('names who recorded, uploaded and lifted, in one lookup', async () => {
    const staffNames = vi.fn(async () => ({
      [DISCORD_SUBJECT]: 'Hai',
      [B]: 'Stacey',
      [C]: 'Kristen',
    }));
    const lifted = banRow({
      liftedAt: new Date('2026-10-01T17:00:00Z'),
      liftedBy: C,
      liftReason: 'appeal',
    });
    const { get } = await setup(
      {
        active: [
          banRow({
            hasPhoto: true,
            photoSource: 'upload',
            photoUpdatedAt: new Date('2026-09-20T17:00:00Z'),
            photoUpdatedBy: B,
          }),
        ],
        lifted: [lifted],
      },
      {},
      { staffNames },
    );
    const active = await get(TAB);
    expect(words(active.text)).toContain('Hai');
    expect(words(active.text)).toContain('Uploaded by Stacey on');
    expect(active.text).not.toContain('>staff member<');
    expect(staffNames).toHaveBeenLastCalledWith([DISCORD_SUBJECT, B]);
    const liftedTab = await get(`${TAB}?show=lifted`);
    expect(liftedTab.text).toContain('<bdi>Kristen</bdi>');
  });

  it('falls back to "staff member" without names', async () => {
    const { get } = await setup();
    const res = await get(TAB);
    expect(res.text).toContain('target="_blank">staff member</a>');
  });

  it('links each banned member to their no-show history', async () => {
    const ban = banRow({ memberId: '465124222' });
    const { get } = await setup({ active: [ban] });
    const res = await get(TAB);
    expect(res.text).toContain(
      '<a href="/dashboard/no-show-history/members/465124222">No-show history</a>',
    );
  });
});

describe('ban photo route', () => {
  it('the photo route serves the sniffed type with no-store, nosniff and same-origin', async () => {
    const { get, bans } = await setup(
      { active: [banRow({ id: 5, hasPhoto: true })] },
      { 5: WEBP_BYTES },
    );
    const res = await get('/dashboard/bans/5/photo');
    expect(res.status).toBe(200);
    expect(bans.getPhoto).toHaveBeenCalledWith(5);
    expect(res.headers['content-type']).toBe('image/webp');
    expect(res.headers['content-length']).toBe(String(WEBP_BYTES.length));
    expect(res.headers['content-disposition']).toBe('inline');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
  });

  it("the photo route 404s for id 0, 'abc', a ban without a photo, and bytes that sniff as nothing", async () => {
    const htmlBytes = Buffer.from('<html>BAN-BYTES-7f3a');
    const { get, bans } = await setup(
      { active: [banRow({ id: 5 }), banRow({ id: 6 })] },
      { 6: htmlBytes },
    );
    for (const path of ['0', 'abc', '01', '1234567890', '5', '6']) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await get(`/dashboard/bans/${path}/photo`);
      expect(res.status, path).toBe(404);
      expect(res.text, path).not.toContain('BAN-BYTES-7f3a');
      expect(res.headers['content-type'], path).toMatch(/^text\/html/);
    }
    expect(bans.getPhoto.mock.calls.map(([id]) => id)).toEqual([5, 6]);
  });

  it('the photo route sets its own headers, without the router base headers', async () => {
    const bans = fakeBans({ active: [] }, { 5: WEBP_BYTES });
    const router = express.Router();
    registerBanRoutes(router, fakePageDeps({ bans: async () => bans }));
    const app = express();
    app.use('/dashboard', router);
    const res = await clientFor(await listen(app)).get(
      '/dashboard/bans/5/photo',
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/webp');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(res.headers['content-disposition']).toBe('inline');
  });

  it('the photo route needs a session', async () => {
    const { req } = await setup(
      { active: [banRow({ id: 5, hasPhoto: true })] },
      { 5: WEBP_BYTES },
    );
    const res = await req.get('/dashboard/bans/5/photo');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/login/);
  });
});

async function tokenOf(req: Client, cookie: string): Promise<string> {
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const match = /name="_csrf" value="([^"]+)"/.exec(home.text);
  if (!match) {
    throw new Error('home page has no CSRF field');
  }
  return match[1];
}

const never = <T>() => new Promise<T>(() => undefined);

/** Only the timers the deadlines use: the loopback server's own I/O keeps running. */
const fakeTimers = () =>
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

async function postSetup(
  options: {
    leader?: boolean | Error;
    actions?: Partial<DashboardPageDeps['banActions']>;
    rows?: Partial<Record<BanState, BanRow[]>>;
  } = {},
) {
  const banActions = { ...fakeBanActions(), ...options.actions };
  const isLeadership = vi.fn<(id: string) => Promise<boolean>>(async () => {
    if (options.leader instanceof Error) {
      throw options.leader;
    }
    return options.leader ?? true;
  });
  const bans = fakeBans(options.rows ?? { active: [banRow({ id: 3 })] });
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership,
          banActions,
          bans: async () => bans,
        }),
      }),
  });
  const cookie = await signIn(req);
  const token = await tokenOf(req, cookie);
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  const post = (path: string, body: Record<string, string> = {}) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token, ...body });
  const postRaw = (path: string, body: string) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send(`_csrf=${encodeURIComponent(token)}&${body}`);
  return { banActions, isLeadership, get, post, postRaw };
}

const location = (res: { headers: Record<string, unknown> }) =>
  String(res.headers.location);
/** The redirect: the code, and for a refusal the pop-up it reopens. */
const BACK = (code: string, open?: string) =>
  `/dashboard/bans?result=${code}${open ? `&open=${open}` : ''}`;
/** The text of the first textarea with this name, as it is in the markup (escaped). */
const textareaIn = (body: string, name: string) =>
  new RegExp(`<textarea[^>]*name="${name}"[^>]*>\\n?([^<]*)</textarea>`).exec(
    body,
  )?.[1];

/** A refused submit answered in place: its status, its message once, in the one open pop-up. */
function refusedIn(
  res: { status: number; text: string; headers: Record<string, unknown> },
  code: keyof typeof BAN_RESULT_MESSAGES,
  kind: 'add' | 'import' | 'lift',
  status = 422,
) {
  expect(res.status).toBe(status);
  expect(res.headers.location).toBeUndefined();
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.text.split(BAN_RESULT_MESSAGES[code])).toHaveLength(2);
  const open =
    /<details class="ui-modal" data-modal open>[\s\S]*?<\/dialog>/.exec(
      res.text,
    )?.[0] ?? '';
  expect(open).toContain(BAN_RESULT_MESSAGES[code]);
  expect(open).toContain(
    kind === 'lift' ? '/lift"' : 'action="/dashboard/bans"',
  );
  expect(open.includes('<details class="ui-collapsible" open>')).toBe(
    kind !== 'add',
  );
}

const ADD = { memberId: '424242', memberName: 'Ann', bannedOn: '', notes: '' };

describe('ban forms on the Banned tab', () => {
  it('the Add ban form sits behind a button above the list, Name optional, dated today (Hai, 2026-11-17)', async () => {
    const { get } = await postSetup({ leader: true });
    const res = await get(TAB);
    const add =
      /<form\s+class="ban-add"[\s\S]*?<\/form>/.exec(res.text)?.[0] ?? '';
    const button = res.text.indexOf('Add a ban</summary>');
    expect(button).toBeGreaterThan(-1);
    expect(button).toBeLessThan(res.text.indexOf('<ul class="ban-list'));
    expect(words(add)).toContain(
      'Name (optional: left blank, it is taken from Meetup, and stays blank if Meetup no longer lists them)',
    );
    expect(add).not.toMatch(/name="memberName"[^>]*required/);
    // PAGE_NOW is Oct 5, 2026 Pacific.
    expect(add).toMatch(/name="bannedOn"[^>]*value="2026-10-05"/);
    expect(add).not.toMatch(/name="bannedOn"[^>]*required/);
  });

  it('a Moderator sees no ban forms; a Leader sees Add, Import and Lift', async () => {
    const moderator = await postSetup({ leader: false });
    const plain = await moderator.get(TAB);
    expect(plain.status).toBe(200);
    expect(plain.text).not.toContain('action="/dashboard/bans"');
    expect(plain.text).not.toContain('action="/dashboard/bans/import"');
    expect(plain.text).not.toContain('/lift"');
    expect(words(plain.text)).toContain(
      'Only the 1.5 Leadership Team can record, import, upload or lift a ban, or change its other accounts and names.',
    );

    const leader = await postSetup({ leader: true });
    const page = await leader.get(TAB);
    expect(page.text).toContain('action="/dashboard/bans"');
    expect(page.text).toContain('action="/dashboard/bans/import"');
    expect(page.text).toContain('action="/dashboard/bans/3/lift"');
    expect(page.text).toMatch(/name="memberId"[^>]*inputmode="numeric"/);
    expect(page.text).toContain('pattern="[1-9][0-9]{0,19}"');
    expect(page.text).toMatch(
      /type="date"[^>]*min="2013-03-01"[^>]*max="2026-10-05"/,
    );
    expect(page.text).toContain('name="csv"');
    expect(page.text).toContain('member_id,member_name,banned_on,notes');
    expect(page.text).toMatch(/<textarea[^>]*name="reason"[^>]*required/);
    expect(page.text).toContain('class="danger"');
    expect(words(page.text)).not.toContain('Only the 1.5 Leadership Team');
    expect(
      (page.text.match(/name="_csrf"/g) ?? []).length,
    ).toBeGreaterThanOrEqual(3);
    // The lifted list has no Lift form.
    const lifted = await leader.get(`${TAB}?show=lifted`);
    expect(lifted.text).not.toContain('/lift"');
  });

  it('POST /bans records as the session user and redirects with recorded', async () => {
    const { post, banActions } = await postSetup();
    const res = await post('/dashboard/bans', {
      ...ADD,
      notes: 'n',
      actor: '999999999999999999',
    });
    expect(res.status).toBe(303);
    expect(location(res)).toBe(BACK('recorded'));
    expect(banActions.record).toHaveBeenCalledWith({
      actor: USER.id,
      memberId: '424242',
      memberName: 'Ann',
      bannedOn: '',
      notes: 'n',
      leadershipConfirmed: true,
    });
  });

  it('a ban on an account another ban also lists is recorded, and the page says so', async () => {
    const { get, post } = await postSetup({
      actions: {
        record: vi.fn(async () => ({
          code: 'recorded-also-elsewhere' as const,
        })),
      },
    });
    const res = await post('/dashboard/bans', ADD);
    expect(res.status).toBe(303);
    expect(location(res)).toBe(BACK('recorded-also-elsewhere'));
    const page = await get(location(res) ?? '');
    expect(words(page.text)).toContain(
      'Ban recorded. This Meetup account is also listed on another ban',
    );
    expect(page.text).toContain('<p class="note info">Ban recorded.');
  });

  it('POST /bans by a Moderator is refused live even with a cached Leader page', async () => {
    const { get, post, isLeadership, banActions } = await postSetup();
    const page = await get(TAB);
    expect(page.text).toContain('action="/dashboard/bans"');
    expect(location(await post('/dashboard/bans', ADD))).toBe(BACK('recorded'));
    expect(banActions.record).toHaveBeenCalledTimes(1);
    // The role goes: the next POST asks Discord again, within seconds.
    isLeadership.mockResolvedValue(false);
    const res = await post('/dashboard/bans', ADD);
    expect(location(res)).toBe(BACK('not-leadership'));
    expect(banActions.record).toHaveBeenCalledTimes(1);
    for (const [path, body] of [
      ['/dashboard/bans/import', { csv: 'x' }],
      ['/dashboard/bans/3/lift', { reason: 'r' }],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect(location(await post(path, body))).toBe(BACK('not-leadership'));
    }
    expect(banActions.import).not.toHaveBeenCalled();
    expect(banActions.lift).not.toHaveBeenCalled();
  });

  it('POST /bans when Discord times out answers leadership-unavailable', async () => {
    const { post, isLeadership, banActions } = await postSetup();
    let asked: () => void = () => undefined;
    const askedPromise = new Promise<void>((resolve) => {
      asked = resolve;
    });
    isLeadership.mockImplementation(() => {
      asked();
      return never();
    });
    fakeTimers();
    let settled = false;
    const pending = post('/dashboard/bans', ADD).then((res) => {
      settled = true;
      return res;
    });
    await askedPromise;
    await vi.advanceTimersByTimeAsync(LEADERSHIP_CHECK_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(res.text).toContain(BAN_RESULT_MESSAGES['leadership-unavailable']);
    expect(banActions.record).not.toHaveBeenCalled();
  });

  it('a service that hangs answers error after 20 s', async () => {
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { post } = await postSetup({
      actions: {
        record: vi.fn(() => {
          started();
          return never<{ code: 'recorded' }>();
        }),
      },
    });
    fakeTimers();
    let settled = false;
    const pending = post('/dashboard/bans', ADD).then((res) => {
      settled = true;
      return res;
    });
    await startedPromise;
    await vi.advanceTimersByTimeAsync(BAN_REQUEST_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    refusedIn(await pending, 'error', 'add', 503);
  });

  it('a service that throws answers error', async () => {
    const { post } = await postSetup({
      actions: { record: vi.fn(() => Promise.reject(new Error('db down'))) },
    });
    refusedIn(await post('/dashboard/bans', ADD), 'error', 'add', 503);
  });

  it('Review Focus 2: a spoofed member id reaches the service as typed and comes back escaped, under fixed text', async () => {
    const { post, banActions } = await postSetup({
      actions: {
        record: vi.fn(async () => ({ code: 'bad-member-id' as const })),
      },
    });
    const res = await post('/dashboard/bans', { ...ADD, memberId: '١٢٣<b>' });
    expect(banActions.record).toHaveBeenCalledWith(
      expect.objectContaining({ memberId: '١٢٣<b>' }),
    );
    refusedIn(res, 'bad-member-id', 'add');
    expect(res.text).toContain(
      'digits only, not starting with 0, at most 16 digits',
    );
    expect(res.text).toContain('value="١٢٣&lt;b&gt;"');
    expect(res.text).not.toContain('١٢٣<b>');
  });

  it('?result=<script> and unknown codes render no notice', async () => {
    const { get } = await postSetup();
    const known = await get(`${TAB}?result=recorded`);
    expect(known.text).toContain(BAN_RESULT_MESSAGES.recorded);
    expect(known.text).toContain('class="note info"');
    const coral = await get(`${TAB}?result=already-banned`);
    expect(coral.text).toContain('class="note attn"');
    for (const junk of ['%3Cscript%3E', 'toString', 'constructor', 'nope']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await get(`${TAB}?result=${junk}`);
      expect(res.status).toBe(200);
      expect(res.text).not.toContain('<script>');
      // The photo forms' no-JavaScript note is not a result notice.
      expect(res.text).not.toMatch(
        /class="note (info|attn)"(?! data-ban-photo-nojs)/,
      );
    }
  });

  it('an import refusal renders 422 with Row N lines, the CSV only in its own box', async () => {
    const errors = Array.from({ length: 12 }, (_, i) => ({
      row: i + 2,
      code: 'member-id' as const,
    }));
    const { post, banActions } = await postSetup({
      actions: {
        import: vi.fn(async () => ({
          code: 'import-refused' as const,
          errors: [{ row: null, code: 'too-many-rows' as const }, ...errors],
        })),
      },
    });
    const res = await post('/dashboard/bans/import', {
      csv: 'member_id,member_name,banned_on,notes\nx,Evil<b>Name,,',
    });
    expect(res.status).toBe(422);
    expect(banActions.import).toHaveBeenCalledWith(
      expect.objectContaining({ actor: USER.id, leadershipConfirmed: true }),
    );
    const text = words(res.text);
    expect(text).toContain('Nothing was imported.');
    expect(text).toContain(
      'One import takes at most 200 bans. Split the file.',
    );
    expect(text).toContain(
      'Row 2: member_id must be the Meetup member number: digits only, not starting with 0, at most 16 digits.',
    );
    expect(text).toContain('Row 10:');
    expect(text).not.toContain('Row 11:');
    expect(text).toContain('…and 3 more');
    expect(res.text.split('Evil')).toHaveLength(2);
    expect(textareaIn(res.text, 'csv')).toBe(
      'member_id,member_name,banned_on,notes\nx,Evil&lt;b&gt;Name,,',
    );
    expect(res.text).toContain('<ul');
  });

  it('a successful import redirects imported; an empty csv is invalid', async () => {
    const { post, banActions } = await postSetup();
    expect(location(await post('/dashboard/bans/import', { csv: 'a,b' }))).toBe(
      BACK('imported'),
    );
    refusedIn(
      await post('/dashboard/bans/import', { csv: '' }),
      'invalid',
      'import',
    );
    refusedIn(await post('/dashboard/bans/import'), 'invalid', 'import');
    expect(banActions.import).toHaveBeenCalledTimes(1);
  });

  it('POST /bans/abc/lift is a 404; a missing reason answers reason-required', async () => {
    const repo = {
      record: vi.fn(),
      bansHolding: vi.fn(),
      importMany: vi.fn(),
      lift: vi.fn(async () => undefined),
      setUploadedPhoto: vi.fn(),
    };
    const serviceDeps = {
      now: () => PAGE_NOW,
      repository: async () => repo,
      moderationLog: vi.fn(async () => true),
      isLeadership: vi.fn(async () => false),
    };
    const { post } = await postSetup({
      actions: { lift: (input) => liftBan(serviceDeps, input) },
    });
    for (const id of ['abc', '0', '01', '1234567890']) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await post(`/dashboard/bans/${id}/lift`, { reason: 'r' });
      expect(res.status).toBe(404);
    }
    refusedIn(await post('/dashboard/bans/3/lift'), 'reason-required', 'lift');
    refusedIn(
      await post('/dashboard/bans/3/lift', { reason: 'ok' }),
      'not-active',
      'lift',
    );
    expect(repo.lift).toHaveBeenCalledWith(3, USER.id, 'ok');
    expect(serviceDeps.isLeadership).not.toHaveBeenCalled();
  });

  it('a repeated field is invalid', async () => {
    const { postRaw, banActions } = await postSetup();
    const twice = await postRaw(
      '/dashboard/bans',
      'memberId=1&memberId=2&notes=Kept',
    );
    refusedIn(twice, 'invalid', 'add');
    expect(textareaIn(twice.text, 'notes')).toBe('Kept');
    refusedIn(
      await postRaw('/dashboard/bans/import', 'csv=a&csv=b'),
      'invalid',
      'import',
    );
    refusedIn(
      await postRaw('/dashboard/bans/3/lift', 'reason=a&reason=b'),
      'invalid',
      'lift',
    );
    expect(banActions.record).not.toHaveBeenCalled();
    expect(banActions.import).not.toHaveBeenCalled();
    expect(banActions.lift).not.toHaveBeenCalled();
  });
});

/** The upload form of one row, from its opening tag to its closing one. */
const photoForms = (body: string) =>
  body.match(/<form[^>]*data-ban-photo[\s\S]*?<\/form>/g) ?? [];

describe('ban photo upload', () => {
  it('a Leader sees Upload photo, Replace photo when a photo exists; a Moderator sees neither', async () => {
    const rows = {
      active: [banRow({ id: 3 }), banRow({ id: 4, hasPhoto: true })],
    };
    const leader = await postSetup({ leader: true, rows });
    const page = await leader.get(TAB);
    const forms = photoForms(page.text);
    expect(forms).toHaveLength(2);
    expect(forms[0]).toContain('action="/dashboard/bans/3/photo"');
    expect(forms[0]).toMatch(/method="post"/);
    expect(words(forms[0])).toContain('Upload photo');
    expect(forms[1]).toContain('action="/dashboard/bans/4/photo"');
    expect(words(forms[1])).toContain('Replace photo');
    for (const form of forms) {
      expect(form).toMatch(/<input type="hidden" name="_csrf" value="[^"]+"/);
      expect(form).toContain('<input type="hidden" name="photo" value=""');
      expect(form).toMatch(/<button type="submit" disabled>/);
    }
    // The lifted list offers no upload.
    const lifted = await leader.get(`${TAB}?show=lifted`);
    expect(photoForms(lifted.text)).toEqual([]);

    const moderator = await postSetup({ leader: false, rows });
    const plain = await moderator.get(TAB);
    expect(photoForms(plain.text)).toEqual([]);
    expect(plain.text).not.toMatch(/action="[^"]*\/photo"/);
    expect(plain.text).not.toContain(BAN_PHOTO_SCRIPT.value);
  });

  it('a Leader’s pop-up holds the photo form, then the lift form; a Moderator’s holds neither', async () => {
    const { get } = await postSetup({ leader: true });
    const page = await get(TAB);
    expect(page.text).not.toContain('<table');
    const popup = /<dialog[\s\S]*<\/dialog>/.exec(tbody(page.text))?.[0] ?? '';
    const photo = popup.indexOf('action="/dashboard/bans/3/photo"');
    const lift = popup.indexOf('action="/dashboard/bans/3/lift"');
    expect(photo).toBeGreaterThan(-1);
    expect(lift).toBeGreaterThan(photo);
    const moderator = await postSetup({ leader: false });
    const plain = await moderator.get(TAB);
    expect(tbody(plain.text)).toContain('<dialog');
    expect(tbody(plain.text)).not.toContain('<form');
  });

  it('the photo status line is a role="status" live region', async () => {
    const { get } = await postSetup({ leader: true });
    const [form] = photoForms((await get(TAB)).text);
    expect(form).toMatch(
      /<p class="muted" role="status" data-ban-photo-status>/,
    );
  });

  it('the file input has no name attribute and the page carries BAN_PHOTO_SCRIPT with the nonce', async () => {
    const { get } = await postSetup({ leader: true });
    const page = await get(TAB);
    const [form] = photoForms(page.text);
    const file = /<input[^>]*type="file"[^>]*>/.exec(form)?.[0] ?? '';
    expect(file).toContain('accept="image/*"');
    expect(file).not.toMatch(/\sname=/);
    const nonce = /<link rel="stylesheet"[^>]* nonce="([^"]+)"/.exec(
      page.text,
    )?.[1];
    expect(nonce).toBeDefined();
    expect(page.text).toContain(
      `<script nonce="${nonce}">${BAN_PHOTO_SCRIPT.value}</script>`,
    );
    expect(form).toMatch(
      /<canvas class="ban-preview" width="0" height="0" hidden>/,
    );
  });

  it('the no-JavaScript note is present in the markup, shown, and there is no noscript', async () => {
    const { get } = await postSetup({ leader: true });
    const page = await get(TAB);
    const [form] = photoForms(page.text);
    expect(form).toMatch(/<p class="note attn" data-ban-photo-nojs>/);
    expect(words(form)).toContain(
      'Turn on JavaScript to upload a photo. The page makes the photo smaller before sending it.',
    );
    // The picker starts hidden; the script shows it.
    expect(form).toMatch(/<label class="field" hidden\s*>/);
    expect(page.text).not.toContain('noscript');
  });

  it('POST /bans/1/photo passes the raw photo field to uploadPhoto and redirects photo-saved', async () => {
    const { post, banActions } = await postSetup();
    const photo = WEBP_BYTES.toString('base64url');
    const res = await post('/dashboard/bans/1/photo', {
      photo,
      actor: '999999999999999999',
    });
    expect(res.status).toBe(303);
    expect(location(res)).toBe(BACK('photo-saved'));
    expect(banActions.uploadPhoto).toHaveBeenCalledWith({
      actor: USER.id,
      banId: 1,
      photo,
      leadershipConfirmed: true,
    });
  });

  it('a photo field near the 220 KB body limit reaches the service', async () => {
    const { post, banActions } = await postSetup();
    const photo = 'A'.repeat(204_800);
    expect(location(await post('/dashboard/bans/3/photo', { photo }))).toBe(
      BACK('photo-saved'),
    );
    expect(banActions.uploadPhoto).toHaveBeenCalledWith(
      expect.objectContaining({ photo }),
    );
  });

  it('Review Focus 1: a refused photo redirects with the fixed photo-not-accepted text and the location carries no data', async () => {
    const { post, get } = await postSetup({
      actions: {
        uploadPhoto: vi.fn(async () => ({
          code: 'photo-not-accepted' as const,
        })),
      },
    });
    const forged = Buffer.from(
      'RIFF\x10\x00\x00\x00WEBP<script>alert(1)</script>',
      'latin1',
    ).toString('base64url');
    const res = await post('/dashboard/bans/3/photo', { photo: forged });
    expect(location(res)).toBe(BACK('photo-not-accepted', 'ban-3'));
    expect(location(res)).not.toContain(forged.slice(0, 8));
    const page = await get(location(res) ?? '');
    expect(page.text).toContain(BAN_RESULT_MESSAGES['photo-not-accepted']);
    expect(page.text).not.toContain('alert(1)');
    expect(page.text).not.toContain(forged.slice(0, 8));
  });

  it('a repeated photo field is invalid and reaches no service; a missing one goes to the service', async () => {
    const { post, postRaw, banActions } = await postSetup();
    expect(
      location(await postRaw('/dashboard/bans/3/photo', 'photo=a&photo=b')),
    ).toBe(BACK('invalid', 'ban-3'));
    expect(banActions.uploadPhoto).not.toHaveBeenCalled();
    // Missing: the service decides (photo-not-accepted in production).
    await post('/dashboard/bans/3/photo');
    expect(banActions.uploadPhoto).toHaveBeenCalledWith(
      expect.objectContaining({ photo: undefined }),
    );
  });

  it('POST /bans/abc/photo is a 404', async () => {
    const { post, banActions } = await postSetup();
    for (const id of ['abc', '0', '01', '1234567890']) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await post(`/dashboard/bans/${id}/photo`, { photo: 'AAAA' });
      expect(res.status).toBe(404);
    }
    expect(banActions.uploadPhoto).not.toHaveBeenCalled();
  });

  it("a Moderator's upload is refused live; the service is not called", async () => {
    const { post, isLeadership, banActions } = await postSetup();
    isLeadership.mockResolvedValue(false);
    const res = await post('/dashboard/bans/3/photo', { photo: 'AAAA' });
    expect(location(res)).toBe(BACK('not-leadership'));
    expect(banActions.uploadPhoto).not.toHaveBeenCalled();
    isLeadership.mockRejectedValue(new Error('discord down'));
    expect(
      location(await post('/dashboard/bans/3/photo', { photo: 'AAAA' })),
    ).toBe(BACK('leadership-unavailable'));
    expect(banActions.uploadPhoto).not.toHaveBeenCalled();
  });

  it('an upload that hangs answers error after 20 s', async () => {
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { post } = await postSetup({
      actions: {
        uploadPhoto: vi.fn(() => {
          started();
          return never<{ code: 'photo-saved' }>();
        }),
      },
    });
    fakeTimers();
    let settled = false;
    const pending = post('/dashboard/bans/3/photo', { photo: 'AAAA' }).then(
      (res) => {
        settled = true;
        return res;
      },
    );
    await startedPromise;
    await vi.advanceTimersByTimeAsync(BAN_REQUEST_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(location(await pending)).toBe(BACK('error', 'ban-3'));
  });

  it('the CSP header is unchanged on the Banned tab', async () => {
    const { get } = await postSetup({ leader: true });
    const page = await get(TAB);
    const nonce = /<script nonce="([^"]+)">/.exec(page.text)?.[1] ?? '';
    expect(page.headers['content-security-policy']).toBe(
      baseSecurityHeaders(nonce)['Content-Security-Policy'],
    );
  });
});

/** One ban's list row, pop-up included: from its <li data-ban> to the next one. */
function banItem(body: string, id: number): string {
  const start = body.indexOf(`<li data-ban="${id}"`);
  if (start < 0) {
    return '';
  }
  const next = body.indexOf('<li data-ban="', start + 1);
  return body.slice(start, next < 0 ? body.indexOf('</main>', start) : next);
}

/** The row without its pop-up: what the list itself shows. */
const rowOnly = (item: string) => item.replace(/<details[\s\S]*$/, '');

/** The Add a ban pop-up: from its trigger to the choices row under it. */
const addPopupDetails = (body: string) =>
  /<details class="ui-modal" data-modal(?: open)?>\s*<summary class="button">Add a ban<[\s\S]*?(?=<nav class="pager choices")/.exec(
    body,
  )?.[0] ?? '';

/** The Add a ban pop-up's dialog alone (a notice above the list is not in it). */
const addPopup = (body: string) =>
  /<dialog[\s\S]*<\/dialog>/.exec(addPopupDetails(body))?.[0] ?? '';

const LONG_NOTE = `Made-up note. ${'A long made-up sentence about nothing. '.repeat(12)}`;

const SAMPLE_ROWS = () => ({
  active: [
    banRow({
      id: 3,
      memberId: '100000031',
      memberName: 'Sample Alder Nguyen',
      notes: LONG_NOTE,
    }),
    banRow({
      id: 4,
      memberId: '100000029',
      memberName: 'Sample Birch Tran',
      bannedOn: null,
      hasPhoto: true,
      photoSource: 'upload',
      photoUpdatedAt: new Date('2026-10-02T17:00:00Z'),
      photoUpdatedBy: UPLOADER,
    }),
  ],
  lifted: [
    banRow({
      id: 5,
      memberId: '100000021',
      memberName: 'Sample Maple Ho',
      notes: 'Made-up original note.',
      liftedAt: new Date('2026-10-04T17:00:00Z'),
      liftedBy: LIFTER,
      liftReason: 'Made-up reason: appeal accepted.',
    }),
  ],
});

describe('Banned page: slim rows, forms in pop-ups (D-card option A)', () => {
  it('lists one slim row per ban: photo or initials, linked name, id, date, notes clamped, no table', async () => {
    const { get } = await postSetup({ leader: true, rows: SAMPLE_ROWS() });
    const page = await get(TAB);
    expect(page.text).not.toContain('<table');
    expect(page.text).toContain('<ul class="ban-list">');
    expect(page.text.match(/<li data-ban="/g)).toHaveLength(2);
    const alder = rowOnly(banItem(page.text, 3));
    expect(alder).toContain('href="https://www.meetup.com/members/100000031/"');
    expect(alder).toContain('<bdi>Sample Alder Nguyen</bdi>');
    expect(words(alder)).toContain('(100000031)');
    expect(words(alder)).toContain('Banned 2026-09-15');
    // No photo: a drawn tile with the initials, named for screen readers.
    expect(alder).not.toContain('<img');
    expect(alder).toMatch(
      /<span class="ban-face none" role="img" aria-label="No photo on file"\s*>SN<\/span\s*>/,
    );
    // The whole note is in the row; the stylesheet shows two lines of it.
    expect(alder).toMatch(/<span class="ban-notes"><bdi>Made-up note\./);
    const birch = rowOnly(banItem(page.text, 4));
    const img = /<img[^>]*>/.exec(birch)?.[0] ?? '';
    for (const attr of [
      'class="ban-face"',
      'src="/dashboard/bans/4/photo"',
      'width="44"',
      'height="44"',
      'alt="Photo of the banned member"',
      'loading="lazy"',
    ]) {
      expect(img).toContain(attr);
    }
    // On a phone the row reads "Ban date unknown"; under the Banned column, "Date unknown".
    expect(words(birch)).toContain('Ban date unknown');
    expect(words(birch)).not.toContain('Banned Date unknown');
    expect(birch).toContain(
      '<span class="no-date" aria-hidden="true">Date unknown</span>',
    );
    expect(birch).not.toContain('class="ban-notes"');
  });

  it('the stylesheet clamps a row note to two lines and never lets a long name push the page sideways', () => {
    const css = STYLE.value;
    expect(css).toMatch(
      /\.ban-notes\{[^}]*-webkit-line-clamp:2[^}]*overflow:hidden[^}]*overflow-wrap:anywhere/,
    );
    expect(css).toMatch(/\.ban-who \.nm\{[^}]*overflow-wrap:anywhere/);
    expect(css).toMatch(/\.ban-list>li\{[^}]*grid-template-columns:minmax\(0,/);
    // On a phone the row is a compact list: no column heads, no labelled cells.
    const phone =
      /@media \(max-width:719\.98px\)\{\.ban-list[\s\S]*?\}\}/.exec(css)?.[0] ??
      '';
    expect(phone).toMatch(/\.ban-list>li\.hd\{display:none\}/);
    expect(phone).toMatch(
      /\.ban-list>li\{[^}]*grid-template-columns:minmax\(0,1fr\) auto/,
    );
    expect(css).not.toContain('table.stack.bans');
    expect(css).not.toContain('td.ban-actions');
  });

  it('a Leader gets a Manage button per row, named with the person, opening that person’s pop-up', async () => {
    const { get } = await postSetup({ leader: true, rows: SAMPLE_ROWS() });
    const page = await get(TAB);
    const alder = banItem(page.text, 3);
    expect(alder).toContain(
      '<summary class="button ghost" aria-label="Manage Sample Alder Nguyen">Manage</summary>',
    );
    expect(alder).toMatch(/<dialog class="ui-dialog wide">/);
    // Focus goes to the name, not to the first link in the record.
    expect(alder).toContain(
      '<h2 class="ui-dialog-title" data-modal-title tabindex="-1" autofocus>Sample Alder Nguyen</h2>',
    );
    // Closed until asked for.
    expect(alder).toContain('<details class="ui-modal" data-modal>');
    const popup = /<dialog[\s\S]*<\/dialog>/.exec(alder)?.[0] ?? '';
    // The photo part: the drawn tile, large, and the existing upload form.
    expect(popup).toMatch(/class="ban-face none lg"/);
    expect(photoForms(popup)).toHaveLength(1);
    expect(words(popup)).toContain('No photo on file.');
    expect(words(popup)).toContain('Upload photo');
    // The record: banned on, recorded by, the whole note.
    const text = words(popup);
    expect(text).toContain('Meetup id 100000031 Banned on 2026-09-15');
    expect(text).toContain('Recorded by staff member');
    expect(text).toContain(LONG_NOTE.trim());
    expect(popup).toContain(
      '<a href="/dashboard/no-show-history/members/100000031">No-show history</a>',
    );
    // Lifting is folded: its own disclosure, closed, holding the reason form.
    const folds: string[] =
      popup.match(/<details class="ui-collapsible">[\s\S]*?<\/details>/g) ?? [];
    const fold = folds.find((f) => f.includes('Lift this ban')) ?? '';
    expect(fold).not.toBe('');
    expect(fold).toContain('action="/dashboard/bans/3/lift"');
    expect(fold).toMatch(/<textarea[^>]*name="reason"[^>]*required/);
    expect(fold).toContain('<button type="submit" class="danger">');
    expect(popup.indexOf('data-ban-photo')).toBeLessThan(
      popup.indexOf('/lift"'),
    );
    // A photo on file: shown large, with where it came from, and Replace.
    const birch = banItem(page.text, 4);
    expect(birch).toContain('aria-label="Manage Sample Birch Tran"');
    expect(birch).toMatch(
      /<img[^>]*class="ban-face lg"[^>]*src="\/dashboard\/bans\/4\/photo"[^>]*width="96"/,
    );
    expect(words(birch)).toContain('Uploaded by staff member on Oct 2, 2026');
    expect(words(birch)).toContain('Replace photo');
    expect(words(birch)).toContain('Banned on Date unknown');
  });

  it('Add a ban and Import sit behind one Add a ban button, above the list', async () => {
    const { get } = await postSetup({ leader: true, rows: SAMPLE_ROWS() });
    const page = await get(TAB);
    const popup = addPopup(page.text);
    expect(popup).not.toBe('');
    expect(popup).toMatch(
      /<h2 class="ui-dialog-title" data-modal-title>\s*Add a ban\s*<\/h2>/,
    );
    expect(popup).toContain('action="/dashboard/bans"');
    expect(words(popup)).toContain('Add ban');
    const fold =
      /<details class="ui-collapsible">[\s\S]*?<\/details>/.exec(popup)?.[0] ??
      '';
    expect(words(fold)).toContain('Import bans from CSV');
    expect(fold).toContain('action="/dashboard/bans/import"');
    expect(popup).toMatch(/data-modal-close>\s*Cancel\s*<\/button>/);
    // Nothing of the forms is left in the page outside the pop-ups.
    expect(page.text).not.toContain('<h2>Add a ban</h2>');
    const outside = page.text.replace(/<dialog[\s\S]*?<\/dialog>/g, '');
    expect(outside).not.toMatch(/<form[^>]*action="\/dashboard\/bans/);
    expect(page.text.indexOf('Add a ban</summary>')).toBeLessThan(
      page.text.indexOf('<ul class="ban-list">'),
    );
    // The Lifted list keeps the button, as it kept the forms.
    const lifted = await get(`${TAB}?show=lifted`);
    expect(addPopup(lifted.text)).toContain('action="/dashboard/bans"');
  });

  it('a Moderator gets Details, not Manage: the same record to read, no form, no Add a ban', async () => {
    const { get } = await postSetup({ leader: false, rows: SAMPLE_ROWS() });
    const page = await get(TAB);
    expect(page.text).not.toContain('Add a ban');
    expect(page.text).not.toContain('>Manage<');
    expect(page.text).not.toMatch(/<form[^>]*action="\/dashboard\/bans/);
    const birch = banItem(page.text, 4);
    expect(birch).toContain(
      '<summary class="button ghost" aria-label="Details for Sample Birch Tran">Details</summary>',
    );
    const text = words(birch);
    // A Moderator reads the id in the list today; the record repeats it.
    expect(text).toContain('Record Meetup id 100000029');
    expect(text).toContain('Recorded by staff member');
    expect(text).toContain('Uploaded by staff member on Oct 2, 2026');
    expect(text).not.toContain('Lift this ban');
    expect(words(banItem(page.text, 3))).toContain(LONG_NOTE.trim());
  });

  it('the Lifted list has the same slim rows: lifted when, by whom and why, with the record in Details', async () => {
    const { get } = await postSetup({ leader: true, rows: SAMPLE_ROWS() });
    const page = await get(`${TAB}?show=lifted`);
    expect(page.text).toContain('<ul class="ban-list lifted">');
    const item = banItem(page.text, 5);
    const row = rowOnly(item);
    expect(words(row)).toContain('Banned 2026-09-15');
    expect(words(row)).toContain('Lifted Oct 4, 2026 by staff member');
    expect(row).toContain(`href="https://discord.com/users/${LIFTER}"`);
    expect(row).toMatch(
      /<span class="ban-notes"><bdi>Made-up reason: appeal accepted\.<\/bdi>/,
    );
    expect(item).toContain('aria-label="Details for Sample Maple Ho"');
    expect(item).not.toContain('>Manage<');
    const text = words(item);
    expect(text).toContain('Record Meetup id 100000021');
    expect(text).toContain('Oct 4, 2026 10:00 AM Pacific');
    expect(text).toContain('Made-up original note.');
    expect(item).not.toMatch(/<form/);
  });
});

describe('Banned page: a failed submit lands back in its pop-up', () => {
  const failing = (code: string) =>
    vi.fn(async () => ({ code })) as unknown as never;

  it('a refused form answers in place, a refused photo redirects with its pop-up; a success names none', async () => {
    const { post } = await postSetup({
      actions: {
        record: failing('bad-date'),
        lift: failing('reason-required'),
        uploadPhoto: failing('photo-not-accepted'),
      },
    });
    refusedIn(await post('/dashboard/bans', ADD), 'bad-date', 'add');
    refusedIn(
      await post('/dashboard/bans/import', { csv: '' }),
      'invalid',
      'import',
    );
    refusedIn(await post('/dashboard/bans/3/lift'), 'reason-required', 'lift');
    expect(
      location(await post('/dashboard/bans/3/photo', { photo: 'x' })),
    ).toBe('/dashboard/bans?result=photo-not-accepted&open=ban-3');
    const fine = await postSetup();
    expect(
      location(await fine.post('/dashboard/bans/3/lift', { reason: 'r' })),
    ).toBe(BACK('lifted'));
  });

  it('a refusal for not being Leadership names no pop-up (there is none to open)', async () => {
    const { post } = await postSetup({ leader: false });
    expect(
      location(await post('/dashboard/bans/3/lift', { reason: 'r' })),
    ).toBe(BACK('not-leadership'));
  });

  it('a ban on a later page goes back to that page (from the Referer, as a page number only)', async () => {
    const { post } = await postSetup({
      actions: { uploadPhoto: failing('photo-not-accepted') },
    });
    const from = (referer: string) =>
      post('/dashboard/bans/3/photo', { photo: 'x' }).set('Referer', referer);
    expect(location(await from(`${ORIGIN}/dashboard/bans?page=3`))).toBe(
      '/dashboard/bans?result=photo-not-accepted&open=ban-3&page=3',
    );
    for (const junk of [
      `${ORIGIN}/dashboard/bans?page=%3Cscript%3E`,
      `${ORIGIN}/dashboard/suspensions?page=3`,
      'https://elsewhere.example/dashboard/bans?page=3',
      'not a url',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      expect(location(await from(junk))).toBe(
        '/dashboard/bans?result=photo-not-accepted&open=ban-3',
      );
    }
  });

  it('the page then renders that ban’s pop-up open with the error in it, and the lift part unfolded', async () => {
    const { get } = await postSetup({ leader: true, rows: SAMPLE_ROWS() });
    const page = await get(`${TAB}?result=reason-required&open=lift-3`);
    const alder = banItem(page.text, 3);
    expect(alder).toContain('<details class="ui-modal" data-modal open>');
    const popup = /<dialog[\s\S]*<\/dialog>/.exec(alder)?.[0] ?? '';
    expect(popup).toContain(
      `<p class="note attn">${BAN_RESULT_MESSAGES['reason-required']}</p>`,
    );
    expect(popup).toContain('<details class="ui-collapsible" open>');
    // Shown once: in the pop-up, not also above the list.
    expect(
      page.text.split(BAN_RESULT_MESSAGES['reason-required']),
    ).toHaveLength(2);
    // The other rows stay closed.
    expect(banItem(page.text, 4)).toContain(
      '<details class="ui-modal" data-modal>',
    );
    // A photo error opens the pop-up with the lift part still folded.
    const photo = await get(`${TAB}?result=photo-not-accepted&open=ban-4`);
    const birch = banItem(photo.text, 4);
    expect(birch).toContain('<details class="ui-modal" data-modal open>');
    expect(birch).toContain(BAN_RESULT_MESSAGES['photo-not-accepted']);
    expect(birch).toContain('<details class="ui-collapsible">');
  });

  it('Add and Import errors reopen the Add a ban pop-up; Import comes back unfolded', async () => {
    const { get } = await postSetup({ leader: true, rows: SAMPLE_ROWS() });
    const addPage = (await get(`${TAB}?result=bad-date&open=add`)).text;
    const add = addPopup(addPage);
    expect(addPopupDetails(addPage)).toContain(
      '<details class="ui-modal" data-modal open>',
    );
    expect(add).toContain(BAN_RESULT_MESSAGES['bad-date']);
    expect(add).toContain('<details class="ui-collapsible">');
    const imp = addPopup((await get(`${TAB}?result=invalid&open=import`)).text);
    expect(imp).toContain(BAN_RESULT_MESSAGES.invalid);
    expect(imp).toContain('<details class="ui-collapsible" open>');
  });

  it('with no pop-up to put it in, the message stays above the list, as before', async () => {
    const rows = SAMPLE_ROWS();
    const leader = await postSetup({ leader: true, rows });
    for (const open of [
      'lift-999',
      'ban-0',
      'lift-3x',
      '%3Cb%3E',
      'toString',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const page = await leader.get(`${TAB}?result=not-active&open=${open}`);
      expect(page.status).toBe(200);
      expect(page.text).not.toContain('data-modal open');
      expect(page.text.indexOf(BAN_RESULT_MESSAGES['not-active'])).toBeLessThan(
        page.text.indexOf('<ul class="ban-list">'),
      );
      expect(page.text).not.toContain('<b>');
    }
    // A success opens nothing even when asked to.
    const done = await leader.get(`${TAB}?result=lifted&open=lift-3`);
    expect(done.text).not.toContain('data-modal open');
    expect(done.text).toContain('class="note info"');
    // A Moderator has no forms: nothing opens, the message is above the list.
    const moderator = await postSetup({ leader: false, rows });
    const plain = await moderator.get(
      `${TAB}?result=not-leadership&open=lift-3`,
    );
    expect(plain.text).not.toContain('data-modal open');
    expect(plain.text).toContain(BAN_RESULT_MESSAGES['not-leadership']);
  });

  it('an import refusal (422) comes back inside the open Add a ban pop-up, Import unfolded', async () => {
    const { post } = await postSetup({
      actions: {
        import: vi.fn(async () => ({
          code: 'import-refused' as const,
          errors: [{ row: 2, code: 'member-id' as const }],
        })),
      },
    });
    const res = await post('/dashboard/bans/import', { csv: 'x' });
    expect(res.status).toBe(422);
    const popup = addPopup(res.text);
    expect(addPopupDetails(res.text)).toContain(
      '<details class="ui-modal" data-modal open>',
    );
    expect(words(popup)).toContain('Nothing was imported.');
    expect(popup).toContain('<details class="ui-collapsible" open>');
    expect(res.text.split('Nothing was imported.')).toHaveLength(2);
  });
});

/** The hidden fields that name the list page a re-rendered form was on. */
const fromField = (name: string, value: string) =>
  `<input type="hidden" name="${name}" value="${value}" />`;

describe('Banned page: a refused submit keeps what was typed', () => {
  const failing = (code: string) =>
    vi.fn(async () => ({ code })) as unknown as never;
  const NOTES =
    '\n  First line </textarea><script>x</script>\nsecond "line" & more';
  const NOTES_HTML =
    '\n  First line &lt;/textarea&gt;&lt;script&gt;x&lt;/script&gt;\nsecond &quot;line&quot; &amp; more';
  const TYPED = {
    memberId: '42x"><b>',
    memberName: 'Sample "Quote" <i>',
    bannedOn: '2012-01-02',
    notes: NOTES,
  };

  it('Add a ban: every field comes back, escaped, and nowhere but in the form', async () => {
    const { post } = await postSetup({
      actions: { record: failing('bad-member-id') },
    });
    const res = await post('/dashboard/bans', TYPED);
    refusedIn(res, 'bad-member-id', 'add');
    const popup = addPopup(res.text);
    expect(popup).toMatch(/name="memberId"[^>]*value="42x&quot;&gt;&lt;b&gt;"/);
    expect(popup).toMatch(
      /name="memberName"[^>]*value="Sample &quot;Quote&quot; &lt;i&gt;"/,
    );
    expect(popup).toMatch(/name="bannedOn"[^>]*value="2012-01-02"/);
    // A textarea drops one newline after its tag: the template adds one, so
    // a note that starts with a blank line keeps it.
    expect(popup).toMatch(/<textarea[^>]*name="notes"[^>]*>\n/);
    expect(popup).toContain(`>\n${NOTES_HTML}</textarea>`);
    expect(res.text.split('First line')).toHaveLength(2);
    expect(JSON.stringify(res.headers)).not.toContain('First line');
  });

  it('Add a ban with a Discord id: what is wrong, and every field as it was typed', async () => {
    const { post } = await postSetup({
      actions: { record: failing('member-id-looks-like-discord') },
    });
    const res = await post('/dashboard/bans', {
      memberId: '333333333333333333',
      memberName: 'Sample Alder',
      bannedOn: '2026-01-02',
      notes: 'Sample note',
    });
    expect(res.status).toBe(422);
    const popup = addPopup(res.text);
    expect(popup).toContain('That looks like a Discord id');
    expect(popup).toMatch(/name="memberId"[^>]*value="333333333333333333"/);
    expect(popup).toMatch(/name="memberName"[^>]*value="Sample Alder"/);
    expect(popup).toMatch(/name="bannedOn"[^>]*value="2026-01-02"/);
    expect(popup).toContain('Sample note</textarea>');
  });

  it('a stored ban with such a number still shows, with its lift form', async () => {
    const { get } = await postSetup({
      rows: {
        active: [
          banRow({
            id: 9,
            memberId: '333333333333333333',
            memberName: 'Sample Old Row',
          }),
        ],
      },
    });
    const res = await get(TAB);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Sample Old Row');
    expect(res.text).toContain('action="/dashboard/bans/9/lift"');
  });

  it('a ban date cleared on purpose stays cleared; a first visit still has today', async () => {
    const { get, post } = await postSetup({
      actions: { record: failing('already-banned') },
    });
    const res = await post('/dashboard/bans', { ...ADD, bannedOn: '' });
    expect(addPopup(res.text)).toMatch(/name="bannedOn"[^>]*value=""/);
    expect((await get(TAB)).text).toMatch(
      /name="bannedOn"[^>]*value="2026-10-05"/,
    );
  });

  it('the lift reason comes back in that ban’s pop-up only', async () => {
    const { post } = await postSetup({
      rows: SAMPLE_ROWS(),
      actions: { lift: failing('reason-too-long') },
    });
    const res = await post('/dashboard/bans/4/lift', { reason: NOTES });
    refusedIn(res, 'reason-too-long', 'lift');
    expect(banItem(res.text, 4)).toContain(`>\n${NOTES_HTML}</textarea>`);
    expect(textareaIn(banItem(res.text, 3), 'reason')).toBe('');
    expect(res.text.split('First line')).toHaveLength(2);
  });

  it('the CSV comes back when the import is refused, and when it fails', async () => {
    const csv = 'member_id,member_name,banned_on,notes\n12x,Sample,,"a <b>"';
    for (const [answer, status] of [
      [
        { code: 'import-refused', errors: [{ row: 2, code: 'member-id' }] },
        422,
      ],
      [undefined, 503],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const { post } = await postSetup({
        actions: {
          import: vi.fn(async () => {
            if (!answer) {
              throw new Error('db down');
            }
            return answer;
          }) as unknown as never,
        },
      });
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await post('/dashboard/bans/import', { csv });
      expect(res.status).toBe(status);
      expect(textareaIn(addPopup(res.text), 'csv')).toBe(
        'member_id,member_name,banned_on,notes\n12x,Sample,,&quot;a &lt;b&gt;&quot;',
      );
    }
  });

  it('the CSRF token in the answer is the session’s, never one from the request', async () => {
    const { get, postRaw } = await postSetup({
      actions: { record: failing('bad-date') },
    });
    const tokens = (body: string) =>
      new Set(
        [...body.matchAll(/name="_csrf" value="([^"]*)"/g)].map((m) => m[1]),
      );
    const own = tokens((await get(TAB)).text);
    expect(own.size).toBe(1);
    const res = await postRaw(
      '/dashboard/bans',
      'memberId=1&notes=n&csrf=forged-token&csrfToken=forged-token',
    );
    refusedIn(res, 'bad-date', 'add');
    expect(tokens(res.text)).toEqual(own);
    expect(res.text).not.toContain('forged-token');
  });

  it('page 2 stays page 2, and still does when the second try is refused too', async () => {
    const active = Array.from({ length: 52 }, (_, i) =>
      banRow({ id: 101 + i, memberId: String(100000001 + i) }),
    );
    const { post } = await postSetup({
      rows: { active },
      actions: {
        lift: failing('reason-required'),
        record: failing('bad-date'),
        uploadPhoto: failing('photo-not-accepted'),
      },
    });
    const first = await post('/dashboard/bans/152/lift', { reason: 'r' }).set(
      'Referer',
      `${ORIGIN}/dashboard/bans?page=2`,
    );
    refusedIn(first, 'reason-required', 'lift');
    expect(first.text).toContain('<span>Page 2</span>');
    // Every form there now says which page it is on: its address no longer does.
    expect(first.text.split(fromField('page', '2'))).toHaveLength(
      first.text.split('name="_csrf"').length - 1,
    );
    const second = (path: string, body: Record<string, string>) =>
      post(path, { page: '2', ...body }).set(
        'Referer',
        `${ORIGIN}/dashboard/bans/152/lift`,
      );
    const again = await second('/dashboard/bans/152/lift', { reason: 'r' });
    refusedIn(again, 'reason-required', 'lift');
    expect(again.text).toContain('<span>Page 2</span>');
    const add = await second('/dashboard/bans', ADD);
    expect(add.text).toContain('<span>Page 2</span>');
    expect(
      location(await second('/dashboard/bans/152/photo', { photo: 'x' })),
    ).toBe('/dashboard/bans?result=photo-not-accepted&open=ban-152&page=2');
    // Page 1 needs no such field: the forms stay exactly the first visit's.
    const plain = await post('/dashboard/bans', ADD);
    expect(plain.text).not.toMatch(/name="(page|show)"/);
  });

  it('the answer gives the browser the list’s address, so reload and Back read the list and send nothing', async () => {
    const active = Array.from({ length: 52 }, (_, i) =>
      banRow({ id: 101 + i, memberId: String(100000001 + i) }),
    );
    const { get, post } = await postSetup({
      rows: { active },
      actions: { lift: failing('reason-too-long') },
    });
    const res = await post('/dashboard/bans/152/lift', { reason: NOTES }).set(
      'Referer',
      `${ORIGIN}/dashboard/bans?page=2`,
    );
    const nonce = /'nonce-([^']+)'/.exec(
      String(res.headers['content-security-policy']),
    )?.[1];
    expect(res.text).toContain(
      `<script nonce="${nonce}" data-address="/dashboard/bans?show=active&amp;page=2">${PAGE_ADDRESS_SCRIPT.value}</script>`,
    );
    // Only there: a page that was asked for has its own address.
    expect((await get(`${TAB}?page=2`)).text).not.toContain('data-address');

    const replaced: unknown[][] = [];
    vm.runInNewContext(PAGE_ADDRESS_SCRIPT.value, {
      document: {
        currentScript: { getAttribute: () => '/dashboard/bans?page=2' },
      },
      history: { replaceState: (...args: unknown[]) => replaced.push(args) },
    });
    expect(replaced).toEqual([[null, '', '/dashboard/bans?page=2']]);
  });

  it('Safari reloads a refusal by sending the form to the page: it reads that page and saves nothing', async () => {
    for (const leader of [true, false]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { post, banActions } = await postSetup({
        leader,
        rows: SAMPLE_ROWS(),
      });
      for (const [address, body] of [
        // A refused account, then a refused ban that would be recorded now.
        [`${TAB}?show=active`, { kind: 'discord', value: '12345' }],
        [`${TAB}?show=active&page=2`, { reason: '' }],
        [`${TAB}?show=lifted`, ADD],
      ] as const) {
        // eslint-disable-next-line no-await-in-loop -- in order
        const res = await post(address, body);
        expect(res.status).toBe(303);
        expect(location(res)).toBe(address);
      }
      expect(banActions.record).not.toHaveBeenCalled();
    }
  });

  it('a valid Add a ban is saved whatever else its address holds', async () => {
    for (const query of [
      'page=2',
      'result=recorded',
      'Show=lifted',
      'open=add',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { post, banActions } = await postSetup();
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await post(`${TAB}?${query}`, ADD);
      expect(banActions.record, query).toHaveBeenCalledTimes(1);
      expect(location(res), query).toBe(BACK('recorded'));
    }
  });

  it('a ban recorded without the look at other bans says so on the page', async () => {
    const { get, post } = await postSetup({
      actions: { record: failing('recorded-others-unknown') },
    });
    const res = await post('/dashboard/bans', ADD);
    expect(location(res)).toBe(BACK('recorded-others-unknown'));
    const { text } = await get(location(res) ?? '');
    expect(text).toContain(
      '<p class="note info">Ban recorded. We could not check whether this account is on another ban.</p>',
    );
    expect(text).not.toContain('data-modal open');
  });

  it('only a known list and page number are kept from that address', async () => {
    const { post, banActions } = await postSetup();
    const res = await post(`${TAB}?show=<b>&page=x&result=recorded`, ADD);
    expect(res.status).toBe(303);
    expect(location(res)).toBe(`${TAB}?show=active`);
    expect(banActions.record).not.toHaveBeenCalled();
  });

  it('no form on the page sends to an address with a list in it', async () => {
    const { get, post } = await postSetup({
      rows: SAMPLE_ROWS(),
      actions: { record: failing('bad-date') },
    });
    for (const text of [
      (await get(`${TAB}?show=active`)).text,
      (await post('/dashboard/bans', { ...ADD, show: 'lifted' })).text,
    ]) {
      const actions = [...text.matchAll(/action="([^"]*)"/g)].map((m) => m[1]);
      expect(actions).toContain('/dashboard/bans');
      expect(actions.filter((a) => a.includes('?'))).toEqual([]);
    }
  });

  it('Add a ban sent from the Lifted list comes back on the Lifted list, filled in', async () => {
    const { post } = await postSetup({
      rows: SAMPLE_ROWS(),
      actions: { record: failing('bad-date') },
    });
    const res = await post('/dashboard/bans', { ...ADD, notes: 'Kept' }).set(
      'Referer',
      `${ORIGIN}/dashboard/bans?show=lifted`,
    );
    refusedIn(res, 'bad-date', 'add');
    expect(res.text).toContain('<ul class="ban-list lifted">');
    expect(textareaIn(res.text, 'notes')).toBe('Kept');
    expect(res.text).toContain(fromField('show', 'lifted'));
    const again = await post('/dashboard/bans', { ...ADD, show: 'lifted' });
    expect(again.text).toContain('<ul class="ban-list lifted">');
  });

  it('a lift refused because the ban is gone still shows the reason, to copy', async () => {
    const { post } = await postSetup({
      actions: { lift: failing('not-active') },
    });
    const res = await post('/dashboard/bans/77/lift', { reason: NOTES });
    expect(res.status).toBe(422);
    expect(res.text).not.toContain('data-modal open');
    expect(res.text).toContain(BAN_RESULT_MESSAGES['not-active']);
    // Two identical lifts together: the first saved this same reason.
    expect(words(res.text)).not.toContain('not saved');
    expect(words(res.text)).toContain(
      'The ban may already have been lifted. Check the Lifted list',
    );
    expect(res.text).toMatch(
      /<a href="\/dashboard\/bans\?show=lifted">Lifted list<\/a>/,
    );
    expect(res.text).toMatch(/<textarea[^>]*readonly/);
    expect(res.text).toContain(`>\n${NOTES_HTML}</textarea>`);
  });

  it('a lift refused as not active says the same when the list cannot be read; any other refusal says not saved', async () => {
    const lift = async (code: string) => {
      const { post } = await postSetup({
        // A row the page cannot show: the answer comes without the list.
        rows: { active: [{} as BanRow] },
        actions: { lift: failing(code) },
      });
      const res = await post('/dashboard/bans/77/lift', { reason: NOTES });
      expect(res.text).toContain(`>\n${NOTES_HTML}</textarea>`);
      return words(res.text);
    };
    const gone = await lift('not-active');
    expect(gone).not.toContain('not saved');
    expect(gone).toContain('Check the Lifted list');
    const failed = await lift('error');
    expect(failed).toContain('What you typed was not saved');
    expect(failed).not.toContain('Check the Lifted list');
  });

  it('when Discord cannot confirm the role: no form is shown, and the text comes back to copy', async () => {
    const { post, banActions } = await postSetup({ leader: new Error('down') });
    const res = await post('/dashboard/bans', TYPED);
    expect(res.status).toBe(503);
    expect(res.text).toContain(BAN_RESULT_MESSAGES['leadership-unavailable']);
    expect(res.text).not.toMatch(/<form[^>]*action="\/dashboard\/bans/);
    expect(res.text).toContain(`>\n${NOTES_HTML}</textarea>`);
    expect(banActions.record).not.toHaveBeenCalled();
    // The photo has no text to keep: it redirects as before.
    expect(
      location(await post('/dashboard/bans/3/photo', { photo: 'x' })),
    ).toBe(BACK('leadership-unavailable'));
  });

  it('a refusal for the role echoes nothing', async () => {
    const { post } = await postSetup({ leader: false });
    const res = await post('/dashboard/bans', TYPED);
    expect(location(res)).toBe(BACK('not-leadership'));
    expect(res.text).not.toContain('First line');
  });

  it('when the list cannot be read either, the text still comes back', async () => {
    const rows = [
      { ...banRow({ id: 3 }), memberName: 7 },
    ] as unknown as BanRow[];
    const { post } = await postSetup({
      rows: { active: rows },
      actions: { record: vi.fn(() => Promise.reject(new Error('db down'))) },
    });
    const res = await post('/dashboard/bans', TYPED);
    expect(res.status).toBe(503);
    expect(res.text).toContain(BAN_RESULT_MESSAGES.error);
    expect(res.text).toContain(`>\n${NOTES_HTML}</textarea>`);
  });

  it('nothing typed reaches a log', async () => {
    const lines: string[] = [];
    const keep = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, name).mockImplementation(keep);
    }
    const { post } = await postSetup({
      actions: {
        record: vi.fn(() => Promise.reject(new Error('First line leaked'))),
      },
    });
    await post('/dashboard/bans', TYPED);
    expect(lines.join('\n')).toContain('Dashboard ban action failed: Error');
    expect(lines.join('\n')).not.toContain('First line');
  });

  it('a refused photo says the browser did not keep it; other pop-ups do not', async () => {
    const { get } = await postSetup({ rows: SAMPLE_ROWS() });
    const kept = 'Your browser does not keep a picked photo. Pick it again.';
    const page = await get(`${TAB}?result=photo-not-accepted&open=ban-3`);
    expect(words(banItem(page.text, 3))).toContain(kept);
    expect(words(banItem(page.text, 4))).not.toContain(kept);
    expect(words((await get(TAB)).text)).not.toContain(kept);
  });
});

describe('Banned page: whose ban it is', () => {
  it('two bans with one name have buttons told apart by the Meetup id; a name of its own stays plain', async () => {
    const rows = {
      active: [
        banRow({ id: 1, memberId: '9001', memberName: 'Sample Same' }),
        banRow({ id: 2, memberId: '9002', memberName: ' sample  same' }),
        banRow({ id: 3, memberId: '9003', memberName: 'Sample Other' }),
      ],
    };
    const leader = await (await postSetup({ rows })).get(TAB);
    expect(leader.text).toContain('aria-label="Manage Sample Same (9001)"');
    expect(leader.text).toContain('aria-label="Manage  sample  same (9002)"');
    expect(leader.text).toContain('aria-label="Manage Sample Other"');
    const moderator = await (await postSetup({ leader: false, rows })).get(TAB);
    expect(moderator.text).toContain(
      'aria-label="Details for Sample Same (9001)"',
    );
  });
});
