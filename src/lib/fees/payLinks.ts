import { PayMethod, normalizeHandle } from './feeRules.js';

/**
 * Links that open a payment app with the details filled in.
 *
 * ASSUMED FORMATS. Neither company publishes these as a supported API; they
 * are the forms their own share links use, and this module is the only
 * place that knows them. If one stops working, change it here: the pay page
 * always shows the handle, the amount and the code as text with Copy
 * buttons beside the link, so a dead link never blocks anyone.
 *
 * - Venmo: https://venmo.com/?txn=pay&audience=private&recipients=<name>
 *   &amount=<d.dd>&note=<note>. `audience=private` asks for a private
 *   payment; Venmo may ignore it, so the page also asks for a bare note.
 * - PayPal: https://paypal.me/<name>/<d.dd>USD. It has no note parameter;
 *   the attendee pastes the code.
 * - Zelle has no link at all (each bank has its own app), and Cash App is
 *   copy-only by the owner's decision.
 *
 * A link is display only: the site never signs in to, reads from or sends
 * money through any of these services.
 */
const MAX_TOTAL_CENTS = 1_000_000;

function amount(cents: number): string | undefined {
  if (!Number.isInteger(cents) || cents <= 0 || cents > MAX_TOTAL_CENTS) {
    return undefined;
  }
  return (cents / 100).toFixed(2);
}

/** Built from validated parts only; undefined when there is no link. */
export function payLink(
  method: PayMethod,
  handle: string,
  amountCents: number,
  note: string,
): string | undefined {
  const name = normalizeHandle(method, handle);
  const money = amount(amountCents);
  if (name === undefined || name !== handle || money === undefined) {
    return undefined;
  }
  switch (method) {
    case 'venmo':
      return `https://venmo.com/?txn=pay&audience=private&recipients=${encodeURIComponent(name)}&amount=${money}&note=${encodeURIComponent(note)}`;
    case 'paypal':
      return `https://paypal.me/${encodeURIComponent(name)}/${money}USD`;
    default:
      return undefined;
  }
}
