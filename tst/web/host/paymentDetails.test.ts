import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { html } from '../../../src/web/html.js';
import { hostPage } from '../../../src/web/host/hostPageKit.js';
import { registerFeeRoutes } from '../../../src/web/host/feeRoutes.js';
import { registerPayPage } from '../../../src/web/host/payRoutes.js';
import {
  MENU_PAUSE_MS,
  askPaymentDetails,
  registerPaymentDetails,
} from '../../../src/web/host/paymentDetails.js';
import {
  COHOST_ID,
  EVENT_ID,
  EVENT_START,
  HOST_ID,
  NOW,
  SAMPLE_HANDLES,
  SLUG,
  eventFacts,
  fakeFeeStore,
  fakeRsvps,
  sampleFee,
} from './feeFakes.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

const PAGE = '/payment-details';
const DELETE = `${PAGE}/delete`;
const ITEM = 'href="/host/payment-details">My payment details</a';
const DAY = 24 * 60 * 60 * 1000;
const STARTED = new Date(EVENT_START.getTime() + DAY);

const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: HOST_ID,
  discordUserId: DISCORD_USER.id,
  staffRoles: [],
};
const LEADER_HOST = {
  ...HOST,
  staffRoles: ['leadership'],
} as HostResolution;

const squash = (text: string) => text.replace(/\s+/g, ' ');
const down = async () => {
  throw new Error('down for sample-dee');
};

async function setup(
  options: {
    who?: HostResolution;
    on?: boolean | 'down';
    seed?: Parameters<typeof fakeFeeStore>[0];
    facts?: Parameters<typeof eventFacts>[0];
    now?: Date;
    signedOut?: boolean;
    banned?: () => boolean;
    clock?: () => number;
  } = {},
) {
  const fake = fakeFeeStore(options.seed);
  const flag = { on: options.on ?? true };
  const decide = vi.fn(async () => {
    if (flag.on === 'down') {
      throw new Error('flag down');
    }
    return flag.on;
  });
  const audit = vi.fn().mockResolvedValue(true);
  const now = () => options.now ?? NOW;
  const rsvps = fakeRsvps({ [EVENT_ID]: eventFacts(options.facts) });
  const features = {
    decide,
    enabled: async () => decide().catch(() => false),
  };
  const fees = async () => fake.store;
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? HOST),
    isBanned: vi.fn(async () => options.banned?.() ?? false),
    now: options.clock,
    audit,
    pages: (router) => {
      askPaymentDetails(router, { fees, features });
      // A page a member may open, for its menu.
      router.get('/path/guide', (_req, res) =>
        hostPage(res, { title: 'Sample page', body: html`<p>Sample</p>` }),
      );
      registerFeeRoutes(router, {
        fees,
        rsvps,
        names: async () => new Map(),
        features,
        audit,
        origin: 'https://sample.example',
        now,
      });
      registerPaymentDetails(router, { fees, features });
    },
    publicPages: (router, tools) =>
      registerPayPage(router, tools, {
        fees,
        rsvps,
        features,
        hostCannotSettle: async () => false,
        now: () => now().getTime(),
      }),
  });
  const sid = options.signedOut ? '' : await signInWithDiscord(req);
  const raw = [...cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken = '' } = JSON.parse(raw ?? '{}') as { csrfToken?: string };
  const get = (path: string) => req.get(`/host${path}`).set('Cookie', sid);
  const post = (path: string, body: Record<string, string>, csrf = true) =>
    req
      .post(`/host${path}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send(csrf ? { _csrf: csrfToken, ...body } : body);
  return { ...fake, req, get, post, flag, audit, decide };
}

const saved = { handles: { [HOST_ID]: SAMPLE_HANDLES } };
/** What the page sends when nothing on it was touched. */
const UNTOUCHED = {
  venmo: '@sample-dee',
  was_venmo: 'sample-dee',
  paypal: 'paypal.me/sampledee',
  was_paypal: 'sampledee',
  zelle: 'dee@sample.example',
  was_zelle: 'dee@sample.example',
  cashapp: '',
  was_cashapp: '',
};

describe('My payment details: the page', () => {
  it('shows what is saved, in the agreed words, with no event at all', async () => {
    const { get } = await setup({ seed: saved });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const text = squash(res.text);
    expect(text).toContain('<h1>My payment details</h1>');
    expect(text).toContain(
      'Where people pay you when your event has a fee. A change shows right away on the pay pages that use it.',
    );
    expect(text).toContain(
      'Empty a field to delete that one. A new one here is not added to a fee you already set, unless you ticked it there.',
    );
    expect(text).toContain(
      '<b>Who sees these:</b> only signed-in members going to your event, until 14 days after it. Never on a public page.',
    );
    expect(text).toContain('value="@sample-dee"');
    expect(text).toContain('value="paypal.me/sampledee"');
    expect(text).toContain('value="dee@sample.example"');
    expect(text).toMatch(/<button type="submit">Save<\/button>/);
    expect(text).toMatch(
      /href="\/host\/payment-details\/delete"\s*>Delete all</,
    );
    expect(text).not.toContain('dumpling');
    // "You are here", in the account menu.
    expect(text).toMatch(
      /href="\/host\/payment-details" aria-current="page"\s*>My payment details</,
    );
  });

  it('a host with nothing saved gets empty fields and nothing to delete', async () => {
    const { get } = await setup();
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Delete all');
    expect((await get(DELETE)).status).toBe(303);
  });

  it('never shows or changes another host', async () => {
    const { get, post, handles, store } = await setup({
      seed: { handles: { [COHOST_ID]: SAMPLE_HANDLES } },
    });
    const { text } = await get(`${PAGE}?host=${COHOST_ID}&member=${COHOST_ID}`);
    expect(text).not.toContain('sample-dee');
    await post(PAGE, { venmo: 'sample-own', was_venmo: '', host: COHOST_ID });
    await post(DELETE, { host: COHOST_ID });
    expect(handles.get(COHOST_ID)).toEqual(SAMPLE_HANDLES);
    const asked = [
      ...store.handlesOf.mock.calls,
      ...store.changeHandles.mock.calls,
      ...store.deleteHandles.mock.calls,
    ].map(([id]) => id);
    expect(new Set(asked)).toEqual(new Set([HOST_ID]));
  });
});

describe('saving', () => {
  it('a correction is saved at once and the pay page uses it, after the start too', async () => {
    const { get, post, handles, audit } = await setup({
      now: STARTED,
      seed: { ...saved, fees: [sampleFee()] },
    });
    const res = await post(PAGE, { ...UNTOUCHED, venmo: '@sample-fixed' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/host/payment-details?done=saved');
    expect(handles.get(HOST_ID)).toEqual({
      ...SAMPLE_HANDLES,
      venmo: 'sample-fixed',
    });
    expect(squash((await get(`${PAGE}?done=saved`)).text)).toContain('Saved.');
    // The host's own look at the pay page reads the same details.
    expect((await get(`/pay/${SLUG}`)).text).toContain('sample-fixed');
    expect(JSON.stringify(audit.mock.calls)).not.toContain('sample-fixed');
  });

  it('a new one is not added to a fee that did not tick it, and comes back to one that did', async () => {
    const { get, post } = await setup({
      seed: {
        handles: { [HOST_ID]: { venmo: 'sample-dee' } },
        fees: [sampleFee({ methods: ['venmo', 'zelle'] })],
      },
    });
    await post(PAGE, {
      paypal: 'samplenew',
      was_paypal: '',
      zelle: 'new@sample.example',
      was_zelle: '',
    });
    const { text } = await get(`/pay/${SLUG}?app=zelle`);
    expect(text).not.toContain('samplenew');
    expect(text).toContain('new@sample.example');
  });

  it('the same checks as the fee page: nothing is saved, and the words stay', async () => {
    const { post, store } = await setup({ seed: saved });
    const res = await post(PAGE, {
      ...UNTOUCHED,
      venmo: 'x"><script>',
      zelle: 'not an email',
      paypal: 'p'.repeat(5000),
    });
    expect(res.status).toBe(422);
    const text = squash(res.text);
    expect(text).toContain('That does not look like a Venmo name.');
    expect(text).toContain(
      'That does not look like a Zelle email or US phone number.',
    );
    expect(text).toContain('Nothing was saved yet.');
    expect(text).toContain('value="not an email"');
    expect(text).not.toContain('x"><script>');
    expect(text).not.toContain('p'.repeat(201));
    expect(store.changeHandles).not.toHaveBeenCalled();
    const huge = await post(PAGE, { ...UNTOUCHED, venmo: 'v'.repeat(40_000) });
    expect(huge.status).toBe(400);
  });

  it('a field that was not sent is left alone', async () => {
    const { post, handles } = await setup({ seed: saved });
    expect((await post(PAGE, {})).status).toBe(303);
    expect(handles.get(HOST_ID)).toEqual(SAMPLE_HANDLES);
  });

  it('without the token, or from another site, nothing changes', async () => {
    const { post, handles } = await setup({ seed: saved });
    const body = { ...UNTOUCHED, venmo: 'sample-evil' };
    expect((await post(PAGE, body, false)).status).toBe(403);
    expect((await post(DELETE, {}, false)).status).toBe(403);
    expect(
      (await post(PAGE, body).set('Origin', 'https://evil.example')).status,
    ).toBe(403);
    expect(handles.get(HOST_ID)).toEqual(SAMPLE_HANDLES);
  });
});

describe('deleting asks once', () => {
  it('an emptied field: asked first, then only that one goes', async () => {
    const { get, post, handles, trail } = await setup({
      seed: { ...saved, fees: [sampleFee({ methods: ['venmo'] })] },
    });
    const body = { ...UNTOUCHED, venmo: ' ', paypal: 'samplenew' };
    const ask = await post(PAGE, body);
    expect(ask.status).toBe(200);
    const text = squash(ask.text);
    expect(text).toContain('Delete your Venmo?');
    expect(text).toContain('Nothing is saved yet.');
    expect(text).toContain(
      'Pay pages that use it stop showing it. A pay page with no other way to pay says that you have not added one yet.',
    );
    expect(text).toContain(
      'If you pasted it into an event description on Meetup, change that too.',
    );
    expect(handles.get(HOST_ID)).toEqual(SAMPLE_HANDLES);
    // Exactly what the page's own form sends.
    const again = Object.fromEntries(
      [
        ...ask.text
          .slice(ask.text.indexOf('<main'))
          .matchAll(/name="([a-z_]+)"\s+value="([^"]*)"/g),
      ].map((m) => [m[1], m[2]]),
    );
    const res = await post(PAGE, again);
    expect(res.headers.location).toBe('/host/payment-details?done=saved');
    expect(handles.get(HOST_ID)).toEqual({
      paypal: 'samplenew',
      zelle: 'dee@sample.example',
    });
    expect(trail.map((t) => t.action)).toEqual(['handles_delete']);
    // And the sentence is what the pay page really says.
    expect(squash((await get(`/pay/${SLUG}`)).text)).toContain(
      'has not added a way to pay yet',
    );
  });

  it('a yes for one is not a yes for another', async () => {
    const { post, handles } = await setup({ seed: saved });
    const res = await post(PAGE, {
      ...UNTOUCHED,
      venmo: '',
      zelle: '',
      sure: 'venmo',
    });
    expect(squash(res.text)).toContain('Delete your Venmo and Zelle?');
    expect(handles.get(HOST_ID)).toEqual(SAMPLE_HANDLES);
  });

  it('Delete all: a page that asks, then all go, and a second press is calm', async () => {
    const { get, post, handles } = await setup({ seed: saved });
    const ask = await get(DELETE);
    const text = squash(ask.text);
    expect(ask.status).toBe(200);
    expect(text).toContain('Delete all your payment details?');
    expect(text).toContain('@sample-dee');
    expect(text).toContain(
      'Pay pages that use these will then say that you have not added a way to pay yet.',
    );
    expect(handles.has(HOST_ID)).toBe(true);
    for (let i = 0; i < 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await post(DELETE, {});
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe('/host/payment-details?done=deleted');
    }
    expect(handles.has(HOST_ID)).toBe(false);
    expect((await get(`${PAGE}?done=deleted`)).text).toContain(
      'Your payment details are deleted.',
    );
  });

  it('"deleted" is said only while nothing is saved, also from an old address', async () => {
    const { get } = await setup({ seed: saved });
    expect((await get(`${PAGE}?done=deleted`)).text).not.toContain(
      'are deleted',
    );
  });
});

describe('two tabs', () => {
  it('an old tab changes only what was changed in it', async () => {
    const { post, handles } = await setup({ seed: saved });
    await post(PAGE, { ...UNTOUCHED, venmo: 'sample-newer' });
    await post(PAGE, { ...UNTOUCHED, cashapp: '$sampledee' });
    expect(handles.get(HOST_ID)).toEqual({
      ...SAMPLE_HANDLES,
      venmo: 'sample-newer',
      cashapp: 'sampledee',
    });
  });

  it('the same field in both: the second is told, and sees what is saved', async () => {
    const { post, handles } = await setup({ seed: saved });
    await post(PAGE, { ...UNTOUCHED, venmo: 'sample-newer' });
    for (const venmo of ['sample-older', '']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await post(PAGE, { ...UNTOUCHED, venmo });
      expect(res.status).toBe(409);
      expect(squash(res.text)).toContain(
        'Your details changed after you opened this page. Nothing was saved. This is how they are now.',
      );
      expect(res.text).toContain('value="@sample-newer"');
    }
    expect(handles.get(HOST_ID)?.venmo).toBe('sample-newer');
  });

  it('an old tab does not bring back what was deleted', async () => {
    const { post, handles } = await setup({ seed: saved });
    await post(DELETE, {});
    await post(PAGE, UNTOUCHED);
    expect(handles.has(HOST_ID)).toBe(false);
  });

  it('changed between the check and the save: told as well', async () => {
    const { post, store } = await setup({ seed: saved });
    store.changeHandles.mockResolvedValueOnce('changed');
    const res = await post(PAGE, { ...UNTOUCHED, venmo: 'sample-newer' });
    expect(res.status).toBe(409);
  });
});

describe('a fee page opened before a change here', () => {
  const FEE = {
    event: EVENT_ID,
    amount: '20',
    covers: 'Hot pot and drinks',
    payBy: '2',
    refund: 'until-pay-by',
    venmo_on: 'on',
    venmo: '@sample-dee',
    was_venmo: 'sample-dee',
    paypal: '',
    was_paypal: '',
    zelle: '',
    was_zelle: '',
    cashapp: '',
    was_cashapp: '',
  };
  const only = { handles: { [HOST_ID]: { venmo: 'sample-dee' } } };
  const CHANGED =
    'Your payment details changed after you opened this page. Nothing was saved, not the fee either. ' +
    'The ones marked below show what is saved now. Check them, then save again.';

  it('the fee form carries what it showed', async () => {
    const { get } = await setup({ seed: only });
    const text = squash((await get(`/fee?event=${EVENT_ID}`)).text);
    expect(text).toContain('name="was_venmo" value="sample-dee"');
    expect(text).toContain('name="was_paypal" value=""');
  });

  it('Delete all, then Save there: the detail stays deleted and no fee is set', async () => {
    const { post, handles, fees, audit } = await setup({ seed: only });
    await post(DELETE, {});
    const res = await post('/fee', FEE);
    expect(res.status).toBe(409);
    const text = squash(res.text);
    expect(text).toContain(CHANGED);
    expect(text).toContain('It is deleted now. Type it again, or untick it.');
    expect(text).toContain('name="venmo" value=""');
    expect(text).toContain('name="was_venmo" value=""');
    // The rest of what they typed is kept.
    expect(text).toContain('name="amount" value="20"');
    expect(text).not.toContain('sample-dee');
    expect(handles.has(HOST_ID)).toBe(false);
    expect(fees.size).toBe(0);
    expect(JSON.stringify(audit.mock.calls)).not.toContain('Event fee');
    // Typed again on the page they got: now it is their choice.
    expect((await post('/fee', { ...FEE, was_venmo: '' })).status).toBe(303);
    expect(handles.get(HOST_ID)).toEqual({ venmo: 'sample-dee' });
  });

  it('a correction, then Save there: the correction stays, and the fee as it was', async () => {
    const { post, handles, fees } = await setup({
      seed: { ...only, fees: [sampleFee({ methods: ['venmo'] })] },
    });
    await post(PAGE, { venmo: 'sample-right', was_venmo: 'sample-dee' });
    const res = await post('/fee', FEE);
    expect(res.status).toBe(409);
    expect(squash(res.text)).toContain(CHANGED);
    expect(squash(res.text)).toContain('This is what is saved now.');
    expect(res.text).toContain('value="@sample-right"');
    expect(handles.get(HOST_ID)).toEqual({ venmo: 'sample-right' });
    expect(fees.get('1')?.amountCents).toBe(1500);
    // Saved from the page they got.
    const again = await post('/fee', {
      ...FEE,
      venmo: '@sample-right',
      was_venmo: 'sample-right',
    });
    expect(again.status).toBe(303);
    expect(fees.get('1')?.amountCents).toBe(2000);
  });

  it('a mistake elsewhere on the form does not make an old page a new one', async () => {
    const { post } = await setup({ seed: only });
    await post(DELETE, {});
    const res = await post('/fee', { ...FEE, amount: 'x' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('name="was_venmo" value="sample-dee"');
  });

  it('unticked: it writes nothing there, so the fee is saved', async () => {
    const { post, handles } = await setup({ seed: only });
    await post(DELETE, {});
    const { venmo_on: _on, ...rest } = FEE;
    const res = await post('/fee', {
      ...rest,
      zelle_on: 'on',
      zelle: 'dee@sample.example',
    });
    expect(res.status).toBe(303);
    expect(handles.get(HOST_ID)).toEqual({ zelle: 'dee@sample.example' });
  });

  it('the first fee, with nothing saved, and the same press twice', async () => {
    const { post, handles } = await setup();
    const first = { ...FEE, was_venmo: '' };
    expect((await post('/fee', first)).status).toBe(303);
    expect((await post('/fee', first)).status).toBe(303);
    expect(handles.get(HOST_ID)).toEqual({ venmo: 'sample-dee' });
  });

  it('a form without the hidden values: fine when it changes no detail, else refused', async () => {
    const { was_venmo: _was, ...old } = FEE;
    const { post, handles, fees } = await setup({ seed: only });
    const res = await post('/fee', { ...old, venmo: 'sample-older' });
    expect(res.status).toBe(409);
    expect(squash(res.text)).toContain(
      'This page was opened before a change to the site. Nothing was saved, not the fee either. ' +
        'The ones marked below show what is saved now. Check them, then save again.',
    );
    expect(handles.get(HOST_ID)).toEqual({ venmo: 'sample-dee' });
    expect(fees.size).toBe(0);
    expect((await post('/fee', old)).status).toBe(303);
    await post(DELETE, {});
    expect((await post('/fee', old)).status).toBe(409);
    expect(handles.has(HOST_ID)).toBe(false);
    // Still not known after a mistake elsewhere on the form.
    const wrong = await post('/fee', { ...old, amount: 'x' });
    expect(wrong.text).not.toContain('was_venmo');
  });
});

describe('who gets it', () => {
  it.each([
    ['a host', HOST],
    ['leadership who hosts', LEADER_HOST],
  ])('%s: the menu item and the page', async (_who, who) => {
    const { get } = await setup({ who });
    expect((await get(PAGE)).status).toBe(200);
    const fee = await get(`/fee?event=${EVENT_ID}`);
    expect(squash(fee.text)).toContain(ITEM);
  });

  it('a member, also one hosting for the first time: no', async () => {
    const { get, post, store } = await setup({ who: MEMBER });
    expect((await get(PAGE)).status).toBe(403);
    expect((await get(DELETE)).status).toBe(403);
    expect(
      (await post(PAGE, { venmo: 'sample-dee', was_venmo: '' })).status,
    ).toBe(403);
    expect(store.changeHandles).not.toHaveBeenCalled();
  });

  it('a member with nothing saved gets no menu item', async () => {
    for (const seed of [undefined, saved]) {
      // eslint-disable-next-line no-await-in-loop
      const { get, store } = await setup({ who: MEMBER, seed });
      // Any page of the site that a member may open has the menu.
      // eslint-disable-next-line no-await-in-loop
      const { text } = await get('/path/guide');
      expect(squash(text).includes(ITEM)).toBe(seed === saved);
      expect(store.handlesOf).toHaveBeenCalledWith(HOST_ID, {
        timeoutMs: 500,
      });
    }
  });

  it('a member who still has details saved: the item, and all of the page', async () => {
    const { get, post, handles } = await setup({ who: MEMBER, seed: saved });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    expect(squash(res.text)).toContain('My payment details</a');
    await post(PAGE, { ...UNTOUCHED, venmo: 'sample-newer' });
    expect(handles.get(HOST_ID)?.venmo).toBe('sample-newer');
    await post(DELETE, {});
    expect(handles.has(HOST_ID)).toBe(false);
    // Nothing is left for them here but the word that it is done.
    expect((await get(`${PAGE}?done=deleted`)).status).toBe(200);
    expect((await get(PAGE)).status).toBe(403);
  });

  it('signed out: to sign-in and back, and nothing is read', async () => {
    const { req, store } = await setup({ signedOut: true, seed: saved });
    const res = await req.get(`/host${PAGE}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      '/host/login?next=%2Fhost%2Fpayment-details',
    );
    expect((await req.post(`/host${DELETE}`)).status).toBe(403);
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(store.deleteHandles).not.toHaveBeenCalled();
  });

  it('banned: out, and nothing is read or changed', async () => {
    let banned = false;
    let at = Date.now();
    const { get, post, store } = await setup({
      seed: saved,
      banned: () => banned,
      clock: () => at,
    });
    banned = true;
    at += 2 * 60_000;
    store.handlesOf.mockClear();
    expect((await get(PAGE)).status).toBe(403);
    expect((await post(DELETE, {})).status).toBe(403);
    expect(store.handlesOf).not.toHaveBeenCalled();
    expect(store.deleteHandles).not.toHaveBeenCalled();
  });

  it('someone who signed in from a pay link only: no', async () => {
    const fake = fakeFeeStore(saved);
    const { req, cache } = await makeHostApp({
      resolve: vi
        .fn()
        .mockResolvedValue({ kind: 'refused', reason: 'not-linked' }),
      attendees: async () => true,
      pages: (router) => {
        const fees = async () => fake.store;
        // Off, so anyone else would be looked up for the menu.
        askPaymentDetails(router, {
          fees,
          features: { decide: async () => false },
        });
        registerPaymentDetails(router, {
          fees,
          features: { decide: async () => true },
        });
        // The one kind of address behind the gate that is open to them.
        router.post('/pay/said', (_req, res) => {
          res.sendStatus(204);
        });
      },
    });
    const start = await req.get(
      `/host/auth/meetup/start?next=${encodeURIComponent(`/host/pay/${SLUG}`)}`,
    );
    const state = locationOf(start).searchParams.get('state') ?? '';
    const cookies = ['host_oauth_meetup', 'host_next'].map((name) =>
      setCookie(start, name),
    );
    const done = await req
      .get(`/host/auth/meetup/complete?state=${state}&code=m`)
      .set('Cookie', cookies.join('; '));
    const sid = setCookie(done, 'host_sid') ?? '';
    expect(sid).not.toBe('');
    const res = await req.get(`/host${PAGE}`).set('Cookie', sid);
    expect(res.status).toBe(403);
    const own = await req.get('/host/attendee').set('Cookie', sid);
    expect(own.status).toBe(200);
    const raw = [...cache.values.entries()].find(([key]) =>
      key.startsWith('host-session-'),
    )?.[1];
    const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
    const said = await req
      .post('/host/pay/said')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrfToken, slug: SLUG });
    expect(said.status).toBe(204);
    expect(fake.store.handlesOf).not.toHaveBeenCalled();
  });
});

describe('with the switch Off for them', () => {
  it('nothing saved: the address does not exist and no menu item', async () => {
    const { get, post } = await setup({ on: false });
    expect((await get(PAGE)).status).toBe(404);
    expect((await post(PAGE, { venmo: 'sample-dee' })).status).toBe(404);
  });

  it('something saved: nothing to add, and they can still delete', async () => {
    const { get, post, handles, store } = await setup({
      on: false,
      seed: saved,
    });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain(
      'Event fees are off for you right now, so you can only delete these.',
    );
    expect(text).toContain('@sample-dee');
    expect(text).toContain('Delete all');
    expect(text).not.toContain('type="text"');
    const save = await post(PAGE, { ...UNTOUCHED, venmo: 'sample-newer' });
    expect(save.status).toBe(403);
    expect(squash(save.text)).toContain('Nothing was saved.');
    expect(store.changeHandles).not.toHaveBeenCalled();
    expect((await get(DELETE)).status).toBe(200);
    expect((await post(DELETE, {})).headers.location).toBe(
      '/host/payment-details?done=deleted',
    );
    expect(handles.has(HOST_ID)).toBe(false);
    expect((await get(`${PAGE}?done=deleted`)).status).toBe(200);
  });

  it.each([
    ['a host', HOST],
    ['a member who hosted before', MEMBER],
  ])(
    '%s: the menu item on any page while something is saved, and only then',
    async (_who, who) => {
      const { get, post, handles } = await setup({
        who,
        on: false,
        seed: saved,
      });
      const has = async (path = '/path/guide') =>
        squash((await get(path)).text).includes(ITEM);
      expect(await has()).toBe(true);
      await post(DELETE, {});
      expect(await has()).toBe(false);
      expect(await has(`${PAGE}?done=deleted`)).toBe(false);
      // Another host's details are no reason.
      handles.set(COHOST_ID, SAMPLE_HANDLES);
      expect(await has()).toBe(false);
    },
  );

  it('the menu asks the store once a page, and not for a photo', async () => {
    const { get, store } = await setup({ on: false, seed: saved });
    await get('/path/guide');
    // Under the page's own second, and the database keeps to it.
    expect(store.handlesOf.mock.calls).toEqual([[HOST_ID, { timeoutMs: 500 }]]);
    await get('/path/guide').set('Sec-Fetch-Dest', 'image');
    expect(store.handlesOf).toHaveBeenCalledTimes(1);
  });

  it('a host with the switch on is not looked up for the menu', async () => {
    const { get, store } = await setup({ seed: saved });
    expect(squash((await get('/path/guide')).text)).toContain(ITEM);
    expect(store.handlesOf).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', down],
    ['never answers', () => new Promise<never>(() => {})],
  ])(
    'a store that %s: the page comes in time, without the item',
    async (_how, read) => {
      const { get, store } = await setup({ on: false, seed: saved });
      store.handlesOf.mockImplementationOnce(read);
      const from = Date.now();
      const res = await get('/path/guide');
      expect(Date.now() - from).toBeLessThan(2000);
      expect(res.status).toBe(200);
      expect(squash(res.text)).not.toContain(ITEM);
    },
  );

  it('many pages at once read one after another, and each gets its answer', async () => {
    const { get, store, handles } = await setup({ on: false, seed: saved });
    let open = 0;
    let most = 0;
    store.handlesOf.mockImplementation(async (id: string) => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      open -= 1;
      return { ...handles.get(id) };
    });
    const pages = await Promise.all(
      Array.from({ length: 8 }, () => get('/path/guide')),
    );
    expect(pages.every(({ text }) => squash(text).includes(ITEM))).toBe(true);
    expect(store.handlesOf).toHaveBeenCalledTimes(8);
    expect(most).toBe(1);
  });

  it('after a read that failed, no page asks again for a while', async () => {
    const { get, store } = await setup({ on: false, seed: saved });
    store.handlesOf.mockImplementationOnce(down);
    const pages = await Promise.all(
      Array.from({ length: 5 }, () => get('/path/guide')),
    );
    expect(pages.map(({ status }) => status)).toEqual([
      200, 200, 200, 200, 200,
    ]);
    expect(store.handlesOf).toHaveBeenCalledTimes(1);
    const later = Date.now() + MENU_PAUSE_MS;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => later);
    try {
      expect(squash((await get('/path/guide')).text)).toContain(ITEM);
    } finally {
      clock.mockRestore();
    }
    expect(store.handlesOf).toHaveBeenCalledTimes(2);
  });

  it('an id that is not a Meetup number does not stop the next page from asking', async () => {
    const { get, store } = await setup({ on: false, seed: saved });
    store.handlesOf.mockImplementationOnce(async () => {
      throw new RangeError('not a Meetup member id');
    });
    expect(squash((await get('/path/guide')).text)).not.toContain(ITEM);
    expect(squash((await get('/path/guide')).text)).toContain(ITEM);
  });

  it("a turn that comes after the page's second is up does not read", async () => {
    const { get, store } = await setup({ on: false, seed: saved });
    let answer: (() => void) | undefined;
    store.handlesOf.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(SAMPLE_HANDLES);
        }),
    );
    const pages = await Promise.all([get('/path/guide'), get('/path/guide')]);
    expect(pages.map(({ status }) => status)).toEqual([200, 200]);
    // Both pages are out; only now does the second one's turn come.
    answer?.();
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(store.handlesOf).toHaveBeenCalledTimes(1);
    expect(squash((await get('/path/guide')).text)).toContain(ITEM);
  });

  it('a switch that cannot be read: no item, and the page opens to delete', async () => {
    const { get, post, handles } = await setup({ on: 'down', seed: saved });
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    const text = squash(res.text);
    expect(text).toContain(
      'We cannot tell right now if event fees are on for you, so you can only delete these.',
    );
    expect(text).toContain('@sample-dee');
    expect(text).not.toContain('type="text"');
    expect(text).not.toContain(ITEM);
    expect((await post(PAGE, UNTOUCHED)).status).toBe(503);
    expect((await post(DELETE, {})).status).toBe(303);
    expect(handles.has(HOST_ID)).toBe(false);
    const done = await get(`${PAGE}?done=deleted`);
    expect(done.status).toBe(200);
    expect(done.text).toContain('Your payment details are deleted.');
  });
});

describe('a switch that cannot be read, and nothing saved', () => {
  it('try again', async () => {
    const { get } = await setup({ on: 'down' });
    expect((await get(PAGE)).status).toBe(503);
  });
});

describe('the ways in', () => {
  const link = 'Change or delete my payment details';

  it.each([
    ['started', { now: STARTED }],
    ['past, two weeks on', { now: new Date(EVENT_START.getTime() + 20 * DAY) }],
    ['cancelled', { facts: { cancelled: true } }],
  ])('the closed fee page of an event that is %s', async (_what, over) => {
    const { get } = await setup({
      ...over,
      seed: { ...saved, fees: [sampleFee()] },
    });
    const { text } = await get(`/fee?event=${EVENT_ID}`);
    expect(text).toContain(link);
    expect((await get(`/fee/paid?event=${EVENT_ID}`)).text).toContain(link);
  });

  it('a co-host sees no such link on a fee that is not theirs', async () => {
    const { get } = await setup({
      seed: {
        handles: { [COHOST_ID]: SAMPLE_HANDLES },
        fees: [sampleFee({ hostMemberId: COHOST_ID })],
      },
    });
    const { text } = await get(`/fee?event=${EVENT_ID}`);
    expect(text).not.toContain(link);
    expect(text).not.toContain('sample-dee');
  });

  it('the open fee page says what emptying a field there does, and where to delete', async () => {
    const { get } = await setup({ seed: saved });
    const text = squash((await get(`/fee?event=${EVENT_ID}`)).text);
    expect(text).toContain(
      'Unticking one, or clearing its field, does not delete what is saved. To change or delete what is saved, open',
    );
    expect(text).toMatch(
      /href="\/host\/payment-details"\s*>My payment details</,
    );
  });
});

describe('when the store is down', () => {
  it('says so, saves nothing and logs no detail', async () => {
    const { get, post, store } = await setup({ seed: saved });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    store.handlesOf.mockImplementation(down);
    store.deleteHandles.mockImplementation(down);
    expect((await get(PAGE)).status).toBe(503);
    expect((await get(DELETE)).status).toBe(503);
    expect((await post(PAGE, UNTOUCHED)).status).toBe(503);
    expect((await post(DELETE, {})).status).toBe(503);
    expect(JSON.stringify(log.mock.calls)).not.toContain('sample-dee');
    log.mockRestore();
  });
});
