/** Per person, in US cents: $1 to $200. */
export const AMOUNT_CENTS = { min: 100, max: 20_000 } as const;
export const COVERS_MAX = 80;
/** Days before the event that the fee is due. */
export const PAY_BY_DAYS = [0, 1, 2, 3, 7] as const;
export type PayByDays = (typeof PAY_BY_DAYS)[number];
export const DEFAULT_PAY_BY_DAYS = 2;

export const REFUND_LINES = {
  'until-pay-by': 'Refund until the pay-by date',
  none: 'No refunds',
  'case-by-case': "I'll decide case by case",
} as const;
export type RefundLine = keyof typeof REFUND_LINES;

export const PAY_METHODS = ['venmo', 'paypal', 'zelle', 'cashapp'] as const;
export type PayMethod = (typeof PAY_METHODS)[number];
export const METHOD_NAMES: Record<PayMethod, string> = {
  venmo: 'Venmo',
  paypal: 'PayPal',
  zelle: 'Zelle',
  cashapp: 'Cash App',
};
/** Stored forms; see normalizeHandle. Shown and linked, never signed in to. */
export type Handles = Partial<Record<PayMethod, string>>;

export interface FeeForm {
  amountCents: number;
  covers: string;
  payByDays: PayByDays;
  refundLine: RefundLine;
  /** The ways to pay ticked for this event, in PAY_METHODS order. */
  methods: PayMethod[];
  /**
   * The handle of each ticked method, and of no other. A field whose box
   * is not ticked is ignored entirely: not checked, not saved, and never a
   * reason to blank what is stored.
   */
  handles: Handles;
}

export type FeeFormErrors = Partial<Record<keyof FeeForm | PayMethod, string>>;
export type FeeFormResult =
  { ok: true; form: FeeForm } | { ok: false; errors: FeeFormErrors };

const HANDLE_MAX = 100;
const SHAPES: Record<PayMethod, (raw: string) => string | undefined> = {
  venmo: (raw) => /^@?([A-Za-z0-9_-]{5,30})$/.exec(raw)?.[1],
  paypal: (raw) =>
    /^(?:(?:https?:\/\/)?(?:www\.)?paypal\.me\/)?([A-Za-z0-9]{1,20})$/i.exec(
      raw,
    )?.[1],
  zelle: (raw) => {
    if (
      /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(
        raw,
      )
    ) {
      return raw.toLowerCase();
    }
    // A US phone, as people type it: stored as its ten digits.
    if (!/^\+?[0-9 ().-]+$/.test(raw)) {
      return undefined;
    }
    const digits = raw.replace(/[^0-9]/g, '');
    const ten =
      digits.length === 11 && digits[0] === '1' ? digits.slice(1) : digits;
    return ten.length === 10 ? ten : undefined;
  },
  cashapp: (raw) => /^\$?([A-Za-z][A-Za-z0-9_]{0,19})$/.exec(raw)?.[1],
};

/** The stored form of a handle, or undefined when it is not one. */
export function normalizeHandle(
  method: PayMethod,
  raw: string,
): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > HANDLE_MAX) {
    return undefined;
  }
  return SHAPES[method](trimmed);
}

/** What the form says beside a handle that is not one. */
export function handleProblem(method: PayMethod): string {
  return `That does not look like a ${METHOD_NAMES[method]} ${method === 'zelle' ? 'email or US phone number' : 'name'}.`;
}

/** A stored handle as people know it: '@name', 'paypal.me/name', '$name'. */
export function shownHandle(method: PayMethod, handle: string): string {
  switch (method) {
    case 'venmo':
      return `@${handle}`;
    case 'paypal':
      return `paypal.me/${handle}`;
    case 'cashapp':
      return `$${handle}`;
    default:
      return /^[0-9]{10}$/.test(handle)
        ? `(${handle.slice(0, 3)}) ${handle.slice(3, 6)}-${handle.slice(6)}`
        : handle;
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseAmount(raw: string): number | undefined {
  const match = /^\$?([0-9]{1,3})(?:\.([0-9]{1,2}))?$/.exec(raw.trim());
  if (!match) {
    return undefined;
  }
  const cents =
    Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return cents >= AMOUNT_CENTS.min && cents <= AMOUNT_CENTS.max
    ? cents
    : undefined;
}

/** The set-fee form, checked. Nothing is stored that did not pass here. */
export function parseFeeForm(body: Record<string, unknown>): FeeFormResult {
  const errors: FeeFormErrors = {};

  const amountCents = parseAmount(text(body.amount));
  if (amountCents === undefined) {
    errors.amountCents = 'Enter an amount from $1 to $200, like 15 or 15.50.';
  }

  const covers = text(body.covers).replace(/\s+/g, ' ').trim();
  if (covers.length === 0) {
    errors.covers = 'Say what the fee covers, in one short line.';
  } else if (covers.length > COVERS_MAX) {
    errors.covers = `Keep this to ${COVERS_MAX} characters.`;
  }

  const payByDays = PAY_BY_DAYS.find((days) => String(days) === body.payBy);
  if (payByDays === undefined) {
    errors.payByDays = 'Pick one of the pay-by dates.';
  }

  const refundLine = (Object.keys(REFUND_LINES) as RefundLine[]).find(
    (key) => key === body.refund,
  );
  if (refundLine === undefined) {
    errors.refundLine = 'Pick what happens if someone cancels.';
  }

  const methods: PayMethod[] = [];
  const handles: Handles = {};
  for (const method of PAY_METHODS) {
    if (body[`${method}_on`] === 'on') {
      const handle = normalizeHandle(method, text(body[method]));
      methods.push(method);
      if (handle !== undefined) {
        handles[method] = handle;
      } else {
        errors[method] =
          text(body[method]).trim() === ''
            ? `Add your ${METHOD_NAMES[method]} details, or untick it.`
            : handleProblem(method);
      }
    }
  }
  if (methods.length === 0) {
    errors.methods = 'Tick at least one way people can pay you.';
  }

  if (
    Object.keys(errors).length > 0 ||
    amountCents === undefined ||
    payByDays === undefined ||
    refundLine === undefined
  ) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    form: { amountCents, covers, payByDays, refundLine, methods, handles },
  };
}

/** 1500 is '$15'; 1550 is '$15.50'. */
export function dollars(amountCents: number): string {
  const whole = Math.floor(amountCents / 100);
  const cents = amountCents % 100;
  return cents === 0
    ? `$${whole}`
    : `$${whole}.${String(cents).padStart(2, '0')}`;
}

/** The day the fee is due: so many days before the event's local day. */
export function payByDate(eventLocalDay: string, payByDays: number): string {
  const day = new Date(`${eventLocalDay}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - payByDays);
  return day.toISOString().slice(0, 10);
}

/** The pay-by choices whose day is not over: today still counts. */
export function openPayByDays(
  eventLocalDay: string,
  today: string,
): PayByDays[] {
  return PAY_BY_DAYS.filter((days) => payByDate(eventLocalDay, days) >= today);
}

/**
 * How long after the event its pay page still shows where to pay the host
 * (owner's decision N26). From then on the page shows no handle and says
 * to message the host; the rows themselves go at 90 days.
 */
export const HANDLES_SHOWN_DAYS = 14;

/** From then on, counted from the event's start as Meetup has it now. */
export function payPageClosed(startsAt: Date, nowMs: number): boolean {
  return nowMs >= startsAt.getTime() + HANDLES_SHOWN_DAYS * 24 * 60 * 60 * 1000;
}
