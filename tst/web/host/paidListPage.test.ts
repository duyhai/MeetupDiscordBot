import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import {
  EventNotFoundError,
  EventRsvpFacts,
} from '../../../src/lib/fees/rsvpRead.js';
import {
  FeeRouteDeps,
  registerFeeRoutes,
} from '../../../src/web/host/feeRoutes.js';
import {
  PAID_OFFLINE,
  TICK_STALE,
  shortWhen,
} from '../../../src/web/host/paidListPage.js';
import {
  COHOST_ID,
  EVENT_ID,
  HOST_ID,
  SAMPLE_HANDLES,
  SLUG,
  fakeFeeStore,
  fakeRsvps,
  sampleFee,
} from './feeFakes.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';
import { LIST_NOW, PAID_EVENT, PAID_PAYMENTS } from './paidListWorld.js';

afterEach(closeServers);

const PAGE = `/fee/paid?event=${EVENT_ID}`;
const squash = (text: string) => text.replace(/\s+/g, ' ');
/** Words only, as a person reads them. */
const words = (markup: string) =>
  squash(markup.replace(/<svg.*?<\/svg>/gs, '').replace(/<[^>]*>/g, ' '));

async function setup(
  options: {
    who?: HostResolution;
    enabled?: boolean;
    fee?: Parameters<typeof sampleFee>[0] | null;
    event?: EventRsvpFacts;
    rsvps?: FeeRouteDeps['rsvps'];
    names?: FeeRouteDeps['names'];
    now?: Date;
  } = {},
) {
  const fake = fakeFeeStore({
    fees: options.fee === null ? [] : [sampleFee(options.fee)],
    handles: { [HOST_ID]: SAMPLE_HANDLES },
    payments: PAID_PAYMENTS,
  });
  const names =
    options.names ?? vi.fn(async () => new Map([['6012', 'Sample Pat']]));
  const deps: FeeRouteDeps = {
    fees: async () => fake.store,
    rsvps:
      options.rsvps ?? fakeRsvps({ [EVENT_ID]: options.event ?? PAID_EVENT }),
    names,
    features: { enabled: vi.fn(async () => options.enabled ?? true) },
    audit: vi.fn().mockResolvedValue(true),
    origin: 'https://sample.example',
    now: () => options.now ?? LIST_NOW,
  };
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? HOST),
    pages: (router) => registerFeeRoutes(router, deps),
  });
  const sid = await signInWithDiscord(req);
  const raw = [...cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
  const get = (path = PAGE) => req.get(`/host${path}`).set('Cookie', sid);
  const tick = (
    member: string,
    action: string,
    expected: string,
    over: { json?: boolean; csrf?: boolean; event?: string } = {},
  ) =>
    req
      .post('/host/fee/paid/tick')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .set('Accept', over.json ? 'application/json' : 'text/html')
      .type('form')
      .send({
        ...(over.csrf === false ? {} : { _csrf: csrfToken }),
        event: over.event ?? EVENT_ID,
        member,
        action,
        expect: expected,
      });
  const stateOf = (id: string) =>
    fake.payments.find((p) => p.meetupMemberId === id)?.state;
  return { ...fake, get, tick, stateOf, names, deps };
}

/** The redrawn list in a JSON answer. */
const listIn = (res: { body: unknown }) => (res.body as { list: string }).list;

/** One person's row, from its opening tag to its end. */
const rowIn = (text: string, id: string) =>
  text.split(`data-pl-row="${id}"`)[1]?.split('</li>')[0] ?? '';

describe('who reaches the paid list', () => {
  it('404 without the flag, for the page and a press', async () => {
    const { get, tick, store } = await setup({ enabled: false });
    expect((await get()).status).toBe(404);
    expect((await tick('6010', 'confirm', 'says_paid')).status).toBe(404);
    expect(store.paymentsOf).not.toHaveBeenCalled();
    expect(store.tick).not.toHaveBeenCalled();
  });

  it('404 for a co-host, whose fee it is not, and their press changes nothing', async () => {
    const { get, tick, store, stateOf } = await setup({
      fee: { hostMemberId: COHOST_ID },
    });
    const res = await get();
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('Sample Ivy');
    expect((await tick('6010', 'confirm', 'says_paid')).status).toBe(404);
    expect(store.tick).not.toHaveBeenCalled();
    expect(stateOf('6010')).toBe('says_paid');
  });

  it('404 for someone who no longer hosts the event, no fee, or no such event', async () => {
    const other = {
      ...PAID_EVENT,
      hosts: [{ meetupMemberId: COHOST_ID, name: 'Sample Kit' }],
    };
    for (const options of [
      { event: other },
      { fee: null },
      { rsvps: vi.fn().mockRejectedValue(new EventNotFoundError()) },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const { get, tick } = await setup(options);
      // eslint-disable-next-line no-await-in-loop
      expect((await get()).status).toBe(404);
      // eslint-disable-next-line no-await-in-loop
      expect((await tick('6010', 'confirm', 'says_paid')).status).toBe(404);
    }
  });

  it('403 for a member who hosts nothing', async () => {
    const { get } = await setup({
      who: {
        kind: 'member',
        meetupMemberId: HOST_ID,
        discordUserId: DISCORD_USER.id,
        staffRoles: [],
      },
    });
    expect((await get()).status).toBe(403);
  });
});

describe('the paid list', () => {
  it('shows the five groups in order, with their counts, and the totals', async () => {
    const { get } = await setup();
    const res = await get();
    expect(res.status).toBe(200);
    const text = words(res.text);
    const at = [
      'Say they paid 2',
      'Not paid yet · 3',
      'Paid · 7',
      'Paid, no longer going · 1',
      'Waitlist · 2',
    ].map((heading) => text.indexOf(heading));
    expect(at.every((index) => index > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(text).toContain('7 of 12 people paid');
    expect(text).toContain('$120 of $195 expected');
    expect(text).toContain('Fri, Dec 11 · $15 each');
  });

  it('each row reads as approved: name, pill, short detail, code, one button', async () => {
    const { text } = await (await setup()).get();
    const reads = (id: string) =>
      words(rowIn(text, id)).replace('>', '').trim();
    expect(reads('6010')).toBe(
      'Sample Ivy Says paid $15 · Venmo · 3h ago R5KM Confirm',
    );
    expect(reads('6011')).toBe(
      'Sample Jo Says paid $15 · Zelle · yesterday D4XQ Confirm',
    );
    expect(reads('6020')).toBe(
      'Sample Kit Not paid $15 · opened the page M7WG Mark paid',
    );
    expect(reads('6021')).toBe('Sample Lee Not opened yet $15 Mark paid');
    expect(reads('6001')).toBe('Sample Abe Paid $15 · Venmo · Dec 4 T4MX Undo');
    expect(reads('6005')).toBe(
      'Sample Fay +1 Paid $30 · Venmo · Dec 6 P8LC Undo',
    );
    expect(reads('6006')).toBe('Sample Gus Paid $15 · Cash · Dec 6 Y2FB Undo');
    expect(reads('6012')).toBe(
      'Sample Pat Paid, not going $15 · Venmo · Dec 5 N6CJ Mark refunded',
    );
    expect(reads('6030')).toBe('Sample Nia Waitlist Not asked to pay');
    expect(rowIn(text, '6030')).not.toContain('<button');
    for (const id of ['6010', '6020', '6021', '6001', '6012']) {
      expect(rowIn(text, id).match(/<button/g)).toHaveLength(1);
      // An ordinary form with its token: it works without scripts.
      expect(rowIn(text, id)).toContain('method="post"');
      expect(rowIn(text, id)).toContain('name="_csrf"');
    }
    expect(words(text)).not.toMatch(/paid (Venmo|Zelle|PayPal|Cash)/i);
  });

  it('never shows where to pay, and offers no statement check yet', async () => {
    const { text } = await (await setup()).get();
    for (const handle of Object.values(SAMPLE_HANDLES)) {
      expect(text).not.toContain(handle);
    }
    expect(text).not.toContain('Match a statement');
  });

  it('the reminder names nobody and has the pay link; its link works without scripts', async () => {
    const { text } = await (await setup()).get();
    const reminder = /data-pl-reminder[^>]*>([^<]*)</.exec(text)?.[1] ?? '';
    expect(reminder).toContain(`https://sample.example/pay/${SLUG}`);
    expect(reminder).not.toMatch(/Sample (Kit|Lee|Mo)/);
    expect(squash(text)).toContain('Copy a reminder for the 3 not paid');
    expect(text).toContain(`href="/host/fee/tell?event=${EVENT_ID}"`);
  });

  it('"Change fee" is there until the event starts', async () => {
    const before = await (await setup()).get();
    expect(before.text).toContain('Change fee');
    const after = await setup({ now: new Date('2026-12-13T20:00:00Z') });
    expect((await after.get()).text).not.toContain('Change fee');
  });

  it('a name is text, never markup', async () => {
    const { text } = await (
      await setup({
        event: {
          ...PAID_EVENT,
          rsvps: PAID_EVENT.rsvps.map((r) => ({
            ...r,
            name: r.meetupMemberId === '6010' ? '<img src=x>"' : r.name,
          })),
        },
      })
    ).get();
    expect(text).not.toContain('<img src=x>');
    expect(text).toContain('&lt;img src=x&gt;');
  });

  it('asks for the stored names of people the RSVPs no longer name, and no others', async () => {
    const { get, names } = await setup();
    await get();
    expect(names).toHaveBeenCalledWith(['6012']);
    const down = await setup({
      names: vi.fn().mockRejectedValue(new Error('down')),
    });
    const res = await down.get();
    expect(res.status).toBe(200);
    expect(words(rowIn(res.text, '6012'))).toContain('A member');
  });

  it('Meetup unreachable: says so and shows the stored rows', async () => {
    const { get, tick, stateOf } = await setup({
      rsvps: vi.fn().mockRejectedValue(new Error('meetup down')),
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).toContain(PAID_OFFLINE.replace("'", '&#39;'));
    expect(rowIn(res.text, '6010')).toContain('Confirm');
    expect(res.text).not.toContain('no longer going');
    await tick('6010', 'confirm', 'says_paid');
    expect(stateOf('6010')).toBe('paid');
  });

  it('a removed fee and a cancelled event keep the list, to settle refunds', async () => {
    const removed = await (await setup({ fee: { state: 'removed' } })).get();
    expect(removed.text).toContain('This fee is removed');
    const cancelled = await (
      await setup({ event: { ...PAID_EVENT, cancelled: true } })
    ).get();
    expect(cancelled.text).toContain('This event was cancelled');
    for (const { text } of [removed, cancelled]) {
      expect(text).not.toContain('Mark paid');
      expect(text).not.toContain('Copy a reminder');
    }
    expect(rowIn(cancelled.text, '6001')).toContain('Mark refunded');
  });

  it('the store failing is a 503, not an empty list', async () => {
    const { get, store } = await setup();
    store.paymentsOf.mockRejectedValue(new Error('down'));
    expect((await get()).status).toBe(503);
  });
});

describe('a press on the paid list', () => {
  it.each([
    ['6010', 'confirm', 'says_paid', 'paid'],
    ['6020', 'mark-paid', 'unpaid', 'paid'],
    ['6021', 'mark-paid', 'unpaid', 'paid'],
    ['6001', 'undo', 'paid', 'unpaid'],
    ['6012', 'refund', 'paid', 'refunded'],
  ])('%s: %s from %s gives %s', async (id, action, from, to) => {
    const { tick, stateOf, get } = await setup();
    const res = await tick(id, action, from);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/host${PAGE}&done=1`);
    expect(stateOf(id)).toBe(to);
    expect((await get(`${PAGE}&done=1`)).text).toContain('Saved.');
  });

  it('records the guests of the person as they are now', async () => {
    const { tick, store } = await setup();
    await tick('6001', 'undo', 'paid');
    await tick('6005', 'undo', 'paid');
    await tick('6005', 'mark-paid', 'unpaid');
    expect(store.tick).toHaveBeenLastCalledWith({
      feeId: '1',
      meetupMemberId: '6005',
      actor: HOST_ID,
      action: 'mark-paid',
      expect: 'unpaid',
      people: 2,
    });
  });

  it('on a row that has changed: nothing is done, and it says so', async () => {
    const { tick, get, store, stateOf } = await setup();
    const res = await tick('6001', 'confirm', 'says_paid');
    expect(res.headers.location).toBe(`/host${PAGE}&done=stale`);
    expect((await get(`${PAGE}&done=stale`)).text).toContain(TICK_STALE);
    // Right action, wrong state.
    await tick('6010', 'confirm', 'paid');
    expect(store.tick).not.toHaveBeenCalled();
    expect(stateOf('6001')).toBe('paid');
    const json = await tick('6001', 'confirm', 'says_paid', { json: true });
    expect(json.status).toBe(409);
    expect(json.body).toMatchObject({ ok: false, message: TICK_STALE });
    expect(listIn(json)).toContain('Sample Abe');
  });

  it('for someone not on the list, on the waitlist, or an unknown action: nobody is added', async () => {
    const { tick, store, payments } = await setup();
    const count = payments.length;
    expect((await tick('7777', 'mark-paid', 'unpaid')).status).toBe(404);
    expect((await tick('nobody', 'mark-paid', 'unpaid')).status).toBe(404);
    expect((await tick(HOST_ID, 'mark-paid', 'unpaid')).status).toBe(404);
    expect((await tick('6010', 'delete', 'says_paid')).status).toBe(404);
    await tick('6030', 'mark-paid', 'unpaid');
    expect(store.tick).not.toHaveBeenCalled();
    expect(payments).toHaveLength(count);
  });

  it('without its token is refused', async () => {
    const { tick, stateOf } = await setup();
    const res = await tick('6010', 'confirm', 'says_paid', { csrf: false });
    expect(res.status).toBe(403);
    expect(stateOf('6010')).toBe('says_paid');
  });

  it('asked for as JSON: the message, whether it can be undone, and the new list', async () => {
    const { tick } = await setup();
    const res = await tick('6010', 'confirm', 'says_paid', { json: true });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.body).toMatchObject({
      ok: true,
      message: 'Sample Ivy marked paid',
      undo: true,
    });
    const text = words(listIn(res));
    expect(text).toContain('8 of 12 people paid');
    expect(text).toContain('Say they paid 1');
    expect(text).toContain('Paid · 8');
    // Only the part that changes: no page around it.
    expect(listIn(res)).not.toContain('<h1');
    const back = await tick('6010', 'undo', 'paid', { json: true });
    expect(back.body).toMatchObject({
      message: 'Sample Ivy is no longer marked paid',
      undo: false,
    });
  });

  it('saved, but the list cannot be read again: never says it was not saved', async () => {
    const { tick, store, stateOf } = await setup();
    store.paymentsOf.mockResolvedValueOnce(
      PAID_PAYMENTS.map((p) => ({ ...p })),
    );
    store.paymentsOf.mockRejectedValueOnce(new Error('down'));
    const res = await tick('6010', 'confirm', 'says_paid', { json: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      message: 'Sample Ivy marked paid. Reload the page to see it.',
    });
    expect(stateOf('6010')).toBe('paid');
  });

  it('the store failing: 503, and nothing changed', async () => {
    const { tick, store, stateOf } = await setup();
    store.tick.mockRejectedValue(new Error('down'));
    const res = await tick('6010', 'confirm', 'says_paid', { json: true });
    expect(res.status).toBe(503);
    expect(stateOf('6010')).toBe('says_paid');
  });
});

describe('shortWhen', () => {
  it.each([
    ['2026-12-07T20:59:40Z', 'just now'],
    ['2026-12-07T20:15:00Z', '45m ago'],
    ['2026-12-07T18:00:00Z', '3h ago'],
    // 11:30 PM the evening before, Pacific.
    ['2026-12-07T07:30:00Z', 'yesterday'],
    ['2026-12-05T20:00:00Z', 'Dec 5'],
  ])('%s is %s', (when, said) => {
    expect(shortWhen(new Date(when), LIST_NOW)).toBe(said);
  });
});
