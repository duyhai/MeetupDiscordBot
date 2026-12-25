import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import {
  EventNotFoundError,
  EventRsvpFacts,
} from '../../../src/lib/fees/rsvpRead.js';
import { FEE_PRESSES_PER_MINUTE } from '../../../src/web/host/hostRouter.js';
import {
  FeeRouteDeps,
  registerFeeRoutes,
} from '../../../src/web/host/feeRoutes.js';
import {
  PAID_OFFLINE,
  TICK_NOT_NOW,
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
import {
  LIST_NOW,
  PAID_EVENT,
  PAID_PAYMENTS,
  changed,
} from './paidListWorld.js';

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
    payments?: typeof PAID_PAYMENTS;
    /** Whether fees are on, as the router's press limit asks it. */
    presses?: () => Promise<boolean>;
  } = {},
) {
  const fake = fakeFeeStore({
    fees: options.fee === null ? [] : [sampleFee(options.fee)],
    handles: { [HOST_ID]: SAMPLE_HANDLES },
    payments: options.payments ?? PAID_PAYMENTS,
  });
  const names =
    options.names ?? vi.fn(async () => new Map([['6012', 'Sample Pat']]));
  const deps: FeeRouteDeps = {
    fees: async () => fake.store,
    rsvps:
      options.rsvps ?? fakeRsvps({ [EVENT_ID]: options.event ?? PAID_EVENT }),
    names,
    features: {
      enabled: vi.fn(async () => options.enabled ?? true),
      decide: async () => options.enabled ?? true,
    },
    audit: vi.fn().mockResolvedValue(true),
    origin: 'https://sample.example',
    now: () => options.now ?? LIST_NOW,
  };
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? HOST),
    pages: (router) => registerFeeRoutes(router, deps),
    ...(options.presses ? { feePresses: options.presses } : {}),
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
    over: {
      json?: boolean;
      csrf?: boolean;
      event?: string;
      /** What the row showed: cents and people. */
      amount?: number;
      people?: number;
      /** Paid how: the answer, and the one the row showed. */
      method?: string;
      seen?: string;
      /** Which change of the row the page showed; the newest, if not said. */
      version?: number;
    } = {},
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
        amount: String(over.amount ?? 1500 * (over.people ?? 1)),
        people: String(over.people ?? 1),
        version: String(
          over.version ??
            fake.payments.find((p) => p.meetupMemberId === member)?.version ??
            0,
        ),
        ...(over.method === undefined ? {} : { method: over.method }),
        ...(over.seen === undefined ? {} : { seen: over.seen }),
      });
  /** A press of a form exactly as `text`, a page got earlier, has it. */
  const pressOn = (text: string, id: string, key: string) =>
    req
      .post('/host/fee/paid/tick')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .set('Accept', 'application/json')
      .type('form')
      .send(fieldsOf(text, id, key));
  const post = (path: string) =>
    req
      .post(`/host${path}`)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrfToken, event: EVENT_ID });
  const stateOf = (id: string) =>
    fake.payments.find((p) => p.meetupMemberId === id)?.state;
  return { ...fake, get, tick, pressOn, post, stateOf, names, deps };
}

/** The redrawn list in a JSON answer. */
const listIn = (res: { body: unknown }) => (res.body as { list: string }).list;

/** One person's row, from its opening tag to its end. */
const rowIn = (text: string, id: string) =>
  text.split(`data-pl-row="${id}"`)[1]?.split('</li>')[0] ?? '';

/** What one button's form sends, read from the page. */
function fieldsOf(text: string, id: string, key: string) {
  const form =
    rowIn(text, id).split(`data-pl-tick="${key}"`)[1]?.split('</form>')[0] ??
    '';
  return Object.fromEntries(
    [...form.matchAll(/name="(\w+)"\s+value="([^"]*)"/g)].map((field) => [
      field[1],
      field[2],
    ]),
  );
}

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

  it('each row reads as approved: name, pill, short detail, code, one main button', async () => {
    const { text } = await (await setup()).get();
    const missing =
      'Not received You looked and the money is not there. Goes back to Not paid yet.';
    const reads = (id: string) =>
      words(rowIn(text, id)).replace('>', '').trim();
    expect(reads('6010')).toBe(
      `Sample Ivy Says paid $15 · Venmo · 3h ago · R5KM ${missing} Confirm`,
    );
    expect(reads('6011')).toBe(
      `Sample Jo Says paid $15 · Zelle · yesterday · D4XQ ${missing} Confirm`,
    );
    expect(reads('6020')).toBe(
      'Sample Kit Not paid $15 · opened the page · M7WG Mark paid',
    );
    expect(reads('6021')).toBe(
      'Sample Lee Not opened yet $15 · no code yet Mark paid',
    );
    const how = 'Paid how? Cash Venmo Zelle PayPal';
    const back = 'Mark refunded You gave the money back.';
    expect(reads('6001')).toBe(
      `Sample Abe Paid $15 · Venmo · Dec 4 · T4MX ${how} ${back} Undo`,
    );
    expect(reads('6005')).toBe(
      `Sample Fay +1 Paid $30 · Venmo · Dec 6 · P8LC ${how} ${back} Undo`,
    );
    expect(reads('6006')).toBe(
      `Sample Gus Paid $15 · Cash · Dec 6 · Y2FB ${how} ${back} Undo`,
    );
    expect(reads('6012')).toBe(
      `Sample Pat Paid, not going $15 · Venmo · Dec 5 · N6CJ ${how} ` +
        'Undo You marked this paid by mistake. The money never came. Mark refunded',
    );
    expect(reads('6030')).toBe('Sample Nia Waitlist Not asked to pay');
    expect(rowIn(text, '6030')).not.toContain('<button');
    for (const id of ['6010', '6020', '6021', '6001', '6012']) {
      const row = rowIn(text, id);
      // One main button, outside the part that opens.
      expect(
        row
          .split('</details>')
          .at(-1)
          ?.match(/<button/g),
      ).toHaveLength(1);
      expect(/<summary.*?<\/summary>/s.exec(row)?.[0] ?? '').not.toContain(
        '<button',
      );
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

  it.each([
    ['13 days after the event', '2026-12-25T02:00:00Z', true],
    ['14 days after', '2026-12-26T02:00:00Z', false],
  ])('the reminder, %s: pay there is %s', async (_name, now, there) => {
    const { get } = await setup({ now: new Date(now) });
    for (const path of [PAGE, PAGE.replace('paid', 'tell')]) {
      // eslint-disable-next-line no-await-in-loop
      const { text } = await get(path);
      expect(text.includes('Pay here: https://')).toBe(there);
      expect(text.includes('Message me on Meetup to pay it.')).toBe(!there);
    }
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

  it.each(['active', 'removed'] as const)(
    'an event moved on Meetup: a %s fee is kept from its new day',
    async (state) => {
      const moved = new Date('2027-01-16T02:00:00Z');
      const { get, fees } = await setup({
        fee: { state },
        event: { ...PAID_EVENT, startsAt: moved },
      });
      expect((await get()).status).toBe(200);
      expect(fees.get('1')?.eventStart).toEqual(moved);
    },
  );

  it('a moved date that cannot be saved does not take the list away', async () => {
    const { get, store } = await setup({
      event: { ...PAID_EVENT, startsAt: new Date('2027-01-16T02:00:00Z') },
    });
    store.refreshEventStart.mockRejectedValue(new Error('down'));
    expect((await get()).status).toBe(200);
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
    // Marked paid: back at that person, where the browser opens "Paid how?".
    const at = action === 'mark-paid' ? `#how-${id}` : '';
    expect(res.headers.location).toBe(`/host${PAGE}&done=1${at}`);
    expect(stateOf(id)).toBe(to);
    expect((await get(`${PAGE}&done=1`)).text).toContain('Saved.');
  });

  it('records the guests of the person as they are now', async () => {
    const { tick, store } = await setup();
    await tick('6001', 'undo', 'paid');
    await tick('6005', 'undo', 'paid', { people: 2 });
    await tick('6005', 'mark-paid', 'unpaid', { people: 2 });
    expect(store.tick).toHaveBeenLastCalledWith({
      feeId: '1',
      meetupMemberId: '6005',
      actor: HOST_ID,
      action: 'mark-paid',
      expect: 'unpaid',
      people: 2,
      amountCents: 3000,
      version: 1,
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

  it('each form carries the amount and people its row shows', async () => {
    const { text } = await (await setup()).get();
    const row = squash(rowIn(text, '6005'));
    expect(row).toContain('name="amount" value="3000"');
    expect(row).toContain('name="people" value="2"');
  });

  it.each([
    ['the fee went up', '6020', 'mark-paid', 'unpaid', { amount: 1200 }],
    ['a guest was added', '6005', 'undo', 'paid', { people: 1 }],
    [
      'the people changed, for the same amount',
      '6005',
      'undo',
      'paid',
      { people: 1, amount: 3000 },
    ],
    [
      'it was paid again for another amount',
      '6001',
      'undo',
      'paid',
      { amount: 2000 },
    ],
  ])(
    'when %s since the page was opened: refused as changed',
    async (_name, id, action, from, over) => {
      const { tick, store, stateOf } = await setup();
      const res = await tick(id, action, from, { json: true, ...over });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ ok: false, message: TICK_STALE });
      expect(store.tick).not.toHaveBeenCalled();
      expect(stateOf(id)).toBe(from);
    },
  );

  it('they said they paid $15, then the fee went up: the row and the record say $15', async () => {
    const { get, tick, payments } = await setup({ fee: { amountCents: 2000 } });
    expect(words(rowIn((await get()).text, '6010'))).toContain(
      '$15, fee is now $20 · Venmo',
    );
    const res = await tick('6010', 'confirm', 'says_paid', { json: true });
    expect(res.status).toBe(200);
    expect(payments.find((p) => p.meetupMemberId === '6010')?.amountCents).toBe(
      1500,
    );
  });

  it.each([
    ['6001', 'refund', 'paid', 'refunded'],
    ['6012', 'undo', 'paid', 'unpaid'],
    ['6010', 'not-received', 'says_paid', 'unpaid'],
  ])(
    'takes the presses behind the name (%s: %s)',
    async (id, action, from, to) => {
      const { tick, stateOf } = await setup();
      expect((await tick(id, action, from, { json: true })).status).toBe(200);
      expect(stateOf(id)).toBe(to);
    },
  );

  it('a removed fee: a paid person who still goes can be marked refunded', async () => {
    const { get, tick, stateOf } = await setup({ fee: { state: 'removed' } });
    expect(rowIn((await get()).text, '6001')).toContain('Mark refunded');
    expect((await tick('6001', 'refund', 'paid')).headers.location).toContain(
      'done=1',
    );
    expect(stateOf('6001')).toBe('refunded');
    const text = words((await get()).text);
    expect(text).not.toContain('Not paid yet');
    expect(text).toContain('Refunded or no longer going · 2');
  });

  it('Meetup stops answering between the page and the press: the refund is still recorded', async () => {
    const { get, tick, stateOf } = await setup({
      rsvps: vi.fn().mockRejectedValue(new Error('meetup down')),
    });
    const res = await tick('6012', 'refund', 'paid', { json: true });
    expect(res.status).toBe(200);
    expect(stateOf('6012')).toBe('refunded');
    const { text } = await get();
    expect(rowIn(text, '6001')).toContain('Mark refunded');
    expect(words(text)).toContain('Refunded · 1');
    // Mark paid too, for the people the host saw, guests and all.
    const two = { json: true, people: 2 };
    expect((await tick('6020', 'mark-paid', 'unpaid', two)).status).toBe(200);
    expect(stateOf('6020')).toBe('paid');
  });

  it('refunded and going again: Mark paid with what they owe now, and the refund still shown', async () => {
    const back = changed('6005', {
      state: 'refunded',
      people: 1,
      amountCents: 1500,
      refundedAt: new Date('2026-12-07T20:00:00Z'),
    });
    const { get, tick, payments } = await setup({
      payments: back,
      fee: { amountCents: 2000 },
    });
    const row = words(rowIn((await get()).text, '6005'));
    expect(row).toContain(
      'Sample Fay +1 Refunded $40 · refunded $15 on Dec 7 · P8LC Undo You marked this refunded by mistake. Goes back to Paid. Mark paid',
    );
    const over = { json: true, amount: 4000, people: 2 };
    const res = await tick('6005', 'mark-paid', 'refunded', over);
    expect(res.body).toMatchObject({
      ok: true,
      message: 'Sample Fay marked paid',
    });
    expect(payments.find((p) => p.meetupMemberId === '6005')).toMatchObject({
      state: 'paid',
      people: 2,
      amountCents: 4000,
    });
  });

  it('a refunded row shows the day of the refund', async () => {
    const { get, tick } = await setup();
    const res = await tick('6012', 'refund', 'paid', { json: true });
    expect(res.body).toMatchObject({
      undo: { expect: 'refunded', amount: '1500', people: '1', version: '1' },
    });
    // Paid on Dec 5, refunded on Dec 7.
    expect(words(rowIn((await get()).text, '6012'))).toContain(
      'Refunded $15 · Venmo · Dec 7',
    );
  });

  it('nothing changed, but the press does not fit: it does not say the row changed', async () => {
    const { get, tick, store } = await setup();
    const res = await tick('6030', 'mark-paid', 'unpaid', { json: true });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, message: TICK_NOT_NOW });
    const plain = await tick('6030', 'mark-paid', 'unpaid');
    expect(plain.headers.location).toBe(`/host${PAGE}&done=no`);
    expect((await get(`${PAGE}&done=no`)).text).toContain(
      TICK_NOT_NOW.replace("'", '&#39;'),
    );
    expect(store.tick).not.toHaveBeenCalled();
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
      undo: { expect: 'paid', amount: '1500', people: '1', version: '1' },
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
      undo: null,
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

describe('a press from an old page, when the row looks the same again', () => {
  const says = (
    { store }: Awaited<ReturnType<typeof setup>>,
    method: 'venmo' | 'zelle',
  ) => store.sayPaid('1', '6010', method, 1, 1500);

  it.each([
    ['not-received', 'venmo'],
    ['not-received', 'zelle'],
    ['confirm', 'zelle'],
  ] as const)(
    'said paid, not received, said paid again: the old %s does nothing (%s)',
    async (key, method) => {
      const world = await setup();
      const { get, pressOn, trail, payments } = world;
      const old = (await get()).text;
      const press = () => pressOn(old, '6010', key);
      expect((await pressOn(old, '6010', 'not-received')).status).toBe(200);
      expect(await says(world, method)).toBe('said');
      const res = await press();
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        ok: false,
        message: TICK_STALE,
        undo: null,
      });
      expect(payments.find((p) => p.meetupMemberId === '6010')).toMatchObject({
        state: 'says_paid',
        method,
      });
      expect(trail.map((t) => t.action)).toEqual(['not_received', 'say_paid']);
      // The list in the answer has the new claim, and its buttons work.
      expect((await pressOn(listIn(res), '6010', key)).status).toBe(200);
    },
  );

  it('they took it back and said it again: the old press does nothing', async () => {
    const world = await setup();
    const old = (await world.get()).text;
    await world.store.unsay('1', '6010');
    await says(world, 'venmo');
    const res = await world.pressOn(old, '6010', 'not-received');
    expect(res.status).toBe(409);
    expect(world.stateOf('6010')).toBe('says_paid');
  });

  it.each(['undo', 'refund', 'how-cash'])(
    'paid, taken back and paid again: the old %s does nothing',
    async (key) => {
      const { get, tick, pressOn, payments } = await setup();
      await tick('6021', 'mark-paid', 'unpaid');
      const old = (await get()).text;
      await tick('6021', 'undo', 'paid');
      await tick('6021', 'mark-paid', 'unpaid');
      const res = await pressOn(old, '6021', key);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ ok: false, message: TICK_STALE });
      expect(payments.find((p) => p.meetupMemberId === '6021')).toMatchObject({
        state: 'paid',
        method: null,
      });
    },
  );

  it('the row changed again before the answer: no Undo for a change that is not theirs', async () => {
    const { get, pressOn, store } = await setup();
    const { text } = await get();
    const real = store.tick.getMockImplementation();
    store.tick.mockImplementationOnce(async (input) => {
      const done = (await real?.(input)) ?? false;
      const other = { ...input, version: 1, expect: 'paid' as const };
      await real?.({ ...other, action: 'undo' });
      await real?.({ ...input, version: 2 });
      return done;
    });
    const res = await pressOn(text, '6010', 'confirm');
    expect(res.body).toMatchObject({ ok: true, undo: null });
  });

  it('a form without the mark of its row is refused', async () => {
    const { tick, stateOf } = await setup();
    const res = await tick('6010', 'confirm', 'says_paid', {
      json: true,
      version: NaN,
    });
    expect(res.status).toBe(409);
    expect(stateOf('6010')).toBe('says_paid');
  });
});

describe('Paid how?', () => {
  const lee = () => ({ json: true, method: 'cash', seen: '' });

  it('Mark paid, then Cash: saved, on the row, and no Undo that would unpay them', async () => {
    const { get, tick, payments, trail } = await setup();
    await tick('6021', 'mark-paid', 'unpaid');
    const asked = rowIn((await get()).text, '6021');
    expect(words(asked)).toContain('$15 · Paid how? · Dec 7');
    expect(asked).toContain('id="how-6021"');
    expect(asked).not.toContain('aria-pressed="true"');
    const res = await tick('6021', 'how', 'paid', lee());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      message: 'Saved: Sample Lee paid with Cash',
      undo: null,
    });
    const row = payments.find((p) => p.meetupMemberId === '6021');
    expect(row).toMatchObject({ state: 'paid', method: 'cash' });
    expect(trail.map((t) => t.action)).toEqual(['mark_paid', 'paid_how']);
    const after = rowIn(listIn(res), '6021');
    expect(words(after)).toContain('$15 · Cash · Dec 7');
    expect(after.match(/aria-pressed="true"/g)).toHaveLength(1);
  });

  it('works without scripts, and the same answer twice is saved once and says saved', async () => {
    const { tick, trail } = await setup();
    await tick('6021', 'mark-paid', 'unpaid');
    for (let i = 0; i < 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await tick('6021', 'how', 'paid', { ...lee(), json: false });
      expect(res.headers.location).toBe(`/host${PAGE}&done=1`);
    }
    expect(trail.map((t) => t.action)).toEqual(['mark_paid', 'paid_how']);
  });

  it('another answer from an old page is refused, and the newer one stays', async () => {
    const { tick, payments } = await setup();
    await tick('6021', 'mark-paid', 'unpaid');
    await tick('6021', 'how', 'paid', lee());
    const res = await tick('6021', 'how', 'paid', {
      ...lee(),
      method: 'zelle',
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, message: TICK_STALE });
    const row = payments.find((p) => p.meetupMemberId === '6021');
    expect(row?.method).toBe('cash');
  });

  it.each([
    ['an app this fee does not use', '6001', 'paid', 'cashapp'],
    ['no answer', '6001', 'paid', undefined],
    ['a made-up one', '6001', 'paid', 'cheque'],
    ['someone who has not paid', '6020', 'unpaid', 'cash'],
    ['someone who only says so', '6010', 'says_paid', 'cash'],
  ])('refuses %s', async (_name, id, from, method) => {
    const { tick, store } = await setup();
    const over = { json: true, method, seen: 'venmo' };
    const res = await tick(id, 'how', from, over);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, message: TICK_NOT_NOW });
    expect(store.setPaidHow).not.toHaveBeenCalled();
  });

  it('offers the apps of this fee, and the one stored when the fee has dropped it', async () => {
    const { get } = await setup({ fee: { methods: ['cashapp'] } });
    const { text } = await get();
    const chips = (id: string) =>
      words(rowIn(text, id).split('data-pl-how')[1]?.split('</div>')[0] ?? '');
    expect(chips('6001')).toContain('Cash Venmo Cash App');
    expect(chips('6006')).not.toContain('Venmo');
  });
});

describe('the rest of the row', () => {
  it('a button behind the name says whose it is and what it does, to a screen reader too', async () => {
    const { text } = await (await setup()).get();
    expect(squash(rowIn(text, '6010'))).toContain(
      'aria-label="Not received: Sample Ivy. You looked and the money is not there. Goes back to Not paid yet."',
    );
    expect(squash(rowIn(text, '6001'))).toContain(
      'aria-label="Mark refunded: Sample Abe. You gave the money back."',
    );
  });

  it('not received: back under Not paid yet, and it says so', async () => {
    const { get, tick } = await setup();
    const res = await tick('6010', 'not-received', 'says_paid', { json: true });
    expect(res.body).toMatchObject({
      ok: true,
      message: 'Sample Ivy is back to not paid',
      undo: null,
    });
    const { text } = await get();
    expect(words(rowIn(text, '6010'))).toContain(
      'Not paid $15 · not received · R5KM Mark paid',
    );
    expect(words(text)).toContain('Not paid yet · 4');
  });

  it('pressing it twice, or after Confirm on another phone, changes nothing more', async () => {
    const { tick, stateOf } = await setup();
    await tick('6010', 'confirm', 'says_paid');
    const late = await tick('6010', 'not-received', 'says_paid', {
      json: true,
    });
    expect(late.status).toBe(409);
    expect(stateOf('6010')).toBe('paid');
    await tick('6011', 'not-received', 'says_paid');
    const twice = await tick('6011', 'not-received', 'says_paid');
    expect(twice.headers.location).toContain('done=stale');
    expect(stateOf('6011')).toBe('unpaid');
  });

  it('someone who left: Not received says they leave the list, and so does the answer', async () => {
    const { get, tick } = await setup({
      payments: changed('6012', { state: 'says_paid' }),
    });
    expect(words(rowIn((await get()).text, '6012'))).toContain(
      'You looked and the money is not there. Takes them off this list.',
    );
    const res = await tick('6012', 'not-received', 'says_paid', { json: true });
    expect(res.body).toMatchObject({
      message:
        'Sample Pat is back to not paid. Nothing is left to settle, so they are off this list',
    });
    expect(rowIn(listIn(res), '6012')).toBe('');
    // Its twin, a moment later: an answer, not a missing page.
    const twin = await tick('6012', 'not-received', 'says_paid');
    expect(twin.headers.location).toBe(`/host${PAGE}&done=stale`);
    const json = await tick('6012', 'not-received', 'says_paid', {
      json: true,
    });
    expect(json.status).toBe(409);
    expect(json.body).toMatchObject({ ok: false, message: TICK_STALE });
  });

  it('a refund for someone still going has its own group, and is not in the reminder', async () => {
    const { get, tick } = await setup();
    await tick('6002', 'refund', 'paid');
    const { text } = await get();
    expect(words(text)).toContain('Refunded, still going · 1');
    expect(words(text)).toContain('Copy a reminder for the 3 not paid');
    expect(words(rowIn(text, '6002'))).toContain(
      'Sample Ben Refunded $15 · refunded Dec 7 · K7Q2',
    );
  });

  it('a dearer fee or a new guest is in the small line', async () => {
    const { text } = await (
      await setup({
        fee: { amountCents: 2000 },
        event: {
          ...PAID_EVENT,
          rsvps: PAID_EVENT.rsvps.map((r) => {
            return r.meetupMemberId === '6001' ? { ...r, guests: 1 } : r;
          }),
        },
      })
    ).get();
    expect(words(rowIn(text, '6002'))).toContain(
      'Sample Ben Paid $15, fee is now $20 · Venmo · Dec 4 · K7Q2',
    );
    expect(words(rowIn(text, '6001'))).toContain(
      'Sample Abe +1 Paid $15, now $40 for 2 · Venmo',
    );
    // The buttons still carry what was recorded.
    expect(squash(rowIn(text, '6001'))).toContain('name="people" value="1"');
  });

  it('says how people get a code, only while someone has none', async () => {
    const hint = 'People get a code when they open the pay link.';
    const { get, tick } = await setup();
    expect((await get()).text).toContain(hint);
    await tick('6021', 'mark-paid', 'unpaid');
    await tick('6022', 'mark-paid', 'unpaid');
    expect((await get()).text).not.toContain(hint);
  });
});

describe('how many presses a minute', () => {
  it('a host settling a long list is not stopped at 30, with or without scripts', async () => {
    const { get, tick } = await setup({ presses: async () => true });
    for (let i = 0; i < 40; i += 1) {
      // Alternately paid and not: each is a press that counts.
      const [action, from] =
        i % 2 === 0 ? ['undo', 'paid'] : ['mark-paid', 'unpaid'];
      // eslint-disable-next-line no-await-in-loop
      expect((await tick('6001', action, from)).status).toBe(303);
      // eslint-disable-next-line no-await-in-loop
      expect((await get()).status).toBe(200);
    }
  });

  it('stops at its own limit, and then other buttons still have theirs', async () => {
    const { tick, post } = await setup({ presses: async () => true });
    const statuses: number[] = [];
    for (let i = 0; i < FEE_PRESSES_PER_MINUTE + 1; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await tick('6001', 'confirm', 'says_paid')).status);
    }
    expect(statuses.slice(0, -1).every((status) => status === 303)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect((await post('/fee/remove')).status).toBe(303);
  });

  it.each([
    ['fees are off for them', async () => false],
    ['the flag cannot be read', () => Promise.reject(new Error('down'))],
  ])('when %s, the general limit counts as before', async (_name, presses) => {
    const { tick } = await setup({ presses });
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await tick('6001', 'confirm', 'says_paid')).status);
    }
    expect(statuses.at(-1)).toBe(429);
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
