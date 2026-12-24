import { afterEach, describe, expect, it, vi } from 'vitest';

import { BanRow, BanState } from '../../../src/lib/bans/types.js';
import { SERVER_ROLES } from '../../../src/constants.js';
import { baseSecurityHeaders } from '../../../src/web/dashboardRouter.js';
import { STYLE } from '../../../src/web/pages.js';
import { hasDashboardRole } from '../../../src/web/roleGate.js';
import {
  BAN_REFERENCE_MAX,
  BAN_REFERENCE_QUERY_MAX,
  banReferenceCards,
  foldName,
  parseReferenceQuery,
} from '../../../src/web/routes/banReference.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import {
  closeServers,
  makeApp,
  setCookie,
  startSignIn,
} from '../dashboardHarness.js';
import {
  PAGE_NOW,
  banRow,
  fakeBans,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeServers();
});

const TAB = '/dashboard/bans';
const REF = `${TAB}?show=reference`;

// Every person here is made up.
const ALDER = 'Sample Alder Nguyen';
const BIRCH = 'Sample Birch Tran';
const CEDAR = 'Sample Cedar Pham';

const threeBans = (): BanRow[] => [
  banRow({ id: 27, memberName: CEDAR, bannedOn: '2026-08-30' }),
  banRow({ id: 31, memberName: ALDER, bannedOn: null, hasPhoto: true }),
  banRow({ id: 29, memberName: BIRCH, bannedOn: '2026-09-18', hasPhoto: true }),
];

/**
 * The dashboard as one Discord member sees it: `roles` decide both the
 * sign-in gate (as production: Moderator or Leadership) and the live
 * Leadership answer. Without `roles` nobody signs in.
 */
async function setup(
  options: {
    roles?: string[];
    rows?: Partial<Record<BanState, BanRow[]>>;
  } = {},
) {
  const roles = options.roles ?? [SERVER_ROLES.leadership];
  const bans = fakeBans(options.rows ?? { active: threeBans() });
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    checkAccess: vi.fn(async () => hasDashboardRole(roles)),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership: vi.fn(async () =>
            roles.includes(SERVER_ROLES.leadership),
          ),
          bans: async () => bans,
        }),
      }),
  });
  // A sign-in attempt; a refused one leaves no session cookie.
  const { state, oauthCookie } = await startSignIn(req);
  const cb = await req
    .get(`/dashboard/auth/callback?state=${state}&code=c`)
    .set('Cookie', oauthCookie);
  const cookie = setCookie(cb, 'dash_sid');
  const get = (path: string) => {
    const request = req.get(path);
    return cookie ? request.set('Cookie', cookie) : request;
  };
  return { bans, get, req, signedIn: cookie !== undefined };
}

/** Page text with tags dropped and whitespace collapsed. */
const words = (body: string) =>
  body
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The reference grid's cards, in page order: each <li> with its attributes. */
const cards = (body: string) =>
  [
    ...(/<ul[^>]*data-banref-list[^>]*>([\s\S]*?)<\/ul>/
      .exec(body)?.[1]
      .matchAll(/<li([^>]*)>([\s\S]*?)<\/li>/g) ?? []),
  ].map((m) => ({
    attrs: m[1],
    hidden: /\shidden(\s|$)/.test(m[1]),
    inner: m[2],
    text: words(m[2]),
  }));

/** The page's own card: after the shared header, before any script. */
const card = (body: string) =>
  /<div class="card">([\s\S]*?)<script/.exec(body)?.[1] ?? '';

const shown = (body: string) => cards(body).filter((c) => !c.hidden);

describe('Reference view: who sees it', () => {
  it('Leadership sees a third choice after Active and Lifted', async () => {
    const { get } = await setup();
    const res = await get(TAB);
    expect(res.status).toBe(200);
    const nav = /<nav class="pager choices"[\s\S]*?<\/nav>/.exec(res.text)?.[0];
    expect(words(nav ?? '')).toBe('Active (3) Lifted (0) Reference view');
    expect(nav).toContain('href="/dashboard/bans?show=reference"');
  });

  it('Leadership opens it: the choice is current and the cards render', async () => {
    const { get } = await setup();
    const res = await get(REF);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<strong>Reference view</strong>');
    expect(res.text).toContain('href="/dashboard/bans?show=active"');
    expect(cards(res.text)).toHaveLength(3);
    expect(words(res.text)).toContain('Leadership only');
  });

  it('a Moderator has no Reference view choice, and its address answers as an unknown show value does', async () => {
    const { get, bans } = await setup({ roles: [SERVER_ROLES.moderator] });
    const plain = await get(TAB);
    expect(plain.status).toBe(200);
    expect(plain.text).not.toContain('Reference view');
    expect(plain.text).not.toContain('show=reference');

    const unknown = await get(`${TAB}?show=everything`);
    const reference = await get(`${REF}&q=alder`);
    expect(reference.status).toBe(unknown.status);
    expect(reference.status).toBe(200);
    // The same page: the active list, nothing of the reference view.
    const noNonce = (t: string) => t.replace(/nonce="[^"]+"/g, '');
    expect(noNonce(reference.text)).toBe(noNonce(unknown.text));
    expect(reference.text).not.toContain('data-banref');
    expect(reference.text).toContain('<table class="stack bans">');
    expect(bans.listPage).toHaveBeenLastCalledWith({
      state: 'active',
      offset: 0,
      limit: 50,
    });
  });

  it('what a Moderator sees on the Banned page is unchanged', async () => {
    const { get } = await setup({ roles: [SERVER_ROLES.moderator] });
    const res = await get(TAB);
    const nav = /<nav class="pager choices"[\s\S]*?<\/nav>/.exec(res.text)?.[0];
    expect(words(nav ?? '')).toBe('Active (3) Lifted (0)');
    expect(words(res.text)).toContain(
      'Only the 1.5 Leadership Team can record, import, upload or lift a ban.',
    );
  });

  it.each([
    ['a member with no roles', []],
    ['a Guest Host', [SERVER_ROLES.guest_host]],
    ['an Event Organizer', [SERVER_ROLES.organizer]],
  ])(
    '%s cannot sign in, and the address is the sign-in redirect',
    async (_who, roles) => {
      const { get, bans, signedIn } = await setup({ roles });
      expect(signedIn).toBe(false);
      const res = await get(REF);
      const unknown = await get(`${TAB}?show=everything`);
      expect(res.status).toBe(302);
      expect(res.status).toBe(unknown.status);
      expect(res.headers.location).toMatch(/login/);
      expect(res.text).not.toContain('Sample');
      expect(bans.listPage).not.toHaveBeenCalled();
    },
  );

  it('signed out, the address is the sign-in redirect and reads nothing', async () => {
    const { req, bans } = await setup();
    const res = await req.get(`${REF}&q=alder`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/login/);
    // The name typed into the filter is not carried into the redirect.
    expect(String(res.headers.location)).not.toContain('alder');
    expect(bans.listPage).not.toHaveBeenCalled();
  });

  it('a failed Leadership check shows the ordinary Banned page, not the reference view', async () => {
    const bans = fakeBans({ active: threeBans() });
    const { req } = await makeApp({
      now: () => PAGE_NOW.getTime(),
      protectedRoutes: (r) =>
        registerAllProtectedRoutes(r, {
          organizer: fakeOrganizerDeps(),
          pages: fakePageDeps({
            isLeadership: vi.fn(async () => {
              throw new Error('Discord down');
            }),
            bans: async () => bans,
          }),
        }),
    });
    const { state, oauthCookie } = await startSignIn(req);
    const cb = await req
      .get(`/dashboard/auth/callback?state=${state}&code=c`)
      .set('Cookie', oauthCookie);
    const res = await req
      .get(REF)
      .set('Cookie', setCookie(cb, 'dash_sid') ?? '');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('data-banref');
    expect(res.text).toContain('<table class="stack bans">');
  });
});

describe('Reference view: the cards', () => {
  it('lists every active ban A to Z by name, in a real list', async () => {
    const { get } = await setup();
    const res = await get(REF);
    expect(res.text).toMatch(/<ul class="banref-grid" data-banref-list>/);
    expect(cards(res.text).map((c) => c.text)).toEqual([
      `${ALDER} #31 Ban date unknown`,
      `${BIRCH} #29 Banned 2026-09-18`,
      `SP No photo ${CEDAR} #27 Banned 2026-08-30`,
    ]);
  });

  it('sorts without regard to case or accents', () => {
    const rows = [
      banRow({ memberName: 'sample elm' }),
      banRow({ memberName: 'Sample Đào' }),
      banRow({ memberName: 'Sample Élan' }),
      banRow({ memberName: 'Sample Cedar' }),
    ];
    expect(banReferenceCards(rows).map((c) => c.name)).toEqual([
      'Sample Cedar',
      'Sample Đào',
      'Sample Élan',
      'sample elm',
    ]);
  });

  it('a photo is the gated photo route, lazy, with the name plus "photo" as its alt text', async () => {
    const { get } = await setup();
    const res = await get(REF);
    const [alder] = cards(res.text);
    expect(alder.inner).toMatch(
      /<img[^>]*src="\/dashboard\/bans\/31\/photo"[^>]*alt="Sample Alder Nguyen photo"[^>]*loading="lazy"/,
    );
    // No other image source anywhere in the view.
    const sources = [...res.text.matchAll(/<img[^>]*src="([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(
      sources.filter((s) => !/^\/dashboard\/bans\/\d+\/photo$/.test(s)),
    ).toEqual([]);
  });

  it('a ban with no photo is a tile with initials and "No photo", and no img', async () => {
    const { get } = await setup();
    const cedar = cards((await get(REF)).text)[2];
    expect(cedar.inner).not.toContain('<img');
    expect(cedar.inner).toMatch(
      /<span class="banref-nophoto"\s*><b aria-hidden="true">SP<\/b\s*><small>No photo<\/small><\/span\s*>/,
    );
    // The name is still there as text.
    expect(cedar.text).toContain(CEDAR);
  });

  it('a ban with no name shows its Meetup member number, as the Active list does', async () => {
    const { get } = await setup({
      rows: {
        active: [banRow({ id: 4, memberId: '100000004', memberName: '' })],
      },
    });
    const [card] = cards((await get(REF)).text);
    expect(card.text).toBe('1 No photo 100000004 #4 Banned 2026-09-15');
  });

  it('never shows lifted bans, notes, staff names or the ban forms', async () => {
    const { get, bans } = await setup({
      rows: {
        active: [banRow({ id: 2, memberName: ALDER, notes: 'private note' })],
        lifted: [
          banRow({
            id: 3,
            memberName: 'Sample Lifted Person',
            liftedAt: new Date('2026-09-20T17:00:00Z'),
          }),
        ],
      },
    });
    const res = await get(REF);
    expect(words(res.text)).toContain('Lifted (1)');
    expect(res.text).not.toContain('Sample Lifted Person');
    expect(res.text).not.toContain('private note');
    expect(card(res.text)).toContain('Reference view');
    expect(card(res.text)).not.toContain('name="_csrf"');
    expect(card(res.text)).not.toContain('method="post"');
    expect(
      bans.listPage.mock.calls.every(([options]) => options.state === 'active'),
    ).toBe(true);
  });

  it('says a person decides and the bot takes no action', async () => {
    const { get } = await setup();
    expect(words((await get(REF)).text)).toContain(
      'A person decides; the bot takes no action.',
    );
  });

  it('has no link to Meetup (the pending requests address is not set yet)', async () => {
    const { get } = await setup();
    const res = await get(REF);
    const main = card(res.text);
    expect(main).toContain('data-banref-list');
    expect(main).not.toMatch(/meetup\.com/i);
    expect(words(main)).not.toMatch(/pending requests on Meetup/i);
  });

  it('with no active bans, one plain line and no filter', async () => {
    const { get } = await setup({ rows: { active: [] } });
    const res = await get(REF);
    expect(res.status).toBe(200);
    expect(words(res.text)).toContain(
      'No active bans, so there is nobody to compare against.',
    );
    expect(card(res.text)).not.toContain('name="q"');
    expect(card(res.text)).not.toContain('data-banref-list');
  });

  it('a name with markup is escaped in the text, the alt text and the filter key', async () => {
    const evil = '"><img src=x onerror=alert(1)> Sample';
    const { get } = await setup({
      rows: { active: [banRow({ id: 9, memberName: evil, hasPhoto: true })] },
    });
    const res = await get(REF);
    expect(res.text).not.toContain('<img src=x');
    expect(res.text).not.toContain('onerror=alert(1)>');
    expect(res.text).toContain(
      '<bdi>&quot;&gt;&lt;img src=x onerror=alert(1)&gt; Sample</bdi>',
    );
  });

  it('a malformed ban row is the 503 page, not a 500', async () => {
    const { get } = await setup({
      rows: { active: [{ ...banRow(), id: 'x' } as unknown as BanRow] },
    });
    expect((await get(REF)).status).toBe(503);
  });

  it('a failing bans read is the 503 page', async () => {
    const { get, bans } = await setup();
    bans.countByState.mockRejectedValue(new Error('db down'));
    expect((await get(REF)).status).toBe(503);
  });
});

describe('Reference view: every active ban, up to a cap', () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      banRow({ memberName: `Sample Person ${String(i + 1).padStart(3, '0')}` }),
    );

  it('reads past the 50-row page: 120 bans are 120 cards', async () => {
    const { get } = await setup({ rows: { active: many(120) } });
    const res = await get(REF);
    expect(cards(res.text)).toHaveLength(120);
    expect(words(res.text)).toContain('120 banned accounts');
    expect(words(res.text)).not.toContain('Showing the');
    expect(res.text).not.toContain('aria-label="Pages"');
  });

  it(`over ${BAN_REFERENCE_MAX}, says which ones it shows`, async () => {
    const { get } = await setup({
      rows: { active: many(BAN_REFERENCE_MAX + 30) },
    });
    const res = await get(REF);
    expect(cards(res.text)).toHaveLength(BAN_REFERENCE_MAX);
    expect(words(res.text)).toContain(
      `Showing the ${BAN_REFERENCE_MAX} most recently recorded of ${BAN_REFERENCE_MAX + 30} active bans.`,
    );
  });

  it('a ban read twice across pages is one card', async () => {
    const rows = many(60);
    const { get, bans } = await setup({ rows: { active: rows } });
    // A ban recorded between the two page reads shifts every row by one.
    bans.listPage.mockImplementation(async ({ offset, limit }) =>
      rows.slice(Math.max(0, offset - 1), Math.max(0, offset - 1) + limit),
    );
    expect(cards((await get(REF)).text)).toHaveLength(60);
    const read = await Promise.all(
      bans.listPage.mock.results.map((r) => r.value as Promise<BanRow[]>),
    );
    expect(read.flat()).toHaveLength(61);
  });
});

describe('Reference view: filter by name', () => {
  it('is a GET form back to this view, with a capped search box and a button', async () => {
    const { get } = await setup();
    const res = await get(REF);
    const form = /<form[^>]*data-banref-filter[\s\S]*?<\/form>/.exec(
      res.text,
    )?.[0];
    expect(form).toMatch(/method="get"/);
    expect(form).toMatch(/action="\/dashboard\/bans"/);
    expect(form).toMatch(/<input type="hidden" name="show" value="reference"/);
    expect(form).toMatch(
      new RegExp(
        `<input[^>]*type="search"[^>]*name="q"[^>]*maxlength="${BAN_REFERENCE_QUERY_MAX}"`,
      ),
    );
    expect(words(form ?? '')).toContain('Filter by name');
    expect(form).toMatch(/<button type="submit"/);
    expect(form).not.toContain('_csrf');
  });

  it('counts the cards: "3 banned accounts", in a status line', async () => {
    const { get } = await setup();
    const res = await get(REF);
    expect(res.text).toMatch(
      /<span class="banref-count" role="status" data-banref-count\s*>\s*3 banned accounts\s*<\/span/,
    );
  });

  it('one ban is "1 banned account"', async () => {
    const { get } = await setup({ rows: { active: [banRow()] } });
    expect(words((await get(REF)).text)).toContain('1 banned account ');
  });

  it('?q= shows only the matching cards and counts "1 of 3"', async () => {
    const { get } = await setup();
    const res = await get(`${REF}&q=birch`);
    expect(shown(res.text).map((c) => c.text)).toEqual([
      `${BIRCH} #29 Banned 2026-09-18`,
    ]);
    expect(words(res.text)).toContain('1 of 3 banned accounts');
    expect(res.text).toMatch(/name="q"[^>]*value="birch"/);
  });

  it('matches without regard to case or accents, either way round', async () => {
    const { get } = await setup({
      rows: {
        active: [
          banRow({ memberName: 'Sample Élan Đào' }),
          banRow({ memberName: 'Sample Plain Dao' }),
          banRow({ memberName: 'Sample Other' }),
        ],
      },
    });
    const names = async (q: string) =>
      shown((await get(`${REF}&q=${encodeURIComponent(q)}`)).text).map((c) =>
        c.text.replace(/^.*No photo /, '').replace(/ #.*$/, ''),
      );
    expect(await names('ELAN')).toEqual(['Sample Élan Đào']);
    expect(await names('dao')).toEqual(['Sample Élan Đào', 'Sample Plain Dao']);
    expect(await names('ĐÀO')).toEqual(['Sample Élan Đào', 'Sample Plain Dao']);
    expect(await names('  plain   dao ')).toEqual(['Sample Plain Dao']);
  });

  it('no match: a plain line and "0 of 3"', async () => {
    const { get } = await setup();
    const res = await get(`${REF}&q=zzz`);
    expect(shown(res.text)).toEqual([]);
    expect(res.text).toMatch(
      /<p class="banref-none" data-banref-none\s*>\s*No banned account matches that name\./,
    );
    expect(words(res.text)).toContain('0 of 3 banned accounts');
  });

  it('with a match, the no-match line is there but hidden', async () => {
    const { get } = await setup();
    expect((await get(REF)).text).toMatch(
      /<p class="banref-none" data-banref-none hidden\s*>/,
    );
  });

  it('the typed value is escaped wherever it appears', async () => {
    const { get } = await setup();
    const q = '"><script>alert(1)</script>';
    const res = await get(`${REF}&q=${encodeURIComponent(q)}`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<script>alert(1)');
    expect(res.text).toContain(
      'value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"',
    );
  });

  it('a long value is cut to the cap; a repeated one is ignored', async () => {
    const { get } = await setup();
    const long = await get(`${REF}&q=${'a'.repeat(500)}`);
    expect(long.status).toBe(200);
    expect(long.text).toContain(
      `value="${'a'.repeat(BAN_REFERENCE_QUERY_MAX)}"`,
    );
    expect(long.text).not.toContain('a'.repeat(BAN_REFERENCE_QUERY_MAX + 1));

    const twice = await get(`${REF}&q=birch&q=cedar`);
    expect(twice.status).toBe(200);
    expect(shown(twice.text)).toHaveLength(3);
  });

  it('parseReferenceQuery: strings only, trimmed, spaces collapsed, capped', () => {
    expect(parseReferenceQuery(undefined)).toBe('');
    expect(parseReferenceQuery(['a', 'b'])).toBe('');
    expect(parseReferenceQuery({ a: 'b' })).toBe('');
    expect(parseReferenceQuery('  Sample\t  Alder ')).toBe('Sample Alder');
    expect(parseReferenceQuery('x'.repeat(200))).toHaveLength(
      BAN_REFERENCE_QUERY_MAX,
    );
    // Never half of a surrogate pair.
    const cut = parseReferenceQuery('😀'.repeat(BAN_REFERENCE_QUERY_MAX));
    expect(cut).toBe('😀'.repeat(BAN_REFERENCE_QUERY_MAX));
  });

  it('foldName: lower case, no accents, đ as d, single spaces', () => {
    expect(foldName('  Sample  ÉLAN Đào\u0301 ')).toBe('sample elan dao');
  });

  it('logs nothing: no name and no filter text reaches the console', async () => {
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    const { get } = await setup();
    await get(`${REF}&q=birch`);
    const logged = [...out.mock.calls, ...err.mock.calls]
      .map((c) => String(c[0]))
      .join('\n');
    expect(logged).not.toMatch(/Sample|birch/i);
  });
});

describe('Reference view: headers and script', () => {
  it('is no-store, like the rest of the Banned page', async () => {
    const { get } = await setup();
    const page = await get(TAB);
    const ref = await get(`${REF}&q=birch`);
    expect(ref.headers['cache-control']).toBe(page.headers['cache-control']);
    expect(ref.headers['cache-control']).toMatch(/no-store/);
  });

  it('the CSP header is unchanged, and the page has no inline handler or style', async () => {
    const { get } = await setup();
    const res = await get(REF);
    const nonce = /<script nonce="([^"]+)">/.exec(res.text)?.[1] ?? '';
    expect(nonce).not.toBe('');
    expect(res.headers['content-security-policy']).toBe(
      baseSecurityHeaders(nonce)['Content-Security-Policy'],
    );
    expect(card(res.text)).toContain('data-banref-list');
    expect(card(res.text)).not.toMatch(/\son[a-z]+=/);
    expect(card(res.text)).not.toMatch(/\sstyle=/);
    // Every script on the page carries the page nonce.
    expect(res.text.match(/<script(?! nonce=")/g)).toBeNull();
  });
});

describe('Reference view: layout rules in the stylesheet', () => {
  const rule = (selector: string) =>
    STYLE.value.split('}').find((r) => r.trim().startsWith(`${selector}{`)) ??
    '';

  it('two across by default, four across on a computer', () => {
    expect(rule('.banref-grid')).toContain(
      'grid-template-columns:repeat(2,minmax(0,1fr))',
    );
    expect(STYLE.value).toMatch(
      /@media \(min-width:1024px\)\{\.banref-grid\{grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/,
    );
  });

  it('a long name wraps instead of clipping or pushing the page sideways', () => {
    expect(rule('.banref-name')).toContain('overflow-wrap:anywhere');
    expect(rule('.banref-grid>li')).toContain('min-width:0');
    expect(STYLE.value).not.toMatch(/\.banref-name\{[^}]*(ellipsis|nowrap)/);
  });

  it('a card the filter hides is not displayed', () => {
    expect(STYLE.value).toContain('[hidden]{display:none!important}');
  });
});
