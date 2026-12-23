# Event fees: design

Date: 2026-12-23. Status: design approved in mockups. The owner (Hai)
answered the open questions the same day and said to start building; the
answers are in section 12 and marked where they change a decision. PR A is
the first build.
Plan: `docs/superpowers/plans/2026-12-23-event-fees.md`.

Each decision below says whose it is: **Owner** (decided by the group's
owner), **Lead's reading** (the lead's interpretation of an owner note, to be
confirmed), or **Designer** (a call made while writing this document, open to
change).

## 1. Intent and why

Some events cost money: a shared hot pot, a rented court, supplies. Today the
host puts a payment handle in the Meetup description and then works out who
paid by scrolling their payment app and comparing display names that do not
match Meetup names. Handles sit on a public page, payments arrive without
any way to tell who sent them, and the host chases people by hand.

The idea, in the owner's words condensed: hosts collect event fees
themselves through Venmo, PayPal or Zelle. The site never holds money and
never asks for a payment login. The site only tracks it:

1. The host sets a fee and their handles.
2. Attendees open a pay page linked from the Meetup event description. They
   see the handle, the amount and a personal short code to put in the
   payment note.
3. The host ticks people off as paid, optionally by matching a statement
   they downloaded themselves.
4. Later: an AI integration, so a member's assistant can fetch the handle
   and the note.

The personal code is the whole trick. A payment that carries `1.5GA K7Q2` in
its note identifies one RSVP, whatever name the payment app shows.

## 2. Goals

- A host can add a fee to their event in under two minutes and get text to
  paste into the Meetup description.
- An attendee on a phone goes from the Meetup description to a payment app
  with the amount and note filled in (where the app allows) in three taps.
- The host sees at a glance who paid, who says they paid and who has not,
  and can tick a person in one press.
- Payment handles are shown only to signed-in members who RSVP'd yes to that
  event.
- Leadership can see which events carry a fee.

## 3. Non-goals

- Processing, holding, forwarding or refunding money.
- Connecting to any payment account, or verifying that a payment happened.
  A tick is the host's word.
- Charging on Meetup itself (Meetup's own paid-event setting stays as it is).
- Automatic reminders, DMs or emails to people who have not paid. The host
  gets text to copy.
- Splitting a fee between co-hosts, tips, sliding scales, discounts.
- Currencies other than US dollars.
- The AI integration (section 11). It gets its own design.

## 4. Anti-goals

These are things the feature must never do or appear to do, even if a later
change would make them easy.

- **The group never holds or appears to hold money.** No balance, no "pay
  the group", no group handle. Every page that shows an amount says it is
  paid to the host directly.
- **No payment logins.** The site never asks for, stores or proxies a
  Venmo, PayPal, bank or Cash App credential or token. Statement matching
  uses a file the host downloaded themselves.
- **No profit.** Personal Venmo and PayPal accounts are for sharing costs,
  not selling. A fee covers shared costs only. The set-fee page says so and
  requires a "what it covers" line.
- **No group-wide money totals.** No sum of fees across events, hosts or
  months, anywhere, including the staff dashboard, logs and Discord. A total
  exists only inside one event's paid list, for that event's host.

## 5. Constraints

Verified in the code on 2026-12-23 unless marked otherwise.

- **Who can sign in today.** `resolveHost` (`src/lib/hosts/eligibility.ts`)
  admits hosts and Discord-linked members. A Meetup sign-in by someone who
  never hosted and has no Discord link is refused as `not-linked`. Plain
  attendees are therefore locked out.
- **Sign-in always lands on Home.** `admit` in `src/web/host/hostRouter.ts`
  ends with a redirect to `/host`. The gate sends a signed-out GET to
  `/host/login` and forgets where the visitor was going.
- **The session cookie path is `/host`** (`HOST_SESSION_COOKIE`, set with
  `path: HOST_BASE`). A page outside `/host` cannot see the session.
- **Members are kept to an exact-match list** (`MEMBER_PATHS`), and a
  session with no `role` is read as a host. Anything new must not weaken
  either.
- **The re-check revokes.** Every 10 minutes the gate re-resolves the
  session's member; a `refused` result revokes all their sessions.
- **RSVPs are read server-side with the organizer credential.**
  `getEventRsvps` (`src/lib/client/meetup/queries.ts`) returns status and
  member; `othersRsvped` (`src/web/host/hostServices.ts`) reads YES and
  WAITLIST. Guest counts are not read today.
- **Meetup fields.** Checked against the gql-ext schema without any token
  (validation only, no data): `Rsvp.guestsCount` and `Rsvp.updated` exist;
  `Event.feeSettings` exists with `amount`, `currency`, `accepts`,
  `required` and `refundPolicy { days notes }`, and can be selected inside
  `groupByUrlname.events`. Whether the organizer credential gets real
  values for them is **unverified** and can only be checked by the running
  app (Plan, Tasks B3 and D2).
- **Payment apps** (owner-supplied facts, not re-verified here):
  Venmo's prefilled link (amount and note) works but is undocumented.
  PayPal.me fills the amount only. Zelle has no link. Cash App's link is
  unverified. Venmo and PayPal statement downloads include the note.
- **Body limit.** The host router parses URL-encoded bodies up to 32 kB.
  There is no file upload anywhere on the host site.
- **Feature flags.** `src/lib/features/flags.ts`: a key is permanent, stages
  are off, leadership, beta, percent, on. A flag hides or shows; it never
  replaces a permission check.
- **Public repo.** No real names, handles, member data or group statistics
  in code, tests, docs, screenshots or PR text.

## 6. Approaches considered

**A. Handle in the Meetup description, nothing else (today).** No work. The
handle is public, payments cannot be matched to RSVPs, and nobody but the
host knows an event has a fee. Rejected: it is the problem.

**B. A payment processor (Stripe, PayPal Checkout, Meetup's paid events).**
Reliable matching and refunds. But the group, or the site's operator, becomes
the merchant: it holds money, owes processor fees and tax paperwork, and
handles disputes. That is the first anti-goal. Rejected.

**C. Connect to the host's payment account and read incoming payments.**
Automatic ticks. Needs a payment login or an API token for a personal
account, which the apps do not offer for this and the second anti-goal
forbids. Rejected.

**D. Track only: the host's handle behind sign-in, a personal code per
attendee, the host ticks.** The site stores a fee, handles and ticks, and
nothing that moves money. Matching is by code, by hand or from the host's
own statement file. **Chosen.** Its cost is that a tick is only as good as
the host's check, and that attendees must sign in with Meetup once.

## 7. The design

### 7.1 Who is who

| Person | Signs in with | Can reach |
|---|---|---|
| Host of the event | Discord or Meetup, as today | Everything a host has, plus the fee pages for their own events |
| Attendee (RSVP'd, never hosted, no Discord link) | Meetup only | The pay pages of events they RSVP'd to, a small landing page, sign-out. Nothing else. |
| Member (linked, never hosted) | as today | What members have today, plus pay pages as an attendee |
| Leadership | staff dashboard, as today | A list of events with a fee |

### 7.2 Decisions

| # | Decision | Whose |
|---|---|---|
| 1 | Set-fee is its own page with a live preview of what attendees see (mockup `fees-01-host-set-fee-a-page`). | Owner |
| 2 | Home shows a fee line in the strip under each event, next to the co-host line; an event with no fee shows "No fee · Add a fee" (`fees-02-home-fee-a-strip`). | Owner |
| 3 | The pay page is three steps, one app at a time (`fees-03-pay-signed-in-a-steps`). | Owner |
| 4 | Pay page states: signed out (amount shown, handle and code hidden), already paid, waitlist ("Don't pay yet") (`fees-04-*`, `fees-03-pay-already-paid`). | Owner |
| 5 | The paid list is grouped: says paid, not paid, paid, paid and no longer going, waitlist. One button per row, the status pill beside the name, short wording, in-place update with a brief animation, and it works without scripts (`fees-05-paid-list-b-grouped-v2`). | Owner |
| 6 | Description template and statement check as drawn (`fees-06`, `fees-07`). The "link only" template is the recommended one. | Owner |
| 7 | Any Meetup member who RSVP'd may open a pay page, signing in with Meetup only. | Owner |
| 8 | Any host may charge, any time. Leadership sees it. | Owner |
| 9 | Owner's note, exact words: "Just make sure you put it in the event request, and then we pull any events that end up having a fee through the Meetup API." | Owner |
| 10 | Reading of 9: the event request form gets a fee field, and leadership's view lists every event with a fee, combining fees set on our site with events where Meetup's own fee setting is present. Confirmed by the owner (Hai): all three sources, no handles or totals (section 12, answer 2). | Lead's reading, confirmed by the owner |
| 11 | The payment note is a group tag plus a random code, in the style `1.5GA K7Q2`. | Owner |
| 12 | An "I've paid" button; the row shows "Says paid" until the host confirms. | Owner (default accepted) |
| 13 | Guests: the amount is the fee times the people, in one payment. | Owner (default accepted) |
| 14 | The host picks one of three refund lines per event. | Owner (default accepted) |
| 15 | Venmo, PayPal and Zelle at launch. Cash App is copy-only. | Owner (default accepted) |
| 16 | Start building now: yes. | Owner (Hai) |
| 17 | Owner's note, exact words: "Let the host decide who keeps track of payments." | Owner (Hai) |
| 18 | Reading of 17: the host who set the fee tracks payments by default. That host can hand tracking to a listed co-host of the event, and take it back. Every tick records who made it. | Lead's reading |
| 19 | Limits accepted: $1 to $200 per person in US dollars; who-paid rows deleted 90 days after the event; the hosting blacklist does not block opening a pay page. | Owner (Hai) |
| 20 | Reading of the owner's note in section 12, answer 2: Meetup's own fee setting stays one input to leadership's list, and nothing depends on it. Attendee admission and the RSVP check sit behind a small interface, so a future RSVP source of our own can replace Meetup without rewriting the pay pages. | Lead's reading |
| 21 | N26, answer A: "14 days after the event, then the page says to message the host". People going see the host's payment handles until 14 days after the event start, counted from the start Meetup shows at that moment (an event moved to a later date keeps its window; a start that cannot be read shows no handles). From then on the pay page shows no handle and says to message the host; someone who opened the page keeps seeing their own code and what they said. The rows are still deleted at 90 days. Host and leadership views are unchanged. | Owner (Hai) |
| 22 | N29, answer A: "Only the code, everywhere". The payment note is only the code (like `1.5GA K7Q2`) in every place, including the text a host pastes into Meetup: that text no longer asks for the event name and a Meetup name, and points to the link for the code. | Owner (Hai) |

Wording details the owner asked for on the paid list: rows that are paid
name the app only ("Venmo", "Zelle"), never "paid Venmo"; the not-yet states
use short pills ("Not paid", "Not opened yet").

### 7.3 The designer's calls

Each of these is mine and can be changed without disturbing the rest.

**Sign-in and sessions**

- D1. An attendee is a third session role, `attendee`, in the existing host
  session store and cookie. A second cookie would need a second gate and a
  second CSRF path for no gain.
- D2. An attendee session is created only when the sign-in started from a
  pay link. Someone who is not a host or member and signs in from the
  normal login page is refused exactly as today.
- D3. The return address is checked against a short list of patterns
  (same site, under `/host/`, no host name, no backslash, no `//`) and
  carried in its own signed, short-lived cookie scoped to `/host/auth`. It
  is never a free-form URL.
- D4. Attendees are held to their own exact-match list, `ATTENDEE_PATHS`.
  A request for Home redirects them to a small landing page; every other
  host or member path answers 403.
- D5. An attendee's Meetup tokens are dropped after the one `self` query.
  Today's sign-in keeps tokens for "Verify on Discord"; attendees do not
  need that.
- D6. Attendee sign-ins are not posted one by one to the staff audit
  channel (that channel would drown). Refusals still are, rate-limited as
  today.
- D7. A member on the hosting blacklist can still be admitted as an
  attendee: that list is about hosting, and they may have RSVP'd to an
  event with a fee. Someone removed from the group cannot RSVP, so the RSVP
  check already covers bans. Accepted by the owner (Hai): the hosting
  blacklist does not block opening a pay page.
- D8. The 10-minute re-check keeps an attendee who is still "not linked",
  and upgrades them in place if they have become a member or host.
- D8a. Whether a refused Meetup member may be admitted as an attendee is
  asked through one small interface (`AttendeeAdmission`: member id and pay
  path in, yes or no out). The router knows nothing about flags, fees or
  Meetup RSVPs. In PR A the answer is the flag alone; PR B adds "the pay
  link has a fee that is visible". A later RSVP source of our own plugs in
  here (decision 20).

**Pay page**

- D9. The pay page lives at `/host/pay/<slug>` because the session cookie
  only reaches `/host`. The short address in the description,
  `<site>/pay/<slug>`, redirects there. The page is served outside the
  session gate so a signed-out visitor sees the signed-out state.
- D10. The slug is 6 random characters. The mockup draws 4; 6 costs
  nothing and makes guessing other events' pages impractical. The slug is
  not a secret (it is pasted on Meetup) and unlocks nothing by itself.
- D11. "RSVP'd" is checked live, with the organizer credential, by the
  running app, each time the page is drawn, with a 60-second per-event
  cache. The pay pages ask an RSVP source interface (`EventRsvps` in the
  plan), not Meetup directly; Meetup is its first implementation (decision
  20). Status YES shows the details; WAITLIST shows "Don't pay yet";
  anything else shows "RSVP on Meetup first". If Meetup cannot be read the
  page says so and shows no handle: a failed read is never "going".
- D12. The fee's host opening their own pay page sees the attendee view
  with a "this is your preview" note and no code.
- D13. Every pay page response carries `Cache-Control: no-store`,
  `X-Robots-Tag: noindex` and `Referrer-Policy: no-referrer`, so the
  address is not passed on to the payment app.

**Codes**

- D14. A code is 4 characters from `BCDFGHJKMNPQRSTVWXYZ23456789` (no
  vowels, so no words; no 0, 1, O, I, L), with at least one letter and one
  digit, drawn with a cryptographic random source. It is not derived from
  any id, name or time.
- D15. A code is unique across all live codes, not just within one event,
  so a statement that mixes two events cannot tick the wrong one. It is
  created the first time a going attendee opens the page.
- D16. Matching a note is forgiving: case and spacing are ignored, the
  group tag is optional, extra words are allowed. The letter-and-digit rule
  is what keeps ordinary words ("TYSM", "2026") from matching.

**Fee and handles**

- D17. Amount: whole US cents, from $1 to $200 per person. Above that the
  page says to talk to leadership. Accepted by the owner (Hai).
- D18. "What it covers" is required, one line, 80 characters, plain text.
- D19. Pay-by choices: the event day, or 1, 2, 3 or 7 days before. Default
  2 days before.
- D20. The three refund lines, as drawn: "Refund until the pay-by date",
  "No refunds", "I'll decide case by case".
- D21. Handles are saved per host for next time, and each fee records
  which of them it uses. Each kind has a strict shape (Venmo name, PayPal.me
  name, Zelle email or US phone, Cash App cashtag). Links are built from
  the validated parts only, never from raw input.
- D22. Changed by the owner's answer (decisions 17 and 18). Only the host
  who set the fee may change or remove it: the money goes to one person.
  That host tracks payments by default, and can hand tracking to one listed
  co-host of the event and take it back at any time. Whoever is tracking
  may tick, undo and mark refunds; the fee's host always can. A co-host who
  tracks sees the paid list and never the fee's settings or handles page.
  Every tick, undo, refund mark, hand-over and take-back records who made
  it. Any host of the event may set the fee when there is none.
- D23. Changing the amount after someone paid keeps what each paid row
  recorded; the row shows both. Removing a fee keeps the list readable so
  the host can refund, and the pay page says the fee was removed.
- D24. An attendee may take back "I've paid" until the host confirms.

**Paid list**

- D25. The buttons are ordinary forms that post and redirect back. With
  scripts the same post is sent in the background and only that row
  changes. With reduced motion the row changes without movement.
- D26. Guest counts come from `Rsvp.guestsCount`, read live. Until that
  field is confirmed to carry real values (Task B3), pages say "$15 per
  person, times the people you bring" instead of computing a total.
- D27. "Copy a reminder" copies generic text with the pay link. It names
  nobody.

**Leadership**

- D28. Leadership's list shows the event, its host, the amount per person,
  what it covers and where the fee was found (our site, Meetup, or the
  event request). It shows no handles, no paid lists and no sums.
- D29. Setting, changing or removing a fee posts one line to the staff
  audit channel, without the handle.
- D30. The fee field in the event request is a yes/no, an amount and what
  it covers. It informs the review and pre-fills the set-fee page after the
  event is published. It does not create a fee by itself, because a fee
  needs handles.

**Statement matching**

- D31. The statement file is read in the host's browser and never
  uploaded. The page sends the server only the rows that carry one of this
  event's codes (code, amount, date). Other people's payments never leave
  the host's device. This meets "parsed and discarded" more strictly than
  a server upload and needs no upload route.
- D32. Rows without a code ("Needs your eyes") are compared, in the
  browser, with the names of people not yet paid, and are never ticked by
  the tool.
- D33. Matching never ticks without the host pressing the button and never
  un-ticks a hand tick, as the mockup says.

**Keeping and deleting**

- D34. Payment rows, codes and the fee are deleted 90 days after the event
  (accepted by the owner, Hai).
  The audit trail keeps actions and member ids for a year and never holds a
  handle. A host can delete their saved handles at any time, which also
  hides them on their live pay pages.

**Flag**

- D35. One new flag, `event-fees`. A host sees the fee pages when they are
  in its audience. A pay page is shown when the viewer or the fee's host is
  in the audience, so a beta host's attendees are not locked out.

### 7.4 Data kept

| What | Fields | Notes |
|---|---|---|
| Host handles | host member id; Venmo, PayPal, Zelle, Cash App | Personal data. One row per host. |
| Fee | slug, event id, host member id, who tracks payments (the host, or a listed co-host), amount, covers, pay-by, refund line, methods used, state | One per event. |
| Payment | fee, member id, code, people, method, state (`unpaid`, `says_paid`, `paid`, `refunded`), times | One per attendee who opened the page or was ticked. |
| Audit | fee, member, action, actor, detail, time | Append-only. Every set, change, removal, "I've paid", take-back, tick, undo, refund mark, statement tick, and every hand-over or take-back of tracking. |

The list's five groups are worked out from the payment state and the live
RSVP status: someone who paid and is no longer on the yes list lands in
"Paid, no longer going".

### 7.5 What Meetup's fee field can and cannot see

Today `feeSettings { amount currency }` is asked for in exactly one query,
`getMemberRsvps`, and only when `withPaymentInfo` is set. Two callers use
it: the no-show report command and the staff workspace's upcoming-RSVP
view. So today the app learns Meetup's fee only for events that one
particular member RSVP'd to.

- **Can see:** that an event has Meetup's own paid-event setting on, with
  its amount and currency. The schema also offers `accepts`, `required` and
  `refundPolicy`, not asked for today.
- **Cannot see today:** a list of all events with a fee. No group-events
  query selects the field. The schema allows it there, so decision 10
  needs one new read (Task D2).
- **Can never see:** a fee collected outside Meetup, which is every fee in
  this design. Those leave a trace only in the description text and in our
  own store. It also says nothing about whether any member paid.

The owner's direction (section 12, answer 2) is that the group does not
use Meetup's payment system to take money, only to mark payments, and that
the long-term goal is our own site in place of Meetup. So Meetup's setting
is read as one input and nothing else in this design depends on it: if the
read fails or the field goes away, the list still shows the other two
sources and says Meetup's was unavailable.

So leadership's list has two honest sources and one hint: fees set on our
site (complete), Meetup's own setting (complete for Meetup-charged events),
and the request form's answer (a hint for events whose host said "fee" but
never set one up here). A host who charges through a handle typed into a
description, without telling the form or the site, stays invisible. The
list says this at the top.

## 8. Risks

| Risk | What limits it |
|---|---|
| **Handles are personal data.** A Venmo name or Zelle email identifies a person and invites unwanted requests. | Shown only to signed-in members with a live yes RSVP for that event; never in logs, audit lines, Discord, the staff list or page titles; no-store and noindex; deletable; purged after the event. The "everything in the description" template warns that it makes the handle public. |
| **Venmo notes can be public.** A note with an event name tells the world where someone will be. | The note is only the tag and code. The page says "put nothing else in the note". The Venmo link asks for a private payment where the link allows it (unverified, hand check 3). |
| **Wrong ticks.** The host, or the co-host they handed tracking to, ticks the wrong person, or confirms a "says paid" that never arrived. | Undo on every row; an append-only trail of who ticked what and when; "Says paid" is visibly different from "Paid"; statement matching never ticks unasked. A wrong tick loses a host some money at worst; the site never moved any. |
| **Refunds.** People cancel, events are cancelled, and the site cannot send money back. | The refund line is chosen up front and shown before paying; "Paid, no longer going" is its own group with a "Mark refunded" button; removing a fee keeps the list. Disputes are between two people and their payment app; the page says the group does not handle the money. |
| **Attendee admission widens who can sign in.** Thousands of members instead of dozens of hosts gain a session. | A separate role with its own exact-match path list; admitted only from a pay link; no tokens kept; the same CSRF, rate limits and 10-minute re-check; tests that walk every host and member route with an attendee session and expect 403. |
| **Open redirect through return-to-page.** | Allow-list of patterns, signed cookie, never a full URL. |
| **Someone guesses pay addresses.** | Signed out, the page shows only what Meetup already shows publicly plus the amount. Per-IP rate limit. |
| **A host uses fees for profit.** | "What it covers" is required and shown; leadership sees every fee; the set-fee page states the cost-sharing rule. The site cannot enforce it. |
| **The undocumented Venmo link stops working.** | The handle and code are always shown with Copy buttons; the link is a convenience. |
| **The organizer credential is unavailable.** | Pay pages say "can't check your RSVP right now"; the paid list shows stored rows with a notice; nothing is guessed. |
| **Payment apps' rules.** Personal accounts may be limited if the app decides a host is selling. | Cost sharing only; no "ticket" or "purchase" wording anywhere in the copy. |

## 9. Checks a person must do by hand on a real phone

No test can cover these. Each PR's description lists the ones that apply,
and they are done with a real account and a small real amount between two
people who know each other.

1. **Meetup sign-in as a plain attendee** (an account that never hosted and
   has no Discord link), starting from a pay link: lands back on the same
   pay page, on iOS Safari and Android Chrome, and inside the Meetup app's
   built-in browser.
2. **The same account cannot open** Home, the calendar, a request, Wrapped
   or the staff dashboard.
3. **Venmo link:** opens the app with the recipient, amount and note filled
   in, on iOS and Android, and when the app is not installed. Check what
   the privacy setting of the payment is.
4. **PayPal.me link:** opens with the amount; the note has to be pasted.
5. **Zelle:** copying the email or phone and the code works in a bank app.
6. **Cash App:** copy works. Record whether a link would work, for later.
7. **Copy buttons** work on both phones and say so.
8. **Guests:** RSVP with one guest and check the total is twice the fee.
   This is also the real check of the guest-count field.
9. **Waitlist:** an account on the waitlist sees "Don't pay yet" and no
   handle; after it moves to going, it sees the details.
10. **Paid list on a phone:** press Confirm, Mark paid and Undo; the row
    updates in place; with scripts turned off the same buttons still work;
    with reduced motion on nothing slides.
11. **Statement files:** download a real Venmo and a real PayPal statement,
    drop each on the page, and check the codes are found. Confirm in the
    browser's network panel that the file is not sent.
12. **The description template** pastes cleanly into a Meetup description
    and the link is clickable in the Meetup app.
13. **Dark mode** on the pay page and the paid list.

## 10. Rollout

Six PRs, each shipping alone behind `event-fees`. Stage stays at Leadership
or Beta until PR B's hand checks pass.

| PR | People get | Needs | Must match |
|---|---|---|---|
| A | Attendees can sign in with Meetup from a pay link and land back where they started. Everyone else lands back on the page they asked for. | Nothing | The existing login page |
| B | Hosts set a fee and handles and get description text. Attendees get the pay page. | A | `fees-01`, `fees-03`, `fees-04`, `fees-06` |
| C | Hosts get the paid list, the Home fee line and the "say they paid" line. | B | `fees-02`, `fees-05-paid-list-b-grouped-v2` |
| D | The event request asks about a fee. Leadership gets the list of events with fees. | B (the request field alone needs nothing) | The existing request form and staff tables |
| E | Hosts can match a statement file. | C | `fees-07` |
| F | Members' assistants can fetch the handle and note. | B, and its own design | None yet |

## 11. The AI integration (later, separately designed)

Sketch only, so earlier PRs do not block it. A signed-in member's assistant
asks "what do I owe for this event and how do I pay" and gets the amount,
the host's handle for one app and the member's code. It is read-only, it
uses the same rule as the pay page (a live yes RSVP), and it never starts
a payment. It needs its own design for how an assistant proves it acts for
a member, and for what a compromised assistant could collect. Nothing in
PRs A to E depends on it; `payView` in the plan is the one function it
would call.

## 12. The owner's answers

The five open questions, and whether to start, were answered by the owner
(Hai) on 2026-12-23. Quoted text is the owner's, word for word. A "Lead's
reading" is the lead's interpretation and can be corrected.

1. **Start building now?** Owner (Hai): yes.

2. **Leadership's list of events with a fee** (was question 5; decision 10,
   D28). Owner (Hai): all three sources, no handles or totals. Owner's
   note:

   > "Our group doesn't actually use Meetup's own payment system. We just
   > use it to mark payments. With this tool, we could track the actual
   > payments, but I think the main goal will be to replace Meetup, use it
   > as a proxy later, and include links to our events on the Meetup page
   > (but not let people sign up through Meetup, only on our website)."

   Lead's reading, the consequence for the design: keep Meetup's own fee
   setting as one input but do not depend on it, and keep the attendee
   admission and the RSVP check behind a small interface, so a future RSVP
   source of our own can replace Meetup without rewriting the pay pages
   (decision 20, D8a, D11, section 7.5).

3. **Who ticks people as paid** (was question 3; D22). Owner (Hai):

   > "Let the host decide who keeps track of payments."

   Lead's reading: the host who set the fee by default, and that host can
   hand tracking to a listed co-host of the event (and take it back); every
   tick records who made it (decisions 17 and 18, D22). The PR C tasks in
   the plan are adjusted for this.

4. **Limits** (were questions 1, 2 and 4; D7, D17, D34). Owner (Hai),
   accepted: $1 to $200 per person in US dollars; who-paid rows deleted 90
   days after the event; the hosting blacklist does not block opening a pay
   page.

Nothing is open for the owner at the moment.
