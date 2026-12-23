import { describe, expect, it } from 'vitest';

import {
  AMOUNT_CENTS,
  FeeFormErrors,
  COVERS_MAX,
  dollars,
  normalizeHandle,
  parseFeeForm,
  payByDate,
  shownHandle,
} from '../../../src/lib/fees/feeRules.js';
import { payLink } from '../../../src/lib/fees/payLinks.js';

const GOOD = {
  amount: '15',
  covers: 'Hot pot and drinks',
  payBy: '2',
  refund: 'until-pay-by',
  venmo_on: 'on',
  venmo: '@sample-dee',
};

const errorsOf = (body: Record<string, unknown>): FeeFormErrors => {
  const result = parseFeeForm(body);
  return 'errors' in result ? result.errors : {};
};

describe('parseFeeForm', () => {
  it('accepts a good form', () => {
    const result = parseFeeForm(GOOD);
    expect(result).toEqual({
      ok: true,
      form: {
        amountCents: 1500,
        covers: 'Hot pot and drinks',
        payByDays: 2,
        refundLine: 'until-pay-by',
        methods: ['venmo'],
        handles: { venmo: 'sample-dee' },
      },
    });
  });

  it('takes cents, the smallest and the largest', () => {
    const cents = (amount: string) => {
      const result = parseFeeForm({ ...GOOD, amount });
      return 'form' in result ? result.form.amountCents : undefined;
    };
    expect(cents('15.5')).toBe(1550);
    expect(cents('15.50')).toBe(1550);
    expect(cents(' 15 ')).toBe(1500);
    expect(cents('$15')).toBe(1500);
    expect(cents('1')).toBe(AMOUNT_CENTS.min);
    expect(cents('200')).toBe(AMOUNT_CENTS.max);
    expect(cents('19.99')).toBe(1999);
  });

  it.each([
    '0',
    '0.50',
    '0.99',
    '201',
    '200.01',
    '15.555',
    'abc',
    '1e3',
    '',
    '-5',
    '1,5',
    '0x10',
    '15 dollars',
    ' ',
    '１５',
  ])('refuses the amount %j', (amount) => {
    expect(errorsOf({ ...GOOD, amount }).amountCents).toBeDefined();
  });

  it('refuses an amount that is not text', () => {
    expect(
      errorsOf({ ...GOOD, amount: ['15', '20'] }).amountCents,
    ).toBeDefined();
    expect(errorsOf({ ...GOOD, amount: undefined }).amountCents).toBeDefined();
  });

  it('refuses what it covers when empty or too long, and trims it', () => {
    expect(errorsOf({ ...GOOD, covers: '' }).covers).toBeDefined();
    expect(errorsOf({ ...GOOD, covers: '   ' }).covers).toBeDefined();
    expect(
      errorsOf({ ...GOOD, covers: 'x'.repeat(COVERS_MAX + 1) }).covers,
    ).toBeDefined();
    expect(errorsOf({ ...GOOD, covers: 'x'.repeat(COVERS_MAX) })).toEqual({});
    const result = parseFeeForm({ ...GOOD, covers: '  Hot  pot\n ' });
    expect('form' in result && result.form.covers).toBe('Hot pot');
  });

  it('refuses a pay-by or a refund line that is not offered', () => {
    expect(errorsOf({ ...GOOD, payBy: '4' }).payByDays).toBeDefined();
    expect(errorsOf({ ...GOOD, payBy: '2.0' }).payByDays).toBeDefined();
    expect(errorsOf({ ...GOOD, payBy: '' }).payByDays).toBeDefined();
    expect(errorsOf({ ...GOOD, refund: 'maybe' }).refundLine).toBeDefined();
    expect(errorsOf({ ...GOOD, refund: 'toString' }).refundLine).toBeDefined();
    for (const payBy of ['0', '1', '2', '3', '7']) {
      expect(errorsOf({ ...GOOD, payBy })).toEqual({});
    }
  });

  it('needs at least one way to pay', () => {
    const { venmo_on: _, ...none } = GOOD;
    expect(errorsOf(none).methods).toBeDefined();
  });

  it('a ticked method needs a handle of the right shape', () => {
    expect(errorsOf({ ...GOOD, venmo: '' }).venmo).toBeDefined();
    expect(errorsOf({ ...GOOD, venmo: 'a b' }).venmo).toBeDefined();
    expect(
      errorsOf({ ...GOOD, paypal_on: 'on', paypal: 'paypal.me/x/y' }).paypal,
    ).toBeDefined();
    expect(
      errorsOf({ ...GOOD, zelle_on: 'on', zelle: 'not an email' }).zelle,
    ).toBeDefined();
    expect(
      errorsOf({ ...GOOD, cashapp_on: 'on', cashapp: '$9lives' }).cashapp,
    ).toBeDefined();
  });

  it('a field whose box is not ticked is ignored entirely: good or bad, it is neither an error nor saved', () => {
    const result = parseFeeForm({
      ...GOOD,
      paypal: 'paypal.me/sampledee',
      zelle: 'nonsense',
      cashapp: '<script>',
    });
    expect('errors' in result).toBe(false);
    expect('form' in result && result.form.methods).toEqual(['venmo']);
    // Exactly the ticked method: nothing else is sent to the store, so
    // nothing else can be overwritten or blanked by this save.
    expect('form' in result && result.form.handles).toEqual({
      venmo: 'sample-dee',
    });
  });

  it('handles has exactly the ticked methods, whatever else is typed', () => {
    const result = parseFeeForm({
      ...GOOD,
      paypal_on: 'on',
      paypal: 'sampledee',
      zelle: 'dee@sample.example',
    });
    expect('form' in result && Object.keys(result.form.handles)).toEqual(
      'form' in result ? result.form.methods : [],
    );
  });

  it('lists the ticked methods in a fixed order', () => {
    const result = parseFeeForm({
      ...GOOD,
      cashapp_on: 'on',
      cashapp: '$sampledee',
      zelle_on: 'on',
      zelle: 'dee@sample.example',
      paypal_on: 'on',
      paypal: 'sampledee',
    });
    expect('form' in result && result.form.methods).toEqual([
      'venmo',
      'paypal',
      'zelle',
      'cashapp',
    ]);
  });
});

describe('normalizeHandle', () => {
  it.each([
    ['venmo', '@Sample-Dee', 'Sample-Dee'],
    ['venmo', ' sample_dee ', 'sample_dee'],
    ['paypal', 'https://paypal.me/sampledee', 'sampledee'],
    ['paypal', 'www.paypal.me/sampledee', 'sampledee'],
    ['paypal', 'PayPal.Me/sampledee', 'sampledee'],
    ['paypal', 'sampledee', 'sampledee'],
    ['zelle', '(555) 010-0100', '5550100100'],
    ['zelle', '+1 555 010 0100', '5550100100'],
    ['zelle', 'Dee@Sample.Example', 'dee@sample.example'],
    ['cashapp', '$sampledee', 'sampledee'],
    ['cashapp', 'sampledee', 'sampledee'],
  ] as const)('%s %j is stored as %j', (method, raw, stored) => {
    expect(normalizeHandle(method, raw)).toBe(stored);
  });

  it.each([
    ['venmo', 'a b'],
    ['venmo', 'abcd'],
    ['venmo', 'x'.repeat(31)],
    ['venmo', 'x"><script>'],
    ['venmo', 'sample-dee&amount=1'],
    ['venmo', 'sample-dee\nx'],
    ['paypal', 'paypal.me/x/y'],
    ['paypal', 'https://evil.example/paypal.me/x'],
    ['paypal', 'sample-dee'],
    ['paypal', 'x'.repeat(21)],
    ['zelle', '555-0100'],
    ['zelle', '2 555 010 0100'],
    ['zelle', 'dee@sample'],
    ['zelle', 'dee@sam ple.example'],
    ['zelle', '<dee@sample.example>'],
    ['zelle', `${'d'.repeat(90)}@sample.example`],
    ['cashapp', '$9lives'],
    ['cashapp', '$sample-dee'],
    ['cashapp', `$${'s'.repeat(21)}`],
    ['cashapp', ''],
  ] as const)('%s %j is not a handle', (method, raw) => {
    expect(normalizeHandle(method, raw)).toBeUndefined();
  });

  it('a stored handle is its own stored form', () => {
    expect(normalizeHandle('venmo', 'sample-dee')).toBe('sample-dee');
    expect(normalizeHandle('zelle', '5550100100')).toBe('5550100100');
  });
});

describe('how a handle is shown', () => {
  it.each([
    ['venmo', 'sample-dee', '@sample-dee'],
    ['paypal', 'sampledee', 'paypal.me/sampledee'],
    ['zelle', 'dee@sample.example', 'dee@sample.example'],
    ['zelle', '5550100100', '(555) 010-0100'],
    ['cashapp', 'sampledee', '$sampledee'],
  ] as const)('%s %j shows as %j', (method, stored, shown) => {
    expect(shownHandle(method, stored)).toBe(shown);
  });
});

describe('payLink', () => {
  it('Venmo opens with the person, the amount and the note', () => {
    expect(payLink('venmo', 'sample-dee', 1500, '1.5GA K7Q2')).toBe(
      'https://venmo.com/?txn=pay&audience=private&recipients=sample-dee&amount=15.00&note=1.5GA%20K7Q2',
    );
  });

  it('PayPal opens with the amount', () => {
    expect(payLink('paypal', 'sampledee', 1500, '1.5GA K7Q2')).toBe(
      'https://paypal.me/sampledee/15.00USD',
    );
    expect(payLink('paypal', 'sampledee', 3050, '1.5GA K7Q2')).toBe(
      'https://paypal.me/sampledee/30.50USD',
    );
  });

  it('Zelle and Cash App have no link', () => {
    expect(payLink('zelle', 'dee@sample.example', 1500, 'x')).toBeUndefined();
    expect(payLink('cashapp', 'sampledee', 1500, 'x')).toBeUndefined();
  });

  it('a handle of the wrong shape, or an amount out of range, gives no link', () => {
    expect(payLink('venmo', 'x&recipients=evil', 1500, 'n')).toBeUndefined();
    expect(payLink('paypal', 'x/../y', 1500, 'n')).toBeUndefined();
    expect(payLink('venmo', 'sample-dee', 0, 'n')).toBeUndefined();
    expect(payLink('venmo', 'sample-dee', 15.5, 'n')).toBeUndefined();
    expect(payLink('venmo', 'sample-dee', -100, 'n')).toBeUndefined();
  });

  it('the note cannot add a parameter', () => {
    expect(payLink('venmo', 'sample-dee', 1500, 'a&amount=1#x')).toBe(
      'https://venmo.com/?txn=pay&audience=private&recipients=sample-dee&amount=15.00&note=a%26amount%3D1%23x',
    );
  });

  it('a total for several people may pass the per-person limit', () => {
    expect(payLink('paypal', 'sampledee', 20_000 * 11, 'n')).toBe(
      'https://paypal.me/sampledee/2200.00USD',
    );
  });
});

describe('dates and money', () => {
  it('payByDate counts days back, across months and years', () => {
    expect(payByDate('2026-12-11', 2)).toBe('2026-12-09');
    expect(payByDate('2026-12-11', 0)).toBe('2026-12-11');
    expect(payByDate('2027-01-02', 7)).toBe('2026-12-26');
    expect(payByDate('2028-03-01', 1)).toBe('2028-02-29');
  });

  it('dollars drops the cents when there are none', () => {
    expect(dollars(1500)).toBe('$15');
    expect(dollars(1550)).toBe('$15.50');
    expect(dollars(1505)).toBe('$15.05');
    expect(dollars(100)).toBe('$1');
    expect(dollars(220_000)).toBe('$2200');
  });
});
