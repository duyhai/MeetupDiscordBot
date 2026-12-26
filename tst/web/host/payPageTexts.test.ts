import { describe, expect, it } from 'vitest';

import { payView } from '../../../src/lib/fees/payView.js';
import { buildEventRsvps } from '../../../src/lib/fees/rsvpRead.js';
import type {
  EventFee,
  FeePayment,
} from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import { payPageBody } from '../../../src/web/host/payPage.js';
import {
  COHOST_ID,
  EVENT_START,
  HOST_ID,
  SAMPLE_HANDLES,
  SLUG,
  eventFacts,
  sampleFee,
} from './feeFakes.js';
import { payment } from './paidListWorld.js';

/** Every sentence of the pay page, for each payment and each situation. */
const ANN = '5001';
const at = (day: string) => new Date(`2026-12-${day}T20:00:00Z`);
const PAID = {
  state: 'paid',
  method: 'venmo',
  amountCents: 1500,
  saidAt: at('03'),
  settledAt: at('04'),
} as const;
const REFUNDED = { ...PAID, state: 'refunded', refundedAt: at('06') } as const;
const ROWS: Record<string, Partial<FeePayment> | undefined> = {
  none: undefined,
  opened: {},
  said: { ...PAID, state: 'says_paid', settledAt: null },
  paid: PAID,
  refunded: REFUNDED,
  // Said, not received, then ticked off after all, then refunded.
  'refunded, an old miss': { ...REFUNDED, notReceivedAt: at('03') },
  missing: { notReceivedAt: at('05') },
  // Refunded, paid again, and that one never came.
  'later missing': { ...REFUNDED, notReceivedAt: at('07') },
};
const SITUATIONS = [
  'going',
  'left',
  'waitlist',
  'cancelled',
  'closed',
  'removed',
  'cancelled, removed',
] as const;
type Situation = (typeof SITUATIONS)[number];

async function textOf(
  situation: Situation,
  row: string,
  options: {
    refundLine?: EventFee['refundLine'];
    /** null: Meetup no longer lists them. */
    host?: string | null;
    viewer?: string;
  } = {},
) {
  const status = { going: 'going', closed: 'going', waitlist: 'waitlist' }[
    situation as string
  ] as 'going' | 'waitlist' | undefined;
  const { host = 'Dee Sample', viewer = ANN } = options;
  const stored = ROWS[row];
  const mine = stored ? payment(ANN, stored) : undefined;
  const now =
    EVENT_START.getTime() + (situation === 'closed' ? 15 : -2) * 86_400_000;
  const view = await payView(
    {
      fees: {
        feeBySlug: async () =>
          sampleFee({
            state: situation.includes('removed') ? 'removed' : 'active',
            refundLine: options.refundLine ?? 'until-pay-by',
          }),
        handlesOf: async () => SAMPLE_HANDLES,
        openPayment: async () => mine ?? payment(ANN, {}),
        paymentOf: async (_fee, id) => {
          return id === ANN ? mine : undefined;
        },
      },
      rsvps: async () =>
        buildEventRsvps(
          eventFacts({
            cancelled: situation.includes('cancelled'),
            hosts: [
              ...(host === null
                ? []
                : [{ meetupMemberId: HOST_ID, name: host }]),
              { meetupMemberId: COHOST_ID, name: 'Kit Sample' },
            ],
            rsvps: status
              ? [{ meetupMemberId: ANN, name: 'Ann Sample', status, guests: 0 }]
              : [],
          }),
        ),
      visible: async () => true,
      hostCannotSettle: async () => false,
      now: () => now,
    },
    SLUG,
    viewer === 'nobody'
      ? undefined
      : { meetupMemberId: viewer, leadership: false },
  );
  if (view.kind === 'not-found') {
    return 'not-found';
  }
  return payPageBody({ slug: SLUG, view, now: new Date(now) })
    .value.replace(/<\/?(bdi|a|b|i|u|span)\b[^>]*>/g, '')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&#39;/g, "'")
    .replace(/[^\S\n]*\n\s*/g, '\n')
    .replace(/(?<!\n)[^\S\n]+/g, ' ');
}
const flat = async (...args: Parameters<typeof textOf>) =>
  (await textOf(...args)).replace(/\s+/g, ' ');

const each = Object.keys(ROWS).flatMap((row) =>
  SITUATIONS.map((situation) => [situation, row] as const),
);

describe('what the pay page says', () => {
  it.each(each)('%s, %s: a host with no name still reads', async (s, row) => {
    for (const refundLine of [
      'until-pay-by',
      'none',
      'case-by-case',
    ] as const) {
      for (const host of [null, 'A member']) {
        // eslint-disable-next-line no-await-in-loop
        const text = await textOf(s, row, { refundLine, host });
        expect(text).not.toMatch(/A member|\bA (on|refunds|marked)\b/);
        // "the" cut off from "the host", and "your host, the host".
        expect(text).not.toMatch(
          /\bthe (refunds|decides|does|on|the|did|marked|has|still|ticks)\b/i,
        );
        expect(text).not.toMatch(/(from|ask|to) the[ ,.]*(\n|$)/im);
        expect(text).not.toMatch(/host, the host|Hosted by the host/);
        // A sentence starts with a capital letter.
        expect(text).not.toMatch(/(^|[.?!] |\n)the host/);
      }
    }
  });

  it.each(each)(
    '%s, %s: nobody is told something their payment contradicts',
    async (s, row) => {
      const text = await flat(s, row);
      if (row.includes('missing')) {
        expect(text).not.toContain('You had not marked');
      }
      if (['opened', 'none', 'missing'].includes(row)) {
        expect(text).not.toContain('marked you as paid');
        expect(text).not.toContain('Want your money back?');
      }
      if (row.startsWith('refunded') || row === 'later missing') {
        expect(text).not.toMatch(/about a refund|Want your money back/);
      }
      if (row === 'refunded, an old miss') {
        expect(text).not.toContain('did not get');
      }
    },
  );

  it.each([
    ['cancelled', 'Dee Sample did not get your payment.'],
    ['closed', 'Dee Sample did not get your payment.'],
    ['left', 'Dee Sample did not get your payment.'],
  ] as const)('%s, not received: says so', async (s, line) => {
    expect(await flat(s, 'missing')).toContain(line);
  });

  it.each(['left', 'waitlist', 'cancelled'] as const)(
    '%s, a later payment not received: the refund and the later payment',
    async (s) => {
      const text = await flat(s, 'later missing');
      expect(text).toContain(
        'Dee Sample marked your payment as refunded on Dec 6. Dee Sample did not get your later payment.',
      );
      expect(text).toContain(
        'If you did send it, message Dee on Meetup and give your code.',
      );
      expect(text).not.toContain('Did the refund not arrive?');
    },
  );

  it('going, a later payment not received: the same, with their code', async () => {
    const text = await flat('going', 'later missing');
    expect(text).toContain('Refunded on Dec 6');
    expect(text).toContain(
      'Dee marked your payment as refunded. Dee did not get your later payment. ' +
        'If you did send it, message Dee on Meetup and give your code.',
    );
    // Outside the fold.
    expect(text.split('Pay again')[0]).toContain('1.5GA K7Q2');
    expect(await flat('going', 'refunded')).not.toContain('later payment');
  });

  it('left, case by case: one instruction', async () => {
    const text = await flat('left', 'paid', { refundLine: 'case-by-case' });
    expect(text).toContain(
      'Dee decides refunds case by case. Message Dee on Meetup and give your code.',
    );
    expect(text).not.toContain('Ask Dee directly');
    expect(
      await flat('going', 'paid', { refundLine: 'case-by-case' }),
    ).toContain('Ask Dee directly, the same way you paid.');
  });

  it.each([
    ['said', true],
    ['paid', true],
    ['refunded', false],
    ['later missing', false],
    ['missing', false],
    ['opened', false],
  ])('cancelled, %s: asks about a refund: %s', async (row, asks) => {
    const text = await flat('cancelled', row);
    expect(text.includes('Ask your host, Dee Sample, about a refund.')).toBe(
      asks,
    );
    expect(text.includes('There is nothing to pay any more.')).toBe(!asks);
    expect(text).toContain('1.5GA K7Q2');
  });

  it('cancelled, fee removed, signed out: no promise of a refund', async () => {
    const text = await flat('cancelled, removed', 'paid', { viewer: 'nobody' });
    expect(text).toContain(
      'Any refund would come from Dee, the same way you paid.',
    );
    expect(text).not.toContain('Refunds come from');
  });

  it('cancelled, no payment of their own: one page for the hosts and anyone', async () => {
    const pages = await Promise.all(
      [HOST_ID, COHOST_ID, '5999'].flatMap((viewer) =>
        ['paid', 'none'].flatMap((row) =>
          (['cancelled', 'cancelled, removed'] as const).map((s) =>
            flat(s, row, { viewer }),
          ),
        ),
      ),
    );
    expect(new Set(pages).size).toBe(1);
    expect(pages[0]).toContain('This event was cancelled');
    expect(pages[0]).toContain('Did you already pay?');
    expect(pages[0]).not.toMatch(/Sign in|1\.5GA|\$/);
  });

  it('closed, settled: not told to pay or to ask about the fee', async () => {
    for (const row of ['paid', 'refunded']) {
      // eslint-disable-next-line no-await-in-loop
      expect(await flat('closed', row)).toContain(
        'Questions about the fee? Message your host, Dee Sample, on Meetup.',
      );
    }
    expect(await flat('closed', 'opened')).toContain(
      'Message your host, Dee Sample, on Meetup about the fee.',
    );
  });
});
