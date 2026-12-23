# Event Fees Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hosts set a fee and their payment handles for an event, RSVP'd attendees see how to pay with a personal code, and the host ticks people off as paid, without the site ever touching money or a payment login.

**Architecture:** A new session role, `attendee`, lets a plain Meetup member sign in from a pay link and reach pay pages only. A new store holds handles, fees, per-attendee payment rows with random codes, and an append-only audit. Pure rule modules under `src/lib/fees/` decide validation, codes, the pay page state and the paid-list groups; thin pages under `src/web/host/` render them. RSVPs are read live with the organizer credential by the running app.

**Tech Stack:** TypeScript (ESM), Express, Postgres (`pg`), Redis sessions, Vitest, jsdom for page scripts. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-23-event-fees-design.md`. Decision numbers (1-20) and designer calls (D1-D35) below refer to it.

## The owner's answers (Hai, 2026-12-23)

Given after this plan was first written; the tasks below are adjusted for them. Quoted text is the owner's, word for word. The full record is in the spec, section 12.

- **Start building now:** yes. PR A is built first.
- **Leadership's list of events with a fee:** all three sources, no handles or totals. Owner's note: "Our group doesn't actually use Meetup's own payment system. We just use it to mark payments. With this tool, we could track the actual payments, but I think the main goal will be to replace Meetup, use it as a proxy later, and include links to our events on the Meetup page (but not let people sign up through Meetup, only on our website)." Lead's reading: keep Meetup's own fee setting as one input but don't depend on it (Tasks D2, D3), and keep the attendee admission and RSVP check behind a small interface so a future own-RSVP source can replace Meetup without rewriting pay pages (Tasks A2, B3, B5).
- **Who ticks people as paid:** "Let the host decide who keeps track of payments." Lead's reading: the host who set the fee by default, and that host can hand tracking to a listed co-host of the event (and take it back); every tick records who made it (Tasks B2, C1, C3).
- **Limits accepted:** $1 to $200 per person in US dollars; who-paid rows deleted 90 days after the event; the hosting blacklist does not block opening a pay page.

## The six PRs

Most valuable first. Each ships alone behind the new flag `event-fees`.

| PR | People get | Needs | Must match (in `.claude/mockups/event-fees/`, not committed) | Tasks |
|---|---|---|---|---|
| A | Attendees sign in with Meetup from a pay link; every sign-in returns to the page that was asked for | Nothing | The existing login page | A1-A3 |
| B | Hosts: set-fee page, handles, description text. Attendees: the pay page | A | `fees-01-host-set-fee-a-page`, `fees-03-pay-signed-in-a-steps`, `fees-03-pay-already-paid`, `fees-04-pay-signed-out`, `fees-04-pay-waitlist`, `fees-06-description-template` | B1-B6 |
| C | Hosts: the paid list, the Home fee line, "say they paid" under Needs you | B | `fees-05-paid-list-b-grouped-v2`, `fees-02-home-fee-a-strip` | C1-C4 |
| D | The request form asks about a fee; leadership lists events with fees | B (D1 alone needs nothing) | The existing request form and staff tables | D1-D3 |
| E | Hosts match a statement file | C | `fees-07-statement-matching` | E1-E2 |
| F | Members' assistants fetch handle and note | B, plus its own spec | None yet | F1 |

Before each of PRs B, C and E is built, its page goes on the decision board's Design tab only if it differs from the mockup named here. The mockups are approved as drawn.

## Global Constraints

- The repo is public: no real names, handles, member data or group statistics in code, tests, docs, screenshots or PR text. Test data uses "Sample ..." names and `sample-...` handles. Never commit `.claude/` or `IDEAS.md`.
- Anti-goals, enforced in review: the group never holds or appears to hold money; no payment login, token or credential is asked for or stored; fees cover shared costs only; no sum of money across events, hosts or time appears anywhere (pages, staff dashboard, logs, Discord).
- The flag key is `event-fees` and is never renamed. A flag hides or shows; every route also makes its own permission check.
- A handle appears only in: the host's own set-fee and template pages, and a pay page drawn for a signed-in member whose live RSVP for that event is YES. Never in a log line, audit row, Discord message, staff page, page title, URL or error.
- A failed Meetup read is never "going", "not going", "0 people" or "no fee". Say it is unavailable and change nothing.
- An attendee session reaches `ATTENDEE_PATHS` and the pay page only. `MEMBER_PATHS` and `ATTENDEE_PATHS` stay exact-match lists; ids travel in the query or form body, never in a gated path.
- Every write: CSRF, a server-side permission check for that request, an audit row, and a clear result message.
- Codes and slugs come from `crypto.randomInt`. Nothing is derived from a member id, event id, name or time.
- Values: amount 100 to 20000 cents, USD; covers 1 to 80 characters; pay-by 0, 1, 2, 3 or 7 days before (default 2); code alphabet `BCDFGHJKMNPQRSTVWXYZ23456789`, 4 characters, at least one letter and one digit; group tag `1.5GA`; slug 6 characters from `abcdefghjkmnpqrstuvwxyz23456789`; RSVP cache 60 seconds; purge 90 days after the event; audit kept 365 days.
- Pay page responses: `Cache-Control: no-store`, `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer`.
- No call to Meetup with the organizer credential from a branch, a test or a one-off script. Only the running app reads it. Schema questions are checked token-free against gql-ext.
- Schema changes are additive, idempotent and run under the dashboard schema lock (copy `ensureHostingPathSchema` in `src/lib/repositories/postgresHostingPathRepository.ts`).
- New copy: plain language, no em-dashes. Paid rows name the app only ("Venmo"), never "paid Venmo". No "ticket", "buy" or "purchase".
- Screenshots at desktop and 390px, light and dark, made-up data, under `docs/screenshots/<date>-event-fees-<pr>/`.
- Tests never connect to production. Integration tests use a throwaway Postgres and Redis.
- Meetup sits behind two small interfaces and nothing else reaches around them (lead's reading of the owner's note): `AttendeeAdmission` (Task A2) decides whether a refused member may hold an attendee session, and `EventRsvps` (Task B3) is the only thing a pay page, the paid list or statement matching knows about who is going. A later RSVP source of our own implements the same two and no page changes.
- Who may tick: the fee's host, or the one listed co-host that host handed tracking to (spec D22). Only the fee's host changes or removes the fee, sees the handles page, or hands tracking over. Every tick, undo, refund mark, hand-over and take-back writes an audit row with its actor.
- Every commit message ends with `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

## Review Focus

1. An attendee session requests a host or member page, including by POST and including legacy code that treats "not a member" as a host: 403 every time (Task A2).
2. A return address that points off the site (`//evil.example`, `/\evil`, a full URL, an encoded slash): ignored, sign-in lands on Home (Task A1).
3. Someone signed in but not going (never RSVP'd, waitlisted, or RSVP changed to no after opening the page once): no handle and no code in the HTML, including in hidden elements and the preview markup (Task B5).
4. Two presses at once on the same row (Confirm and Undo, or a double tap): one state change, one audit row each, never a row that says both (Task C1).
5. A payment note with extra words, lower case, or a code that belongs to another event of the same host: matched only to the right person, or not at all (Tasks B1, E1).
6. Meetup unreachable while a pay page or paid list is drawn: a notice, stored rows only, no handle for the attendee (Tasks B5, C3).

---

## PR A: attendee sign-in and return-to-page

### Task A1: The flag and the return address

**Files:**
- Modify: `src/lib/features/flags.ts` (add the key)
- Create: `src/web/host/returnTo.ts`
- Test: `tst/web/host/returnTo.test.ts`, `tst/lib/features/flags.test.ts`

**Interfaces:**
- Produces:
```ts
// flags.ts, inside FEATURES
'event-fees': { name: 'Event fees', description: 'Hosts set a fee for an event; people going see how to pay the host.', built: true }

// returnTo.ts
export const HOST_NEXT_COOKIE = 'host_next';
export const NEXT_MAX_AGE_SEC = 600;
export const PAY_PATH: RegExp; // /^\/host\/pay\/[abcdefghjkmnpqrstuvwxyz23456789]{6}$/
/** A path on this site under /host that a sign-in may return to, or undefined. */
export function safeReturnPath(value: unknown): string | undefined;
export function isPayPath(path: string): boolean;
```

- [ ] **Step 1: Write the failing tests** in `tst/web/host/returnTo.test.ts`:
  - `accepts host pages`: `/host/pay/k3x9mm`, `/host/calendar?view=list`, `/host/create` each return themselves.
  - `refuses anything that could leave the site`: each of `//evil.example`, `/\\evil.example`, `https://evil.example/host`, `/host/../dashboard`, `/host%2f%2fevil`, `/hostile`, `/dashboard`, `/host/auth/meetup/start`, `/host/login`, `/host/logout`, a 600-character path, `undefined`, `42`, `['/host']` returns `undefined`.
  - `isPayPath('/host/pay/k3x9mm')` is true; `/host/pay/K3X9MM`, `/host/pay/k3x9`, `/host/pay/k3x9mm/x` are false.
- [ ] **Step 2: Run** `yarn test tst/web/host/returnTo.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `safeReturnPath`: a string of at most 200 characters matching `^/host(/[A-Za-z0-9._~-]+)*(\?[A-Za-z0-9._~=&-]*)?$`, with no `..` segment, not starting with `/host/auth`, and not `/host/login` or `/host/logout`.
- [ ] **Step 4:** Add to `tst/lib/features/flags.test.ts`: `FEATURES['event-fees'].built` is true and `'event-fees' !== 'testers'`. Changed in the lead's security review of PR A: the flag ships with `built: false`, so the Features page takes no stage but Off, and Task B5 sets it to true when the pay page exists.
- [ ] **Step 5: Run** `yarn test tst/web/host/returnTo.test.ts tst/lib/features`. Expected: PASS.
- [ ] **Step 6: Commit** `Event fees: the flag and a checked return address`.

### Task A2: The attendee role

**Files:**
- Modify: `src/web/host/hostSession.ts` (`HostRole`, `isExtra`)
- Modify: `src/web/host/hostRouter.ts` (`ATTENDEE_PATHS`, `admit`, the re-check, the gates, `HostRouterDeps`)
- Create: `src/web/host/attendeePage.ts`
- Test: `tst/web/host/hostRouter.attendee.test.ts`, `tst/web/sessionTypes.test-d.ts`

**Interfaces:**
- Consumes: `safeReturnPath`, `isPayPath`, `HOST_NEXT_COOKIE` (Task A1).
- Produces:
```ts
// hostSession.ts
export type HostRole = 'host' | 'member' | 'attendee';

// hostRouter.ts
export const ATTENDEE_PATHS: readonly string[]; // ['/attendee', '/logout'] in this PR
// HostRouterDeps gains:
/** Whether this refused Meetup member may be admitted as an attendee for this pay path. */
export type AttendeeAdmission = (meetupMemberId: string, payPath: string) => Promise<boolean>;
/** Absent: never. */
attendees?: AttendeeAdmission;

// attendeePage.ts
export function attendeeLandingPage(nonce: string, name: string, csrfToken: string): string;
```

Rules the code must follow (spec D1-D8):
- `admit` receives the checked return path. When `deps.resolve` answers `refused`, the identity is a Meetup one, the return path is a pay path, and `deps.attendees(id, path)` is true, a session is created with `role: 'attendee'`, `tier: 'regular'`, `discordUserId: null`, `via: 'meetup'`. Otherwise the refusal is exactly today's.
- For an attendee: Meetup tokens are not kept (`deps.meetupTokens.keep` is not called), and no "Host dashboard sign-in" audit entry is posted; one log line instead, with the member id only.
- The re-check: for an attendee session, `refused` keeps the session (no `revokeUser`); `member` or `host` rewrites `role` and `tier` in place.
- A new gate before `hostMemberGate`: role `attendee` and path `/` redirects 303 to `/host/attendee`; role `attendee` and any path not in `ATTENDEE_PATHS` answers 403.
- A production `attendees` in `src/web/host/hostDeps.ts`: `features.enabled('event-fees', { meetupMemberId, leadership: false })`. Task B5 widens it to "or the fee's host is in the audience".
- Changed in the lead's security review of PR A (these override the rules above where they differ):
  - Admission is clamped inside `attendeeAdmission` in `hostDeps.ts` (no constant or switch, so nothing can widen it by accident): only someone on the beta testers list, with the flag at Beta. Never by percentage or at Everyone. It reads the flag store directly and rejects when the store cannot answer. Task B5 replaces the function body with the fee and visibility checks.
  - The re-check asks admission again for an attendee who is still refused, with the pay path kept in the session (`payPath`). "No" destroys that session; an admission that cannot answer is a 503 and the session waits.
  - An attendee's two addresses are theirs by one method each (`ATTENDEE_ROUTES`: `GET /attendee`, `POST /logout`).
  - A member returning to a pay path goes Home, and an attendee to `/host/attendee`, until the pay page exists (Task B5 sends both on to the pay path).
  - A member or host session carrying a `payPath` is not a session.
  - The login page reached from a pay link says "Sign in with Meetup to see how to pay for this event." and offers Meetup only.
- `AttendeeAdmission` is the whole of what the router knows about who may be an attendee: no flag, fee or Meetup read appears in `hostRouter.ts`. PR A's implementation is the flag alone (the live RSVP check is Task B5's, on the pay page). A later RSVP source of our own replaces the implementation, not the router.

- [ ] **Step 1: Write the failing tests** in `tst/web/host/hostRouter.attendee.test.ts`, using `makeHostApp` and `startMeetup` from `tst/web/host/hostHarness.ts` with `resolve` answering `{ kind: 'refused', reason: 'not-linked' }`:
  - `a refused member from a pay link becomes an attendee`: `attendees` returns true; sign-in started with `next=/host/pay/k3x9mm`; the callback sets `host_sid` and the stored session has `role === 'attendee'`.
  - `the same member from the login page is refused as today`: no `next`; status 403, body contains the existing not-linked text, `attendees` was not called.
  - `a non-pay return address never admits`: `next=/host/calendar`; 403.
  - `attendees() false refuses`: 403.
  - `an attendee reaches nothing else`: for every path in `MEMBER_PATHS` except `/logout`, plus `/calendar`, `/create`, `/history`, `/leaderboard`, GET answers 403 (and `/` answers 303 to `/host/attendee`); POST to `/link/discord` with a valid CSRF token answers 403.
  - `the landing page`: GET `/host/attendee` is 200 and contains the session's name and a sign-out form.
  - `tokens are dropped`: `meetupTokens.keep` was not called.
  - `no audit line per attendee`: `audit` was not called with title `Host dashboard sign-in`.
  - `the re-check keeps an attendee`: clock advanced past `ROLE_RECHECK_MS`, `resolve` still refused; GET `/host/attendee` is 200 and `revokeUser` was not called.
  - `the re-check upgrades`: `resolve` now answers a `member`; after the next request the stored session has `role === 'member'`.
  - `a host session is unchanged`: with `resolve` answering `HOST`, sign-in from a pay link creates `role: 'host'`.
- [ ] **Step 2: Run** `yarn test tst/web/host/hostRouter.attendee.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the role, the gate, the `admit` branch, the re-check branch and `attendeeLandingPage` (heading "You're signed in", one line "Open the pay link from your event's description on Meetup.", sign-out).
- [ ] **Step 4:** In `tst/web/sessionTypes.test-d.ts` assert `HostRole` accepts `'attendee'`.
- [ ] **Step 5: Run** `yarn test tst/web/host tst/web/session.test.ts`. Expected: PASS, including every existing host router test.
- [ ] **Step 6: Commit** `Event fees: attendee sessions, kept to their own pages`.

### Task A3: Return to the page that was asked for

**Files:**
- Modify: `src/web/host/hostRouter.ts` (`/login`, `/auth/meetup/start`, `/auth/discord/start`, `admit`, the gate's `signedOut`)
- Modify: `src/web/host/hostPages.ts` (`hostLoginPage` takes an optional `next`)
- Test: `tst/web/host/hostRouter.returnTo.test.ts`

**Interfaces:**
- Consumes: `safeReturnPath`, `HOST_NEXT_COOKIE`, `NEXT_MAX_AGE_SEC` (Task A1).
- Produces: `hostLoginPage(nonce: string, message?: string, next?: string): string`. The `host_next` cookie: value is the path, signed with `signSessionId(value, secret, HOST_OAUTH_DOMAIN)`-style MAC, `path: '/host/auth'`, max age 600 seconds, cleared when read.

- [ ] **Step 1: Write the failing tests:**
  - `a signed-out GET remembers where it was going`: GET `/host/calendar?view=list` redirects to `/host/login?next=%2Fhost%2Fcalendar%3Fview%3Dlist`.
  - `the login page passes it on`: both sign-in links carry the same `next`.
  - `sign-in lands there`: Meetup sign-in started with that `next` ends with a 302 to `/host/calendar?view=list`; the same for Discord.
  - `a bad next is dropped`: started with `next=//evil.example`; no `host_next` cookie is set and sign-in ends at `/host`.
  - `a tampered cookie is ignored`: the cookie value edited; ends at `/host`.
  - `the cookie is used once`: the response to the callback clears `host_next`.
  - `no next, no change`: ends at `/host`, as today.
- [ ] **Step 2: Run** `yarn test tst/web/host/hostRouter.returnTo.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `admit`'s final redirect becomes the verified return path or `HOST_BASE`. A member returning to a path outside `MEMBER_PATHS`, or an attendee to one outside `ATTENDEE_PATHS` that is not a pay path, is sent to Home or the landing page instead.
- [ ] **Step 4: Run** lint, `yarn test`, the type check. Expected: all pass.
- [ ] **Step 5: Commit** `Sign-in returns to the page that was asked for`.

**PR A hand checks** (spec section 9): 1 and 2, with the flag at Beta and one plain Meetup account on the testers list. There is no pay page yet, so the check is that sign-in from `/host/pay/aaaaaa` lands on that address (a 404 page) with an attendee session.

---

## PR B: fee, handles, pay page, description template

### Task B1: Rules and codes

**Files:**
- Create: `src/lib/fees/feeRules.ts`, `src/lib/fees/payCode.ts`
- Test: `tst/lib/fees/feeRules.test.ts`, `tst/lib/fees/payCode.test.ts`

**Interfaces:**
- Produces:
```ts
// payCode.ts
export const GROUP_TAG = '1.5GA';
export const CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXYZ23456789';
export const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export function newPayCode(randomInt?: (max: number) => number): string; // 'K7Q2'
export function newSlug(randomInt?: (max: number) => number): string;    // 'k3x9mm'
export function isPayCode(value: string): boolean;
export function noteFor(code: string): string;                           // '1.5GA K7Q2'
/** Every well-formed code in a free-text note, upper-cased, in order, without duplicates. */
export function codesIn(note: string): string[];

// feeRules.ts
export const AMOUNT_CENTS = { min: 100, max: 20_000 } as const;
export const COVERS_MAX = 80;
export const PAY_BY_DAYS = [0, 1, 2, 3, 7] as const;
export const DEFAULT_PAY_BY_DAYS = 2;
export const REFUND_LINES = {
  'until-pay-by': 'Refund until the pay-by date',
  none: 'No refunds',
  'case-by-case': "I'll decide case by case",
} as const;
export type RefundLine = keyof typeof REFUND_LINES;
export const PAY_METHODS = ['venmo', 'paypal', 'zelle', 'cashapp'] as const;
export type PayMethod = (typeof PAY_METHODS)[number];
export type Handles = Partial<Record<PayMethod, string>>;
export interface FeeForm { amountCents: number; covers: string; payByDays: (typeof PAY_BY_DAYS)[number]; refundLine: RefundLine; methods: PayMethod[]; handles: Handles; }
export type FeeFormResult = { ok: true; form: FeeForm } | { ok: false; errors: Partial<Record<keyof FeeForm | PayMethod, string>> };
export function parseFeeForm(body: Record<string, unknown>): FeeFormResult;
/** The stored form of a handle, or undefined when it is not one. */
export function normalizeHandle(method: PayMethod, raw: string): string | undefined;
/** A link that opens the app, where one exists. Built from validated parts only. */
export function payLink(method: PayMethod, handle: string, amountCents: number, note: string): string | undefined;
export function dollars(amountCents: number): string; // 1500 -> '$15', 1550 -> '$15.50'
export function payByDate(eventLocalDay: string, payByDays: number): string; // 'YYYY-MM-DD'
```

Handle shapes: Venmo `@?[A-Za-z0-9_-]{5,30}` stored without `@`; PayPal `(https?://)?(www\.)?paypal\.me/` optional then `[A-Za-z0-9]{1,20}`, stored as the name; Zelle an email of at most 100 characters or a US phone stored as 10 digits; Cash App `\$?[A-Za-z][A-Za-z0-9_]{0,19}` stored without `$`.

Links: Venmo `https://venmo.com/?txn=pay&audience=private&recipients=<name>&amount=<d.dd>&note=<encoded note>`; PayPal `https://paypal.me/<name>/<d.dd>USD`; Zelle and Cash App `undefined`.

- [ ] **Step 1: Write the failing tests.** `payCode.test.ts`:
  - `a code has four characters from the alphabet, a letter and a digit`: 2,000 draws all match `isPayCode`.
  - `a draw with no digit is redrawn`: an injected `randomInt` that first yields `BCDF` then `B2DF` returns `B2DF`.
  - `noteFor('K7Q2') === '1.5GA K7Q2'`.
  - `codesIn` cases: `'1.5GA K7Q2'` gives `['K7Q2']`; `'1.5ga m7wg thanks!'` gives `['M7WG']`; `'k7q2'` gives `['K7Q2']`; `'1.5GAK7Q2'` gives `['K7Q2']`; `'noodles'`, `'TYSM'`, `'2026'`, `'thanks K7Q2X'`, `''` give `[]`; `'K7Q2 and B9HS'` gives both.
  - `a slug has six characters from its alphabet`.
  `feeRules.test.ts`:
  - `parseFeeForm` accepts `{ amount: '15', covers: 'Hot pot and drinks', payBy: '2', refund: 'until-pay-by', venmo_on: 'on', venmo: '@sample-dee' }` with `amountCents === 1500`, `methods` equal to `['venmo']`, `handles.venmo === 'sample-dee'`.
  - Refused, each with an error on the named field: amount `'0'`, `'0.50'`, `'201'`, `'15.555'`, `'abc'`, `'1e3'`; covers empty and 81 characters; payBy `'4'`; refund `'maybe'`; no method ticked; a ticked method with an empty or malformed handle.
  - `normalizeHandle`: `('venmo', '@Sample-Dee')` gives `'Sample-Dee'`; `('paypal', 'https://paypal.me/sampledee')` gives `'sampledee'`; `('zelle', '(555) 010-0100')` gives `'5550100100'`; `('cashapp', '$sampledee')` gives `'sampledee'`; `('venmo', 'a b')`, `('paypal', 'paypal.me/x/y')`, `('venmo', 'x"><script>')` give `undefined`.
  - `payLink('venmo', 'sample-dee', 1500, '1.5GA K7Q2')` equals `https://venmo.com/?txn=pay&audience=private&recipients=sample-dee&amount=15.00&note=1.5GA%20K7Q2`; PayPal equals `https://paypal.me/sampledee/15.00USD`; Zelle and Cash App are `undefined`.
  - `payByDate('2026-12-11', 2) === '2026-12-09'`; `dollars(1500) === '$15'`; `dollars(1550) === '$15.50'`.
- [ ] **Step 2: Run** `yarn test tst/lib/fees`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** `codesIn`: upper-case the note, remove the tag `1.5GA` wherever it appears, split on anything outside `[A-Z0-9]`, keep tokens that pass `isPayCode`.
- [ ] **Step 4: Run** `yarn test tst/lib/fees`. Expected: PASS.
- [ ] **Step 5: Commit** `Event fees: fee rules, handles and payment codes`.

### Task B2: The store

**Files:**
- Create: `src/lib/repositories/postgresEventFeeRepository.ts`
- Test: `tst/integration/postgresEventFeeRepository.test.ts`

**Interfaces:**
- Consumes: `Handles`, `PayMethod`, `RefundLine`, `newPayCode`, `newSlug` (Task B1).
- Produces:
```ts
export type PaymentState = 'unpaid' | 'says_paid' | 'paid' | 'refunded';
export type FeeAction = 'set' | 'change' | 'remove' | 'open' | 'say_paid' | 'unsay' | 'confirm' | 'mark_paid' | 'undo' | 'refund' | 'statement_tick' | 'handles_delete' | 'hand_tracking' | 'take_tracking';
/** `trackerMemberId` is who ticks besides the host: null (the host alone) until the host hands tracking to a co-host (Task C1). */
export interface EventFee { id: string; slug: string; meetupEventId: string; hostMemberId: string; trackerMemberId: string | null; amountCents: number; covers: string; payByDays: number; refundLine: RefundLine; methods: PayMethod[]; eventStart: Date; state: 'active' | 'removed'; }
export interface FeePayment { feeId: string; meetupMemberId: string; code: string; state: PaymentState; method: PayMethod | 'cash' | null; people: number; amountCents: number | null; openedAt: Date | null; saidAt: Date | null; settledAt: Date | null; }

export async function ensureEventFeeSchema(pool: pg.Pool, options?: DashboardTransactionOptions): Promise<void>;
export class PostgresEventFeeRepository {
  static instance(): Promise<PostgresEventFeeRepository>;
  handlesOf(hostMemberId: string): Promise<Handles>;
  saveHandles(hostMemberId: string, handles: Handles): Promise<void>;
  deleteHandles(hostMemberId: string): Promise<void>;
  feeForEvent(meetupEventId: string): Promise<EventFee | undefined>;
  feeBySlug(slug: string): Promise<EventFee | undefined>;
  feesOfHost(hostMemberId: string): Promise<EventFee[]>;
  /** Creates or changes the event's fee. Throws FeeOwnerError when another host owns it. */
  setFee(input: Omit<EventFee, 'id' | 'slug' | 'state' | 'trackerMemberId'>, actor: string): Promise<EventFee>;
  removeFee(feeId: string, actor: string): Promise<void>;
  /** The attendee's row, created with a fresh code on first use. Records 'open' once. */
  openPayment(feeId: string, meetupMemberId: string, people: number): Promise<FeePayment>;
  paymentsOf(feeId: string): Promise<FeePayment[]>;
  auditOf(feeId: string): Promise<Array<{ action: FeeAction; actor: string; meetupMemberId: string | null; detail: string | null; at: Date }>>;
  purge(now: Date): Promise<{ fees: number; auditRows: number }>;
}
export class FeeOwnerError extends Error {}
```

Tables (all ids checked with the same SQL patterns `postgresEventRequestRepository.ts` uses): `host_pay_handles` (host member id primary key, four nullable text columns each with a length check, `updated_at`); `event_fees` (`slug` unique, `meetup_event_id` unique, `tracker_member_id` nullable with the member id check and a check that it differs from the host, amount check 100 to 20000, covers length 1 to 80, `pay_by_days` in the allowed set, `refund_line` and `state` enumerated, `methods TEXT[]`, `event_start TIMESTAMPTZ`); `event_fee_payments` (primary key fee and member, `code` unique with a check against the code pattern, `state` enumerated, `people` 1 to 11, the three times); `event_fee_events` (append-only, the same trigger pattern as `event_request_events`; `detail` at most 200 characters).

- [ ] **Step 1: Write the failing tests:**
  - `the schema can be ensured twice`.
  - `handles round-trip and delete`.
  - `setFee creates with a slug, then changes in place`: same `id` and `slug` after a second call by the same host; two audit rows, `set` then `change`.
  - `another host cannot take over a fee`: second call with a different `hostMemberId` rejects with `FeeOwnerError`; the row is unchanged.
  - `openPayment gives one code per attendee and keeps it`: two calls return the same code; one `open` audit row.
  - `codes are unique across events`: with `newPayCode` stubbed to return `K7Q2`, `K7Q2`, `B9HS`, a second attendee on another fee gets `B9HS`.
  - `ten collisions in a row fail loudly`: rejects, no row written.
  - `the audit table refuses UPDATE and DELETE`.
  - `the audit never holds a handle`: after `saveHandles` and `setFee`, no `detail` contains the handle text.
  - `purge removes fees whose event_start is over 90 days old, with their payments, and audit rows over 365 days old`; a fee 89 days old stays.
  - `a malformed member id is refused before any query`.
- [ ] **Step 2: Run** `yarn test:integration tst/integration/postgresEventFeeRepository.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** `openPayment` retries a unique violation on `code` up to 10 times. The purge is called from the announce scheduler's tick (`src/lib/hosts/announceTick.ts`), at most once a day.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `Event fees: the store, with an append-only trail`.

### Task B3: Reading RSVPs with guests

**Files:**
- Modify: `src/lib/client/meetup/queries.ts` (`getEventRsvps` selects `guestsCount`), `src/lib/client/meetup/types.ts`, `tst/fixtures/gqlExtFields.ts` (add `guestsCount` to `Rsvp`)
- Create: `src/lib/fees/rsvpRead.ts`
- Test: `tst/lib/fees/rsvpRead.test.ts`, the existing `tst/lib/client` query-shape tests

**Interfaces:**
- Produces:
```ts
export type RsvpStanding = { status: 'going'; people: number; guestsKnown: boolean } | { status: 'waitlist' } | { status: 'none' };
export interface EventRsvps { standingOf(meetupMemberId: string): RsvpStanding; going: Array<{ meetupMemberId: string; name: string; people: number }>; waitlist: Array<{ meetupMemberId: string; name: string }>; hostIds: string[]; title: string; startsAt: Date; eventUrl: string; }
/** Fresh from Meetup, kept 60 seconds per event. Rejects when Meetup cannot answer; a rejection is not kept. */
export function eventRsvpReader(read: (meetupEventId: string) => Promise<EventRsvps>, options?: { now?: () => number; ttlMs?: number }): (meetupEventId: string) => Promise<EventRsvps>;
```

`EventRsvps` is the RSVP source interface (lead's reading of the owner's note): `payView`, `buildPaidList` and `matchRows` take an `EventRsvps` and never import a Meetup client or type. `eventRsvpReader` takes the `read` function as its argument, so Meetup is one implementation, wired only in `hostDeps.ts`. When the group's own site holds RSVPs, a second `read` is written and nothing under `src/lib/fees/` or the pay pages changes. A test in `rsvpRead.test.ts` asserts no file under `src/lib/fees/` imports from `src/lib/client/meetup/`.

`Rsvp.guestsCount` passes schema validation on gql-ext (checked token-free on 2026-12-23). Whether it carries real numbers for the organizer credential is unknown: `guestsKnown` is false when the field is `null` or missing, and pages then say "times the people you bring" (spec D26).

- [ ] **Step 1: Write the failing tests:** `two reads inside 60 seconds call Meetup once`; `a read after 60 seconds calls again`; `a failed read is not kept and rejects`; `people is 1 plus guestsCount`; `a null guestsCount gives people 1 and guestsKnown false`; `a member on neither list has status 'none'`.
- [ ] **Step 2: Run** `yarn test tst/lib/fees/rsvpRead.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, and the production reader in `src/web/host/hostDeps.ts` using `withOrganizerMeetup`, `getEventForAnnounce` and `getEventRsvps` with `rsvpStatus: ['YES', 'WAITLIST']`, as `othersRsvped` in `src/web/host/hostServices.ts` does.
- [ ] **Step 4: Run** `yarn test tst/lib/fees tst/lib/client`. Expected: PASS.
- [ ] **Step 5: Commit** `Event fees: live RSVPs with guest counts`.

### Task B4: The set-fee page and the description text

**Files:**
- Create: `src/web/host/feePages.ts`, `src/web/host/feeRoutes.ts`
- Modify: `src/web/host/hostRouter.ts` or `hostPages.ts` (register the routes where the other host pages are registered), `src/web/host/hostScripts.ts` (`FEE_PREVIEW_SCRIPT`), `src/web/siteStyle.ts` (styles)
- Test: `tst/web/host/feePages.test.ts`, `tst/web/host/feePreviewScript.test.ts`

**Interfaces:**
- Consumes: Tasks B1-B3; `ownUpcoming` from the existing host events deps to prove the viewer hosts the event.
- Produces:
```ts
export interface FeeRouteDeps { fees: () => Promise<PostgresEventFeeRepository>; rsvps: (meetupEventId: string) => Promise<EventRsvps>; features: FeatureService; audit: (entry: LogEntry) => Promise<unknown>; origin: string; now?: () => Date; }
export function registerFeeRoutes(protectedRouter: Router, deps: FeeRouteDeps): void;
// Routes, all host-only, 404 without the flag:
//   GET  /fee?event=<id>          the set-fee page (mockup fees-01)
//   POST /fee                     save; 303 to /fee/tell?event=<id>
//   POST /fee/remove              remove
//   GET  /fee/tell?event=<id>     the description text (mockup fees-06)
//   POST /fee/handles/delete      delete my saved handles
export function feeTemplates(fee: EventFee, handles: Handles, payUrl: string, payBy: string): { linkOnly: string; everything: string; reminder: string };
```

- [ ] **Step 1: Write the failing tests** in `feePages.test.ts` (host signed in through the harness, fakes for the store and RSVPs):
  - `404 without the flag`, for all five routes.
  - `a host who does not host the event gets 404`, GET and POST.
  - `a member and an attendee get 403`.
  - `the page pre-fills saved handles and the request's fee answer` (the second once Task D1 lands; until then, saved handles only).
  - `saving stores the fee, saves the handles, writes an audit line without the handle, and redirects to /host/fee/tell`: the `audit` call's text contains the amount and the event title and does not contain `sample-dee`.
  - `a bad form re-renders with the message beside its field and keeps what was typed`.
  - `a co-host cannot change the owner's fee`: 403 with "Only the host who set this fee can change it."
  - `the page states the rules`: contains "The group never holds it" and "shared costs".
  - `feeTemplates`: `linkOnly` contains the pay URL and the amount and does not contain any handle; `everything` contains each ticked handle and the pay URL; `reminder` contains the pay URL and no name.
  - `the tell page marks Link only as Recommended and warns that the other makes the handle public`.
  - `deleting handles removes them and records handles_delete`.
- [ ] **Step 2:** `feePreviewScript.test.ts` (jsdom, as `tst/web/host/calendarViewScript.test.ts`): typing `20` in the amount field changes the preview's amount to `$20`; unticking Venmo removes its pill; without the script the preview shows the saved values.
- [ ] **Step 3: Run** `yarn test tst/web/host/feePages.test.ts tst/web/host/feePreviewScript.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement** to the mockup. The preview shows a sample code (`K7Q2`), never a real one.
- [ ] **Step 5: Run** `yarn test tst/web/host`. Expected: PASS.
- [ ] **Step 6: Commit** `Event fees: set a fee, and text for the event description`.

### Task B5: The pay page

**Files:**
- Create: `src/lib/fees/payView.ts`, `src/web/host/payPage.ts`
- Modify: `src/web/host/feeRoutes.ts` (`registerPayRoutes`), `src/web/host/hostRouter.ts` (mount before the session gate; add `/pay/said` and `/pay/unsay` to `ATTENDEE_PATHS` and `MEMBER_PATHS`), `src/web/publicRoutes.ts` (`/pay/:slug` redirects 302 to `/host/pay/:slug`), `src/web/host/hostDeps.ts` (widen `attendees`)
- Test: `tst/lib/fees/payView.test.ts`, `tst/web/host/payPage.test.ts`

**Interfaces:**
- Consumes: Tasks A2, B1-B3.
- Produces:
```ts
export type PayView =
  | { kind: 'not-found' }
  | { kind: 'removed'; event: EventHeader }
  | { kind: 'signed-out'; event: EventHeader; amountCents: number; covers: string }
  | { kind: 'unavailable'; event?: EventHeader }
  | { kind: 'not-going'; event: EventHeader; amountCents: number }
  | { kind: 'waitlist'; event: EventHeader; amountCents: number }
  | { kind: 'host-preview'; event: EventHeader; fee: EventFee; handles: Handles }
  | { kind: 'pay'; event: EventHeader; fee: EventFee; handles: Handles; code: string; people: number; guestsKnown: boolean; totalCents: number; payment: FeePayment };
export interface EventHeader { title: string; startsAt: Date; hostName: string; eventUrl: string; }
export interface PayViewDeps { fees: Pick<PostgresEventFeeRepository, 'feeBySlug' | 'handlesOf' | 'openPayment'>; rsvps: (meetupEventId: string) => Promise<EventRsvps>; visible: (viewerId: string | undefined, hostId: string) => Promise<boolean>; }
export async function payView(deps: PayViewDeps, slug: string, viewer: { meetupMemberId: string } | undefined): Promise<PayView>;
// Routes:
//   GET  /host/pay/:slug   outside the session gate; reads the session if there is one
//   POST /host/pay/said    inside the gate: slug and method in the body
//   POST /host/pay/unsay   inside the gate
```

Only the `pay` and `host-preview` kinds carry `handles`. The page function takes a `PayView`, so no other state can render one.

- [ ] **Step 1: Write the failing tests** in `payView.test.ts`:
  - `unknown slug`: `not-found`. `flag hidden for viewer and host`: `not-found`.
  - `no viewer`: `signed-out`, and the returned object has no `handles` or `code` key.
  - `viewer going`: `pay`, with the code from `openPayment`, `totalCents === amountCents * people`.
  - `viewer going with one guest`: `people === 2`, total doubled.
  - `guest count unknown`: `guestsKnown === false`, `totalCents === amountCents`.
  - `viewer on the waitlist`: `waitlist`; `openPayment` was not called.
  - `viewer who never RSVP'd`: `not-going`; `openPayment` was not called.
  - `viewer who opened it while going, then changed to no`: `not-going`, no handles.
  - `Meetup read rejects`: `unavailable`; no handles; `openPayment` was not called.
  - `the fee's host`: `host-preview`; `openPayment` was not called.
  - `a removed fee`: `removed`.
  - `handles the host has deleted`: `pay` with empty handles; the page says the host has not added a way to pay yet.
  `payPage.test.ts`:
  - `signed out`: 200; contains the amount, "Sign in with Meetup to see how to pay" and a link to `/host/auth/meetup/start?next=%2Fhost%2Fpay%2Fk3x9mm`; the HTML does not contain `sample-dee` or any string matching the code pattern.
  - `the three headers`: `Cache-Control: no-store`, `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer`, in every state.
  - `signed in and going`: three numbered steps; one method panel shown, the others reachable by a plain link `?app=paypal` so it works without scripts; the Venmo button's `href` equals `payLink(...)`; Zelle shows no link and the text "No link exists for Zelle"; Cash App shows Copy only.
  - `the note warning`: contains "put nothing else in the note".
  - `already paid`: with payment state `paid`, the page shows "Paid." and the date, and the details are inside a closed `<details>`.
  - `waitlist`: contains "You're on the waitlist. Don't pay yet"; no handle in the HTML.
  - `not going`: contains "RSVP on Meetup first"; no handle.
  - `unavailable`: 503 and "We can't check your RSVP right now"; no handle.
  - `I've paid`: POST `/host/pay/said` with a valid CSRF token and `method=venmo` sets `says_paid`, writes `say_paid`, redirects 303 back; without CSRF 403; when not going 403 and nothing written.
  - `taking it back`: POST `/host/pay/unsay` returns the row to `unpaid`; after the host confirmed it answers 409 and changes nothing.
  - `an attendee session can post`: both POSTs succeed with role `attendee`.
  - `the short address`: GET `/pay/k3x9mm` redirects 302 to `/host/pay/k3x9mm`; `/pay/NOPE` is 404.
  - `rate limit`: the 61st GET from one IP inside a minute answers 429.
  - `the refund line and "The group does not hold or handle this money" are on the page`.
- [ ] **Step 2: Run** `yarn test tst/lib/fees/payView.test.ts tst/web/host/payPage.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Set `FEATURES['event-fees'].built` to true and replace the testers-only body of `attendeeAdmission` (both held back in PR A by the lead's security review). Requirement, in the owner's words: "when we are coming from a payment link, then we should automatically forward to the payment link after signing in". So `landing()` in `hostRouter.ts` sends an attendee and a member on to the pay path they came from (PR A lands them on `/host/attendee` and Home, because the pay path was a 404), with a test for each. `visible` is `features.enabled('event-fees', viewer)` or `features.enabled('event-fees', { meetupMemberId: hostId, leadership: false })`. The production `attendees` (Task A2) becomes: the pay path's slug has a fee, and `visible` for that member and that fee's host.
- [ ] **Step 4: Run** `yarn test tst/web/host tst/lib/fees tst/web/publicRoutes.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `Event fees: the pay page`.

### Task B6: PR B wrap-up

- [ ] **Step 1:** Screenshots of set-fee, the description text and the four pay states (desktop, 390px, light, dark) under `docs/screenshots/<date>-event-fees-b/`, made-up data.
- [ ] **Step 2: Run** lint, `yarn test`, the type check and the integration tests. Expected: all pass.
- [ ] **Step 3:** The PR description lists hand checks 1-9, 12 and 13 from the spec and says the flag stays at Leadership or Beta until they pass. Check 8 (a real RSVP with a guest) decides whether `guestsKnown` is ever true; record the answer in the PR.

---

## PR C: the paid list

### Task C1: Ticking, undoing, refunding

**Files:**
- Modify: `src/lib/repositories/postgresEventFeeRepository.ts`
- Test: `tst/integration/postgresEventFeeRepository.test.ts`

**Interfaces:**
- Produces:
```ts
export type TickResult = { ok: true; payment: FeePayment } | { ok: false; reason: 'stale' | 'not-found' | 'not-tracker' };
/** `actor` is whoever pressed the button: the fee's host or the current tracker. The store refuses any other actor. */
export interface TickInput { feeId: string; meetupMemberId: string; actor: string; expect: PaymentState; method?: PayMethod | 'cash'; people?: number; amountCents?: number; }
// on PostgresEventFeeRepository
confirm(input: TickInput): Promise<TickResult>;      // says_paid -> paid
markPaid(input: TickInput): Promise<TickResult>;     // unpaid -> paid; creates the row (with a code) for someone who never opened the page
undo(input: TickInput): Promise<TickResult>;         // paid -> the state before it; refunded -> paid
markRefunded(input: TickInput): Promise<TickResult>; // paid -> refunded
/** Rows of active fees this member tracks: their own, and those handed to them. */
saysPaidCounts(memberId: string): Promise<Array<{ meetupEventId: string; count: number }>>;
/** Who may tick for this fee right now: the host, plus the tracker when there is one. */
mayTick(fee: EventFee, memberId: string): boolean;
/** The fee's host hands tracking to a co-host, or takes it back with `null`. Only `actor === fee.hostMemberId` is accepted. Records 'hand_tracking' or 'take_tracking'. */
setTracker(feeId: string, actor: string, trackerMemberId: string | null): Promise<{ ok: true; fee: EventFee } | { ok: false; reason: 'not-host' | 'not-found' }>;
feesTrackedBy(memberId: string): Promise<EventFee[]>;
```

Each change is one `UPDATE ... WHERE state = $expect` plus its audit row in one transaction. `stale` means the row was not in the expected state. The same statement checks that `actor` is the fee's host or its current tracker (owner: "Let the host decide who keeps track of payments."), so a co-host whose tracking was taken back a moment ago changes nothing (`not-tracker`). The store does not know who is a co-host of the event: the route checks that against `EventRsvps.hostIds` before calling `setTracker` (Task C3).

- [ ] **Step 1: Write the failing tests:**
  - `confirm moves says_paid to paid and records who and when`.
  - `markPaid creates a row for someone who never opened the page`.
  - `undo of a confirmed row returns it to says_paid; undo of a hand tick returns it to unpaid`.
  - `markRefunded then undo returns to paid`.
  - `a stale expect changes nothing`: `confirm` with `expect: 'says_paid'` on a `paid` row gives `{ ok: false, reason: 'stale' }` and no audit row.
  - `two confirms at once`: `Promise.all` of two; exactly one `ok`, exactly one audit row.
  - `every change writes one audit row with the actor`: actions `confirm`, `mark_paid`, `undo`, `refund` appear once each after one of each.
  - `the amount recorded at tick time survives a later fee change`.
  - `saysPaidCounts counts only says_paid rows of active fees that member hosts or tracks`.
  - `the host hands tracking to a co-host and takes it back`: `setTracker` by the host sets and clears `trackerMemberId`; audit rows `hand_tracking` then `take_tracking`, each with the host as actor and the co-host as the member.
  - `only the fee's host can hand tracking over`: `setTracker` by the tracker, or by anyone else, gives `not-host` and writes nothing.
  - `the tracker can tick, and every tick names them`: `confirm` with the tracker as `actor` succeeds and its audit row's actor is the tracker, not the host.
  - `someone who is neither host nor tracker cannot tick`: `not-tracker`, no change, no audit row.
  - `a tick after tracking was taken back does nothing`: `setTracker(null)` then `confirm` by the former tracker gives `not-tracker`.
  - `the host can still tick while a co-host tracks`.
- [ ] **Step 2: Run** `yarn test:integration tst/integration/postgresEventFeeRepository.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `Event fees: tick, undo and refund, each on the record`.

### Task C2: The five groups

**Files:**
- Create: `src/lib/fees/paidList.ts`
- Test: `tst/lib/fees/paidList.test.ts`

**Interfaces:**
- Produces:
```ts
export type PaidGroup = 'says-paid' | 'not-paid' | 'paid' | 'paid-not-going' | 'waitlist';
export interface PaidRow { meetupMemberId: string; name: string; group: PaidGroup; pill: 'Says paid' | 'Not paid' | 'Not opened yet' | 'Paid' | 'Paid, not going' | 'Refunded' | 'Waitlist'; people: number; amountCents: number; method: string | null; when: Date | null; action: 'confirm' | 'mark-paid' | 'undo' | 'mark-refunded' | null; expect: PaymentState; }
export interface PaidList { groups: Record<PaidGroup, PaidRow[]>; peoplePaid: number; peopleGoing: number; paidCents: number; expectedCents: number; }
export function buildPaidList(fee: EventFee, payments: FeePayment[], rsvps: EventRsvps | undefined): PaidList;
```

Order inside a group: says-paid oldest first; not-paid "Not paid" (opened) before "Not opened yet", then by name; paid by `settledAt`. The host and other hosts of the event are left out of not-paid. The totals count this event only. With `rsvps` undefined (Meetup unreachable) every stored row is listed under its payment state, names fall back to "Member", and not-paid holds only people who opened the page.

- [ ] **Step 1: Write the failing tests:** one fixture with twelve going (one with a guest), two waitlisted, one paid row whose member is no longer going, giving exactly: says-paid 2, not-paid 3 (one "Not paid", two "Not opened yet"), paid 7, paid-not-going 1, waitlist 2; `peoplePaid === 7`, `peopleGoing === 12`; `expectedCents` equals the fee times going people including the guest; the row with a guest shows `people === 2` and twice the amount; each group's `action` is `confirm`, `mark-paid`, `undo`, `mark-refunded`, `null`; a `refunded` row sits in paid-not-going with pill "Refunded" and action `undo`; a `says_paid` member who left sits in paid-not-going with action `null`; event hosts are absent; the `rsvps === undefined` case.
- [ ] **Step 2: Run** `yarn test tst/lib/fees/paidList.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `Event fees: who paid, in five groups`.

### Task C3: The paid list page

**Files:**
- Create: `src/web/host/paidListPage.ts`
- Modify: `src/web/host/feeRoutes.ts`, `src/web/host/hostScripts.ts` (`PAID_LIST_SCRIPT`), `src/web/siteStyle.ts`
- Test: `tst/web/host/paidListPage.test.ts`, `tst/web/host/paidListScript.test.ts`

**Interfaces:**
- Consumes: Tasks C1, C2.
- Produces: `GET /host/fee/paid?event=<id>`; `POST /host/fee/paid/tracker` with body `event` and `tracker` (a co-host's member id, or empty to take tracking back), host of the fee only; `POST /host/fee/paid/tick` with body `member`, `action`, `expect`, `event`, optional `method`. A normal post answers 303 back to the list with `#row-<n>` (a row index, not a member id) and a status message. A post carrying `Accept: application/json` answers `{ ok, rowHtml, group, counts, message }`.

- [ ] **Step 1: Write the failing tests** in `paidListPage.test.ts`:
  - `404 without the flag; 404 for a host who neither owns the fee nor tracks it; 403 for members and attendees; leadership who is not the owner or tracker gets 404`.
  - `who keeps track`: the fee's host sees "You keep track of who paid" and a form listing the event's other hosts (from `EventRsvps.hostIds`), with none when there are no co-hosts; choosing one posts to `/host/fee/paid/tracker`, redirects back, and the page then says "<name> keeps track of who paid" with a "Take it back" button.
  - `only a listed co-host can be handed tracking`: a posted member id that is not in `hostIds` (an attendee, a stranger, the host themself) answers 400 and changes nothing; with Meetup unreachable the hand-over answers 503 and changes nothing (a failed read is never "is a co-host"), while taking it back still works.
  - `a co-host cannot hand tracking on or take it`: POST by the tracker, or by a co-host who was not handed it, answers 404.
  - `the tracker sees the list and can tick`: 200 for the tracker; a tick by them succeeds; the page shows them no link to the set-fee or handles pages, and `POST /host/fee` by them still answers 403.
  - `a co-host who was not handed tracking gets 404 on the list and on a tick`.
  - `after tracking is taken back the former tracker gets 404 on the list and their tick changes nothing`.
  - `the fee's host can open the trail of who ticked what`: a closed `<details>` listing each tick with the name of who made it and when; shown to the host only.
  - `groups appear in the order says paid, not paid, paid, paid no longer going, waitlist, with counts in the headings`.
  - `one button per row and the pill sits beside the name`: each row has exactly one `<button>` or none (waitlist).
  - `wording`: a paid row's detail line reads like `$15 · Venmo · Dec 4` and no row contains the text "paid Venmo"; pills are exactly the seven in `PaidRow['pill']`.
  - `each button is a form with a CSRF field`, so it works without scripts.
  - `a tick redirects back and the row has moved`.
  - `a stale tick`: answers 409 on JSON, and on a normal post redirects with "That row already changed. Nothing was done."
  - `a tick for someone not on the list is 404`; `a tick without CSRF is 403`.
  - `Mark paid offers the method` (Venmo, PayPal, Zelle, Cash App, Cash) and stores it.
  - `the reminder text names nobody`.
  - `Meetup unreachable`: 200, a notice "We can't reach Meetup right now, so this shows only what is saved here", stored rows listed.
  - `no handle of the host and no payment code appears on the page`.
  `paidListScript.test.ts` (jsdom):
  - `pressing Confirm sends one request and disables only that button`.
  - `on success the row's HTML is replaced, it moves under Paid, and the heading counts change`.
  - `a second press while saving sends nothing`.
  - `on failure the button returns and the message is shown in the live region`.
  - `with prefers-reduced-motion no animation class is added`.
  - `the toast's Undo posts the undo action`.
- [ ] **Step 2: Run** `yarn test tst/web/host/paidListPage.test.ts tst/web/host/paidListScript.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** to mockup `fees-05-paid-list-b-grouped-v2`: the saving state on the button only, the pill turning green with the tick, the row glow, the move, about a third of a second in all. The "who keeps track" line and the trail are not in the mockup: they go on the decision board's Design tab as a D card before this task is built.
- [ ] **Step 4: Run** `yarn test tst/web/host`. Expected: PASS.
- [ ] **Step 5: Commit** `Event fees: the paid list`.

### Task C4: Home

**Files:**
- Modify: `src/web/host/cohostHome.ts` (the strip under each event), `src/web/host/hostPages.ts` (Needs you)
- Test: `tst/web/host/hostPages.test.ts`, `tst/web/host/feeHome.test.ts`

- [ ] **Step 1: Write the failing tests:**
  - `an event with a fee shows "$15 fee · 7 of 12 paid", "2 say they paid" and a Paid list link, above the co-host line`.
  - `a co-host who was handed tracking sees the same line and link for that event, without a link to change the fee`; a co-host who was not sees "$15 fee" and no counts or link.
  - `an event without one shows "No fee" and an "Add a fee" link to /host/fee?event=<id>`.
  - `Needs you gains "2 people say they paid for <title>" with a Check link`, and the nav badge counts it, for the fee's host and for the co-host who tracks it.
  - `without the flag Home is byte-for-byte what it was`.
  - `the fee store failing leaves Home working, with no fee line`.
  - `no line anywhere adds up money across events`.
- [ ] **Step 2: Run** `yarn test tst/web/host/feeHome.test.ts tst/web/host/hostPages.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** to mockup `fees-02-home-fee-a-strip`. The paid count on Home comes from stored rows only (no Meetup read per event on Home); "of 12" is shown only when the 60-second cache already holds that event.
- [ ] **Step 4: Run** lint, `yarn test`, the type check, the integration tests. Expected: all pass.
- [ ] **Step 5: Commit** `Event fees: the fee line on Home`. Screenshots under `docs/screenshots/<date>-event-fees-c/`. PR hand checks: 10 and 13.

---

## PR D: the request field and leadership's list

### Task D1: A fee question in the event request

**Files:**
- Modify: `src/lib/hosts/eventRequest.ts` (`RequestForm`, `parseRequestForm`), `src/lib/repositories/postgresEventRequestRepository.ts` (two columns), `src/web/host/createPage.ts` (the form), `src/web/routes/hostRequests.ts` (show it in review), `src/lib/hosts/requestPost.ts` (the Discord post says "Fee: $15 (hot pot and drinks)")
- Test: `tst/lib/hosts/eventRequest.test.ts`, `tst/integration/postgresEventRequestRepository.test.ts`, `tst/web/host/createPage.test.ts`, `tst/lib/hosts/requestPost.test.ts`

**Interfaces:**
- Produces: `RequestForm` gains `feeCents: number | null` and `feeCovers: string | null`; columns `fee_cents INTEGER CHECK (fee_cents BETWEEN 100 AND 20000)` and `fee_covers TEXT CHECK (length(fee_covers) BETWEEN 1 AND 80)`, both nullable, added with `ADD COLUMN IF NOT EXISTS`.

- [ ] **Step 1: Write the failing tests:** `no fee ticked parses to null, null`; `fee ticked with 15 and a covers line parses to 1500`; `fee ticked with no amount, or an amount outside $1 to $200, or no covers line, is an error on that field`; `an old row without the columns reads as null`; `the review page and the Discord post show the fee when there is one and nothing when there is none`; `the form field is absent without the flag, and old submissions still parse`.
- [ ] **Step 2: Run** `yarn test tst/lib/hosts tst/web/host/createPage.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** After publishing, `GET /host/fee?event=<id>` pre-fills amount and covers from the request (extends the Task B4 test named there).
- [ ] **Step 4: Run** the unit and integration tests. Expected: PASS.
- [ ] **Step 5: Commit** `Event requests ask whether there is a fee`.

### Task D2: Meetup's own fee setting, for upcoming events

**Files:**
- Modify: `src/lib/client/meetup/queries.ts` (new `getGroupEventFees`), `src/lib/client/meetup/types.ts`, `src/lib/client/meetup/gqlClient.ts` (`getUpcomingEventFees`)
- Test: `tst/lib/client/meetup/eventFees.test.ts` (nock), the fixture check against `tst/fixtures/gqlExtFields.ts`

**Interfaces:**
- Produces:
```ts
export interface MeetupFeeEvent { id: string; title: string; dateTime: string; eventUrl: string; hostIds: string[]; feeSettings: { amount: number; currency: string } | null; }
// on the organizer client
getUpcomingEventFees(): Promise<MeetupFeeEvent[]>; // all pages of upcoming events; rejects when Meetup cannot answer
```

The query selects `id title dateTime eventUrl eventHosts { member { id } } feeSettings { amount currency }` inside `groupByUrlname.events`. That selection passes gql-ext validation (checked token-free on 2026-12-23). What the organizer credential actually receives is unknown until the running app asks.

Owner (Hai): "Our group doesn't actually use Meetup's own payment system. We just use it to mark payments." So this read is one input to Task D3's list and nothing else calls it. No pay page, paid list or fee depends on `feeSettings`; if the field is empty for every event, or the read fails, the feature works unchanged.

- [ ] **Step 1: Write the failing tests:** `every selected field exists in GQL_EXT_TYPES`; `an event with feeSettings null is returned with null`; `an amount sent as a string is read as a number`; `two pages are joined`; `a GraphQL error rejects and returns no partial list`.
- [ ] **Step 2: Run** `yarn test tst/lib/client/meetup/eventFees.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `yarn test tst/lib/client`. Expected: PASS.
- [ ] **Step 5: Commit** `Read Meetup's own fee setting for upcoming events`.

### Task D3: Leadership's list

**Files:**
- Create: `src/lib/fees/feeOverview.ts`, `src/web/routes/eventFees.ts`
- Modify: `src/lib/reports/dashboardPaths.ts` (`DASHBOARD_PATHS`: add `eventFees: '/event-fees'`), `src/web/dashboardRouter.ts` (register), the staff nav
- Test: `tst/lib/fees/feeOverview.test.ts`, `tst/web/routes/eventFees.test.ts`

**Interfaces:**
- Consumes: `getUpcomingEventFees` (D2), `PostgresEventFeeRepository` (B2), the request columns (D1).
- Produces:
```ts
export type FeeSource = 'site' | 'meetup' | 'request';
export interface FeeOverviewRow { meetupEventId: string | null; title: string; startsAt: Date; hostName: string; amountCents: number | null; covers: string | null; sources: FeeSource[]; note: string | null; }
export function buildFeeOverview(input: { siteFees: EventFee[]; meetup: MeetupFeeEvent[] | undefined; requests: Array<{ title: string; startLocal: string; hostName: string; feeCents: number; feeCovers: string; meetupEventId: string | null }>; now: Date }): { rows: FeeOverviewRow[]; meetupUnavailable: boolean };
```

The owner (Hai) confirmed this list: all three sources (site, Meetup, request), no handles or totals.

- [ ] **Step 1: Write the failing tests** in `feeOverview.test.ts`: `an event with a site fee and Meetup's setting is one row with both sources`; `amounts that differ get the note "Meetup says $20, the site says $15"`; `a request with a fee and no site fee is a row with source request and the note "The host said there is a fee but has not set one up"`; `past events are left out`; `rows are in date order`; `meetup undefined sets meetupUnavailable and keeps the site rows`; `the result has no total and no count of money`.
  In `eventFees.test.ts`: `leadership sees the page; a moderator without leadership gets the staff gate's usual refusal`; `the page contains no handle, no payment code, no paid count and no sum` (assert the HTML has none of the fixture's handles and no `$` figure other than the per-person amounts); `the page says at the top that a fee collected through a description alone cannot be seen here`; `Meetup unavailable shows a notice and the site rows`; `404 without the flag`.
- [ ] **Step 2: Run** `yarn test tst/lib/fees/feeOverview.test.ts tst/web/routes/eventFees.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The Meetup read is kept 10 minutes with the dashboard's `timedCache`. Each site fee row links to the event on Meetup, not to the paid list.
- [ ] **Step 4: Run** lint, `yarn test`, the type check, the integration tests. Expected: all pass.
- [ ] **Step 5: Commit** `Staff: the list of events with a fee`. After deploy, one person with leadership opens the page once and records in the PR whether Meetup's setting came back for a known paid event (the live check of D2).

---

## PR E: statement matching

### Task E1: Reading a statement in the browser

**Files:**
- Modify: `src/web/host/hostScripts.ts` (`STATEMENT_SCRIPT`)
- Create: `src/lib/fees/statementMatch.ts`
- Test: `tst/web/host/statementScript.test.ts`, `tst/lib/fees/statementMatch.test.ts`, fixtures `tst/fixtures/statements/sample-venmo.csv`, `sample-paypal.csv` (made-up rows only)

**Interfaces:**
- Produces:
```ts
// statementMatch.ts (server side: decides what a submitted row means)
export interface StatementRow { code: string; amountCents: number; day: string; } // the only fields the browser sends
export type MatchKind = 'will-tick' | 'wrong-amount' | 'already-ticked' | 'unknown-code';
export function matchRows(rows: StatementRow[], fee: EventFee, payments: FeePayment[], going: EventRsvps['going']): Array<{ row: StatementRow; kind: MatchKind; meetupMemberId?: string; shortCents?: number }>;
```
The script, in the browser: reads the chosen file as text; finds the header row by its column names (Venmo: a row containing `Datetime`, `Note`, `From`, `Amount (total)`, after a preamble; PayPal: `Date`, `Name`, `Gross`, and `Note` or `Subject`), not by position; keeps incoming payments only; runs the same rule as `codesIn` on each note; fills hidden form fields with code, amount and day for rows that have a code; and lists rows without a code on the page only, each beside the closest name among the not-paid people already in the page. The column names are from memory and are confirmed against real files in hand check 11 before this PR leaves draft.

- [ ] **Step 1: Write the failing tests.** `statementMatch.test.ts`: `a code with the right amount for a not-paid person is will-tick`; `a guest's doubled amount is right`; `a short amount is wrong-amount with shortCents 500`; `a code already paid is already-ticked`; `a code of another event is unknown-code and names nobody`; `a person paid by hand is never changed`; `more than 500 rows is refused`.
  `statementScript.test.ts` (jsdom, reading the fixture files): `the Venmo preamble is skipped and 4 codes are found among 41 rows`; `a quoted note containing a comma and a line break is read whole`; `outgoing payments are ignored`; `the PayPal file is read by column name`; `a file with neither header shows "We could not read this file" and fills nothing`; `a file over 2 MB is refused before reading`; `no fetch or XMLHttpRequest is made while reading` (both stubbed to throw); `the hidden fields hold only code, amount and day, and no name or note text`; `rows without a code are shown and are not in any form field`.
- [ ] **Step 2: Run** `yarn test tst/lib/fees/statementMatch.test.ts tst/web/host/statementScript.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `Event fees: read a statement without uploading it`.

### Task E2: The matching page

**Files:**
- Create: `src/web/host/statementPage.ts`
- Modify: `src/web/host/feeRoutes.ts`, `src/lib/repositories/postgresEventFeeRepository.ts` (`tickFromStatement`)
- Test: `tst/web/host/statementPage.test.ts`, `tst/integration/postgresEventFeeRepository.test.ts`

**Interfaces:**
- Consumes: `matchRows` (E1), `markPaid` and `confirm` (C1).
- Produces: `GET /host/fee/statement?event=<id>`; `POST /host/fee/statement/check` (rows in, the review step out); `POST /host/fee/statement/tick` (ticks the `will-tick` rows the host left selected). `tickFromStatement(feeId, memberIds, actor): Promise<{ ticked: string[]; skipped: string[] }>` in one transaction, each tick with a `statement_tick` audit row whose detail is the statement day and amount.

- [ ] **Step 1: Write the failing tests:** `owner only, flag only, CSRF`; `the check step shows three groups: code and amount match, needs your eyes, already ticked`; `nothing is ticked by the check step`; `the tick step ticks only will-tick rows re-derived on the server from the posted codes`, so a posted member id is ignored; `a hand tick is never undone`; `a row that changed between check and tick is skipped and reported`; `the result says "9 of 12 paid, up from 7" and lists who is still not found`; `the page says the file is not uploaded and that no login is asked for`; `without scripts the page explains that this step needs them and links back to the list`; `the request body limit still refuses more than 32 kB`.
- [ ] **Step 2: Run** `yarn test tst/web/host/statementPage.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** to mockup `fees-07-statement-matching`.
- [ ] **Step 4: Run** lint, `yarn test`, the type check, the integration tests. Expected: all pass.
- [ ] **Step 5: Commit** `Event fees: match a statement`. Screenshots under `docs/screenshots/<date>-event-fees-e/`. PR hand check: 11.

---

## PR F: the AI integration (later)

### Task F1: Write its design first

**Files:**
- Create: `docs/superpowers/specs/<date>-event-fees-assistant-design.md`

No code in this plan. The design must answer: how an assistant proves it acts for one member; that it returns only what `payView` returns for that member (amount, one handle, the code) under the same live-RSVP rule; that it is read-only and never starts a payment; what a stolen assistant credential could collect and how it is revoked; rate limits; and whether it is an MCP tool, a signed link or something else. It goes on the decision board before any plan is written.

- [ ] **Step 1:** Brainstorm with the owner (superpowers:brainstorming), write the spec, get it approved.

---

## Security summary

| Point | Where it is enforced | Test |
|---|---|---|
| An attendee session reaches only its own list and pay pages; no host or member page | `ATTENDEE_PATHS` gate, Task A2 | `an attendee reaches nothing else` |
| The staff dashboard is a different cookie and gate; a host-site session of any role never verifies there | Unchanged (`HOST_SID_DOMAIN`) | Existing `tst/web/dashboardRouter.auth.test.ts` |
| Attendee admission only from a pay link, only for a fee that is visible | `admit` and `attendees`, Tasks A2, B5 | `the same member from the login page is refused as today` |
| Return address cannot leave the site | `safeReturnPath`, signed cookie, Tasks A1, A3 | `refuses anything that could leave the site`, `a tampered cookie is ignored` |
| Handles only to signed-in members with a live yes RSVP | `payView` returns handles in two kinds only, Task B5 | The no-handle assertions in every other state |
| Handles never logged, audited or shown to staff | Tasks B2, B4, D3 | `the audit never holds a handle`, `the page contains no handle` |
| An audit trail for every tick and undo, naming who made it | One transaction per change, append-only table, Tasks B2, C1 | `every change writes one audit row with the actor`, `the audit table refuses UPDATE and DELETE` |
| Codes random, not derivable from ids | `newPayCode` with `crypto.randomInt`, Task B1 | `a code has four characters ...`; review that no id reaches the function |
| Statement files parsed and discarded | Read in the browser, never sent, Task E1 | `no fetch or XMLHttpRequest is made while reading`, `the hidden fields hold only code, amount and day` |
| The server re-derives who a statement row belongs to | `matchRows`, Task E2 | `a posted member id is ignored` |
| Only the fee's host, or the one co-host that host handed tracking to, ticks; only the host hands it over | Store check in the tick's own statement and a route check per request, Tasks C1, C3 | `someone who is neither host nor tracker cannot tick`, `a tick after tracking was taken back does nothing`, `only a listed co-host can be handed tracking`, `a co-host cannot hand tracking on or take it` |
| Only the fee's host changes the fee or sees the handles page | Route check per request, Task B4 | `a co-host cannot change the owner's fee`, `the tracker sees the list and can tick` |
| Meetup is replaceable as the RSVP source | `AttendeeAdmission`, `EventRsvps`, Tasks A2, B3 | `no file under src/lib/fees imports the Meetup client` |
| No money totals across events | Tasks C4, D3 | `no line anywhere adds up money across events`, `the result has no total` |
