# Hosting Path, Plan 3: Feedback After Co-hosting

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After each event a New host co-hosts, the other hosts are asked how it went, and leadership sees every answer before deciding whether that person can host alone.

**Architecture:** One rule, read from the daily event snapshot, says who is a New host. A small job uses it to write one "ask" per person asked, and sends the Discord messages. The host site, the member's page and the staff dashboard all read those asks.

**Tech Stack:** TypeScript (ESM), Express, Postgres (`pg`), discord.js, Vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-21-hosting-path-design.md`, steps 4 and 5, "Telling people" and "For leadership". Task 1 updates it with the changes below.

## The PRs, in order

| PR  | What people get                                                                                   | Needs                   |
| --- | ------------------------------------------------------------------------------------------------- | ----------------------- |
| 1   | Leadership sees a New host mark and the events someone co-hosted, on their request (Task 1)       | nothing                 |
| 2   | Hosts are asked automatically; leadership reads the answers on the request (Tasks 2-5)            | PR 1, Task 0 approved   |
| 3   | Approving a New host in Discord shows a private warning first (Task 6)                            | PR 2                    |
| 4   | The co-host's page shows the step, and hosts can leave them a note (Tasks 7-8)                    | PR 2, Task 0 approved   |
| 5   | A New hosts page, and new answers on staff Home (Task 9)                                          | PR 2, Task 0 approved   |
| 6   | A welcome message after the first co-hosted event; feedback deleted after 12 months (Tasks 10-11) | PR 2, leadership's text |

Each ships alone behind `hosting-path`. PRs 3, 4 and 5 don't depend on each other.

## Changes from the spec (Hai, 2026-12-23)

- Feedback is asked after **every** co-hosted event while the person is still a New host, not only the first. Leadership sees all of it, newest first, with who said it, which event and when.
- The host can also leave the co-host a note, which the co-host reads. It is separate from the answer.
- Leadership views say "What their co-hosts said".
- The New host mark is for leadership only. Moderators don't see it, or any feedback.
- Approving a New host in Discord shows a private warning first.

**The step and later answers:** the first answer completes the member's step 4, and it stays done. Later asks and answers only add to leadership's record; they never reopen the step.

**Left for later:** reminders for unanswered co-host requests, "tell me when an event opens", the daily post, the Discord command's link, and the rest of leadership's Co-hosting page (requests, threads, members per step).

## Global Constraints

- The repo is public: no member names, data or group statistics in code, tests, docs, screenshots or PR text. Never commit `.claude/` or `IDEAS.md`.
- `NEW_HOST_UNTIL_HOSTED = 3`: someone is a New host while no counted past event had them as its only host and they have hosted fewer than 3. This constant and `isNewHost` are the only place that decides it.
- Counted events only (`countsAsHosted`): no cancelled events, no Open Houses. Only events after the feature's first start.
- Asked the day after the event (Pacific), if the event is at most 7 days old. Reminded once, 3 days after being told. Closes 14 days after the event. Messages go out from 10:00 to 20:00 Pacific.
- Answers, exactly: "Yes", "With some support", "Not yet", "They didn't come". Notes: 1,000 characters, plain text.
- The person the feedback is about never sees the answer, the private note, or any sign of which answer it was. No route on the host site returns either field to anyone but the person who wrote it.
- Leadership is checked live on the server for every view and every POST that touches feedback. A check that fails counts as "not leadership".
- Discord messages name the event and link to the site. Never a person's name, an answer or a note. `allowedMentions: { parse: [] }`.
- A failed read is never "no feedback", "not a New host" or 0. Say it is unavailable.
- `MEMBER_PATHS` stays an exact-match list; ids go in the query or the form.
- Schema changes are additive, idempotent and run under the dashboard schema lock (copy `ensureHostingPathSchema`).
- New copy: plain language, no em-dashes. Screenshots at desktop and 390px, light and dark, made-up data, under `docs/screenshots/<date>-<topic>/`.
- Never connect tests to production, and never send a real message. Integration tests use a throwaway Postgres and Redis on ports other than 55432 and 56379.
- Rebase on `origin/main` before each PR: PRs 206 and 207 change both page shells (`pages.ts`, `hostLayout.ts`).

**Who is asked, and the flag.** The automatic ask goes to a host the flag includes. Whether the person they co-hosted with is included doesn't matter, since that person sees nothing new. Someone with an ask of their own can always open and answer it while the flag is not Off, as with co-host requests today. With the flag Off, nothing is asked, sent or shown.

## Review Focus

1. Two New hosts co-host the same event: the experienced host gets one Discord message, not two, and two rows on Home (Task 3).
2. The host writes something private in the box the co-host reads: the review screen shows who reads what before anything is saved (Task 8).
3. The app restarts between marking a message as sent and sending it: no one is messaged twice, and the row on Home is still there (Task 3).
4. A moderator opens the queue: no New host mark, no feedback, not even in the page source (Tasks 1, 5).
5. The snapshot is stale or unreadable: the request says the record can't be read, and Discord's Approve still warns (Tasks 1, 6).

---

## Task 0: Refresh the mockups (no code; before PR 2)

**Files:** `.claude/mockups/cohost-feedback/build.py` in the worktree (untracked, never committed)

- [ ] **Step 1:** Redraw at 1280 and 390, light, plus the form in dark:
  - The form with two boxes (copy in Task 8), and the review screen.
  - The request card titled "What their co-hosts said", with two events and three answers, newest first.
  - The New hosts page, with one person who has several answers and one marked "Not asked".
  - The member's page with a note from their host, and Home's row for it.
- [ ] **Step 2:** Check there is no sideways overflow and look at every picture. Hand the paths to the lead for Hai's board.
- [ ] **Step 3:** Wait for Hai's answer before Tasks 4, 5, 8 and 9. PRs 1 and 3 are drawn as approved and need no new picture.

---

## PR 1: the New host mark

### Task 1: Who is a New host, on the request card

**Files:**

- Create: `src/lib/hostingPath/newHost.ts`, `src/web/routes/newHostBox.ts`
- Modify: `src/lib/repositories/postgresSnapshotRepository.ts`, `src/web/routes/hostRequests.ts`, `src/web/routes/dashboardPages.ts`, `src/web/dashboardDeps.ts`, the spec
- Test: `tst/lib/hostingPath/newHost.test.ts`, `tst/integration/postgresSnapshotRepository.test.ts`, `tst/web/routes/hostRequests.test.ts`

**Interfaces:**

- Produces:

```ts
// newHost.ts
export const NEW_HOST_UNTIL_HOSTED = 3;
export interface HostedWith { eventId: string; title: string; dateTime: string; hostIds: string[] }
export interface HostRecord { newHost: boolean; hosted: HostedWith[] /* counted, newest first */ }
export function isNewHost(memberId: string, counted: HostedWith[]): boolean;
/** Every id gets a record; no events reads as a New host. Rejects when the snapshot is not ready. */
export function hostRecords(store: Pick<PostgresSnapshotRepository, 'isReady' | 'hostedWith'>, memberIds: string[]): Promise<Map<string, HostRecord>>;

// PostgresSnapshotRepository: live past events any of them hosted, newest first, host_ids without repeats
hostedWith(memberIds: string[]): Promise<HostedWith[]>;

// HostRequestDeps
/** undefined: the feature is off. Rejects when it cannot be read. */
newHosts?: (memberIds: string[]) => Promise<{ records: Map<string, HostRecord>; names: Map<string, string> } | undefined>;
```

- `names` comes from `PostgresLeaderboardRepository.hostNames()`; an id without one shows as "a member".
- "Off" is `productionFeatures().enabled('hosting-path', { meetupMemberId: '', leadership: true })` being false.

`leadershipOf` now runs before the queue loads its extras: `newHosts` is called only for a leader, and only for regular-tier requests that are waiting, failed or publishing. The box lists each co-hosted event as `Sample noodle night · Dec 22 · with Sample Dee`.

- [ ] **Step 1: Write the failing tests**

```ts
it('is new with no events, one or two co-hosted'); // true
it('is not new after hosting alone once'); // hostIds: ['1'] -> false
it('is not new after 3 co-hosted events'); // false
it('ignores cancelled events and Open Houses'); // a solo '[Open House] x' keeps newHost true
it('rejects when the snapshot is not ready');
// queue page
it('marks a New host and lists the events they co-hosted, for a leader');
it('says "No events hosted with us yet" for someone with none');
it('shows a moderator neither the mark nor the box, and never calls newHosts');
it('treats a failed Leadership check as a moderator');
it(
  'says "Their hosting record can\'t be read right now." when newHosts rejects, and still shows Approve',
);
it('shows nothing new when the feature is off, or for a Community Host');
```

- [ ] **Step 2: Run** `yarn test tst/lib/hostingPath/newHost.test.ts tst/web/routes`. Expected: FAIL.
- [ ] **Step 3: Implement.** Badge: `<span class="badge info">New host</span>`.
- [ ] **Step 4: Update the spec's steps 4 and 5** with "Changes from the spec" above, marked as Hai's.
- [ ] **Step 5: Run** lint, `yarn test`, the type check and the integration tests. Expected: all pass.
- [ ] **Step 6: Screenshots, commit** - `feat: mark new hosts on host requests, for leadership`. Open PR 1.

---

## PR 2: ask, answer, read

### Task 2: The store

**Files:**

- Create: `src/lib/repositories/postgresFeedbackRepository.ts`
- Test: `tst/integration/postgresFeedbackRepository.test.ts`

**Interfaces:**

- Produces:

```ts
export type Comfort = 'yes' | 'support' | 'not-yet' | 'absent';
export interface NewAsk {
  eventId: string;
  eventTitle: string;
  eventAt: Date;
  aboutId: string;
  askedId: string;
  closesAt: Date;
}
export interface FeedbackAsk extends NewAsk {
  id: string;
  toldAt: Date | null;
  remindedAt: Date | null;
  answer: Comfort | null;
  privateNote: string | null;
  answeredAt: Date | null;
  version: number;
}
class PostgresFeedbackRepository {
  static instance(): Promise<PostgresFeedbackRepository>;
  /** When the schema was first made: events before this are never asked about automatically. */
  startedAt(): Promise<Date>;
  /** Existing (event, about, asked) rows are left alone. Returns how many were new. */
  add(asks: NewAsk[]): Promise<number>;
  /** Open, unanswered and not told yet. */
  untold(now: Date): Promise<FeedbackAsk[]>;
  /** Open, unanswered, told at or before `toldBefore`, not reminded. */
  dueReminders(now: Date, toldBefore: Date): Promise<FeedbackAsk[]>;
  /** Marks them before the message goes out; returns the ids this call marked. */
  claim(ids: string[], what: 'told' | 'reminded', now: Date): Promise<string[]>;
  openFor(askedId: string, now: Date): Promise<FeedbackAsk[]>;
  get(id: string): Promise<FeedbackAsk | undefined>;
  answer(
    id: string,
    askedId: string,
    seenVersion: number,
    input: { answer: Comfort; privateNote: string | null },
    now: Date,
  ): Promise<'saved' | 'stale' | 'closed'>;
  /** Newest event first. */
  about(memberIds: string[]): Promise<FeedbackAsk[]>;
  /** Told and reminded are cleared, and it stays open at least 7 more days. */
  askAgain(id: string, now: Date): Promise<'asked' | 'too-soon' | 'answered'>;
}
```

Tables: `cohost_feedback_start` (one row, `started_at DEFAULT now()`, inserted with `ON CONFLICT DO NOTHING`), and `cohost_feedback` with `UNIQUE (meetup_event_id, about_member_id, asked_member_id)`, `CHECK (about_member_id <> asked_member_id)` and a `CHECK` on the four answers. `asked_again_at` allows one "Ask again" per ask every 24 hours.

- [ ] **Step 1: Write the failing tests**

```ts
it('adds each ask once'); // same NewAsk twice -> 1, 0
it('gives a claim to one of two callers'); // Promise.all -> one gets the id, one gets []
it('lets only the person asked answer'); // other askedId -> 'closed', row unchanged
it('lets an answer change until it closes'); // 'saved', 'saved'; at closesAt -> 'closed'
it('refuses an answer on an old version'); // 'stale'
it('does not remind about an answered or closed ask');
it('reopens a closed ask for 7 days, once a day'); // 'asked' then 'too-soon'
it('will not ask again once answered'); // 'answered'
it('keeps its start date when the schema runs again');
```

- [ ] **Step 2: Run** `yarn test:integration tst/integration/postgresFeedbackRepository.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement. Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** - `feat: store for feedback about new hosts`

### Task 3: The daily ask and its messages

**Files:**

- Create: `src/lib/hostingPath/feedbackTick.ts`
- Modify: `src/lib/hostingPath/cohostMessages.ts`, `src/web/host/cohostTell.ts`, `src/lib/repositories/postgresSnapshotRepository.ts`, `src/web/host/hostServices.ts`, `src/index.ts`
- Test: `tst/lib/hostingPath/feedbackTick.test.ts`, `tst/lib/hostingPath/cohostMessages.test.ts`

**Interfaces:**

- Consumes: `hostRecords` (Task 1), `PostgresFeedbackRepository` (Task 2), `tellCohosts`.
- Produces:

```ts
export const FEEDBACK_TICK_MS = 10 * 60 * 1000;
export const ASK_WITHIN_DAYS = 7;
export const REMIND_AFTER_DAYS = 3;
export const CLOSES_AFTER_DAYS = 14;
export const SEND_HOURS = { from: 10, to: 20 }; // Pacific
/** Pure: who to ask about these events. */
export function asksFor(
  events: HostedWith[],
  records: Map<string, HostRecord>,
  startedAt: Date,
  now: Date,
): NewAsk[];
export interface FeedbackTickDeps {
  now: () => Date;
  cache: () => Promise<KeyValueCache>;
  store: () => Promise<PostgresFeedbackRepository>;
  recentEvents: (since: Date) => Promise<HostedWith[]>; // new snapshot method eventsSince(since)
  records: (memberIds: string[]) => Promise<Map<string, HostRecord>>;
  included: (askedId: string) => Promise<boolean>; // the flag; false when it cannot be read
  active: () => Promise<boolean>; // the flag is not Off
  tell: (
    news: 'feedback-asked' | 'feedback-reminder',
    ask: FeedbackAsk,
  ) => Promise<void>;
}
export function runFeedbackTick(
  deps: FeedbackTickDeps,
): Promise<{ asked: number; reminded: number; skipped: boolean }>;
export function startFeedbackScheduler(
  client: Client,
  makeDeps: () => FeedbackTickDeps,
  options?: AnnounceSchedulerOptions,
): void;
```

- `CohostNews` gains `'feedback-asked' | 'feedback-reminder'`. `READERS` in `cohostTell.ts` covers only the older kinds.

The shape copies `announceTick.ts`: a Redis lease, one tick at a time, an alert after an hour of failures. Outside `SEND_HOURS` the tick does nothing. "Still a New host" is judged on the record as it is now, so it includes the event itself: with the limit at 3, the first and second co-hosted events are asked about, and the third ends New host status without an ask.

Copy: `How did co-hosting go at <event>? It is one question, and only leadership sees your answer: <link>` and `Leadership would still like to know how co-hosting went at <event>. It takes under a minute: <link>`.

- [ ] **Step 1: Write the failing tests**

```ts
it('asks every other host about a New host'); // hosts 1,2,3; 3 is new -> asks 1 and 2 about 3
it('asks again after their second co-hosted event');
it('stops once they hosted alone, or hosted 3');
it('asks nobody about an event with one host');
it('waits for the next Pacific day'); // event 19:00, tick 23:59 same day -> none
it('leaves out events before the start, or over 7 days old');
it('leaves out cancelled events and Open Houses');
it('leaves out a host the flag does not include, and asks once it does');
it('sends one message for two New hosts at one event'); // both claimed, tell called once
it('sends nothing for a claim that another process took');
it('does not send again after a failed send');
it('reminds once, 3 days after telling, never after an answer');
it('does nothing at 09:59 and 20:00 Pacific, or with the flag Off');
it('writes nothing when the snapshot is not ready');
it('never puts a name, an answer or a note in a message');
```

- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement. Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** - `feat: ask hosts how their new co-host did`

### Task 4: Home's row and the form

**Files:**

- Create: `src/web/host/feedbackPages.ts`
- Modify: `src/web/host/hostRouter.ts` (`MEMBER_PATHS`: `/path/feedback`), `src/web/host/hostPages.ts`, `src/web/host/hostDeps.ts`, the site stylesheet
- Test: `tst/web/host/feedbackPages.test.ts`, `tst/web/host/hostRouter.member.test.ts`

**Interfaces:**

- Consumes: Task 2.
- Produces:

```ts
export interface FeedbackPageDeps {
  store: () => Promise<
    Pick<PostgresFeedbackRepository, 'openFor' | 'get' | 'answer'>
  >;
  names: () => Promise<Map<string, string>>;
  active: () => Promise<boolean>;
  now: () => Date;
}
export const feedbackLink: (askId: string) => SafeUrl; // /host/path/feedback?ask=<id>
export function feedbackRows(
  deps: FeedbackPageDeps,
  res: Response,
): Promise<SafeHtml | ''>;
export function registerFeedbackPages(
  router: express.Router,
  deps: FeedbackPageDeps,
): void; // GET and POST /path/feedback
```

Home shows a "Needs you" card first, with one row per open ask: "How did Sample Ben do as a co-host?", "Sample noodle night · one question, only leadership sees it", and Answer. Both roles get it: someone who just co-hosted may still have a member session. The form is mockup `02-form-A`, with this line above the button: "Only leadership reads this." Under it: "You can change your answer until Jan 5." (the closing date).

- [ ] **Step 1: Write the failing tests**

```ts
it('shows a row for each open ask, for a host and for a member session');
it('shows no card when nothing is open, and says so when it cannot be read'); // "We can't check for feedback questions right now."
it("gives the same 404 for an unknown ask, someone else's, and one about you");
it('lets someone outside the flag answer their own ask; 404 with the flag Off');
it(
  'saves, goes back to Home (303) and says "Thanks. Leadership can read your answer."',
);
it('keeps the note when no answer was picked'); // 400, "Pick an answer.", text still in the box
it('refuses 1,001 characters and a missing CSRF token');
it('shows the saved answer when opened again, and read-only after it closes');
```

- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement. Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** - `feat: hosts answer how their co-host did`

### Task 5: What their co-hosts said, on the request

**Files:**

- Modify: `src/web/routes/newHostBox.ts`, `src/web/routes/hostRequests.ts`, `src/web/routes/dashboardPages.ts`, `src/web/dashboardDeps.ts`, `src/lib/reports/dashboardPaths.ts` (`feedbackAsk: '/hosts/feedback/ask'`)
- Test: `tst/web/routes/hostRequests.test.ts`

**Interfaces:**

- Produces:

```ts
export interface FeedbackView {
  record: HostRecord;
  asks: FeedbackAsk[];
  names: Map<string, string>;
}
/** One entry per co-hosted event, newest first, with every answer under it. */
export function newHostBox(
  memberId: string,
  view: FeedbackView,
  csrf: string,
  now: Date,
): SafeHtml;
```

- `HostRequestDeps` gains `feedback?: () => Promise<Pick<PostgresFeedbackRepository, 'about' | 'add' | 'askAgain'>>`.

Title: "What their co-hosts said", then "Only leadership sees this". Each answer shows the answer, who said it, when, and their note. Under an event: "No answer yet · asked 5 days ago, reminded once" with **Ask again**, or "Not asked" with **Ask for feedback**, which adds asks for that event's other hosts and closes 7 days later.

The mark goes away once someone is no longer a New host. The box stays whenever answers exist, so a "Not yet" is never lost.

`POST /hosts/feedback/ask` takes `event` and `about`, checks Leadership live, and builds the list of people to ask from the snapshot, never from the form. The result says "They'll get a message between 10 AM and 8 PM Pacific."

- [ ] **Step 1: Write the failing tests**

```ts
it(
  'lists two events and three answers, newest first, each with who, event and date',
);
it('shows "They didn\'t come" without changing the hosted count');
it('keeps the box, without the mark, after they hosted alone');
it('shows a moderator nothing, and never reads the feedback');
it('says feedback can\'t be read when the store fails, never "No answer yet"');
it('refuses the POST from a moderator, and when Leadership cannot be checked');
it('refuses an event the person did not co-host');
it('says "They were already asked today." for a second Ask again');
```

- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement.**
- [ ] **Step 4: Run** lint, `yarn test`, the type check and the integration tests. Expected: all pass.
- [ ] **Step 5: Screenshots** of Home, the form and the request card. Commit - `feat: show leadership what a new host's co-hosts said`. Open PR 2.

---

## PR 3: the Discord warning

### Task 6: A private warning before approving a New host

**Files:**

- Modify: `src/lib/hosts/discordRequests.ts`, `src/lib/hosts/requestPost.ts`, `src/commands/meetup/createEvent.ts`, `src/web/host/hostServices.ts`
- Test: `tst/lib/hosts/discordRequests.test.ts`

**Interfaces:**

- Consumes: `hostRecords` (Task 1).
- Produces:

```ts
export const APPROVE_ANYWAY_ID = (id: string, version: number) =>
  `request-approve-anyway:${id}:${version}`;
export const APPROVE_ANYWAY_ID_PATTERN: RegExp;
export function handleApproveAnywayPress(
  deps: DiscordRequestDeps,
  interaction: ButtonInteraction,
): Promise<void>;
// DiscordRequestDeps gains
isLeadership: (discordUserId: string) => Promise<boolean>;
/** Rejects when it cannot be read. */
newHost: (meetupMemberId: string) => Promise<'new' | 'not-new' | 'off'>;
```

On Approve, for a waiting regular-tier request whose start has not passed: check Leadership first. Only a leader can get the warning; anyone else goes on to `decide`, which refuses them as today. The warning is ephemeral: "**This is a new host.** Read what their co-hosts said before you approve.", a link button to that request in the queue, and **Approve anyway**. If the record can't be read: "We can't check whether this is a new host right now. Look at the request before you approve.", with the same buttons.

- [ ] **Step 1: Write the failing tests**

```ts
it('warns a leader and decides nothing'); // decide not called, ephemeral: true
it('approves with the version the warning was made for'); // changed since -> the normal 'stale' text
it('never tells someone outside Leadership that this is a new host');
it('approves at once for not-new, off, and a Community Host');
it('warns when the record cannot be read');
it('leaves Deny as it is');
it('puts nothing about a new host on the public post');
```

- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement. Step 4: Run** lint, `yarn test` and the type check. Expected: all pass.
- [ ] **Step 5: Commit** - `feat: warn before approving a new host in Discord`. Open PR 3.

---

## PR 4: the co-host's side

### Task 7: Step 4 on Become a host

**Files:**

- Modify: `src/lib/hostingPath/progress.ts`, `src/web/host/pathPage.ts`, `src/web/host/hostDeps.ts`, `src/lib/repositories/postgresFeedbackRepository.ts`
- Test: `tst/lib/hostingPath/progress.test.ts`, `tst/web/host/pathPage.test.ts`

**Interfaces:**

- Produces:

```ts
export type FeedbackStep = 'none' | 'waiting' | 'done' | 'passed';
/** Any answer: done, for good. Else any open ask: waiting. Else asked but closed: passed. */
export function feedbackStep(asks: { answered: boolean; closesAt: Date }[], now: Date): FeedbackStep;
// pathProgress takes feedback: FeedbackStep. waiting -> 'feedback'; done, passed -> 'request'; none -> as today.
// PostgresFeedbackRepository: no answer, note or name leaves this method
progressOf(memberId: string): Promise<{ eventTitle: string; answered: boolean; closesAt: Date }[]>;
```

- `PathPageDeps` gains `feedback: (memberId: string) => Promise<{ step: FeedbackStep; eventTitle?: string }>`.

Step name: "Your host tells us how it went". Waiting is mockup `03`; done is mockup `04`. When waiting, step 5 reads "Open" instead of "Later", because they don't have to wait. `passed` shows "Not needed". If it can't be read, step 4 shows "Not available" and the rest stays as today. Events they went to and the quiz show Done only when they are.

- [ ] **Step 1: Write the failing tests**

```ts
it('waits after the first co-hosted event, with a link to request their own');
it('stays done when a later ask is open'); // [answered, open] -> 'done'
it('renders the same page for all four answers'); // byte for byte, by answer
it('moves on after 14 days without an answer'); // 'passed'
it('advances a member session too'); // isHost false, 'waiting' -> 'feedback'
it('looks as today for a host nobody was asked about');
```

- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement. Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** - `feat: show the feedback step on Become a host`

### Task 8: A note for the co-host

**Files:**

- Modify: `src/lib/repositories/postgresFeedbackRepository.ts` (columns `shared_note`, `shared_at`), `src/web/host/feedbackPages.ts`, `src/web/host/pathPage.ts`, `src/lib/hostingPath/cohostMessages.ts`, `src/web/routes/newHostBox.ts`, `src/web/host/hostDeps.ts`
- Test: `tst/web/host/feedbackPages.test.ts`, `tst/web/host/pathPage.test.ts`, `tst/integration/postgresFeedbackRepository.test.ts`

**Interfaces:**

- Produces:

```ts
// answer()'s input gains sharedNote: string | null. Once saved it is never changed; a later value is ignored.
notesFor(memberId: string): Promise<{ eventTitle: string; askedId: string; sharedNote: string; sharedAt: Date }[]>;  // newest first
// CohostNews gains 'note-left'; FeedbackPageDeps gains
canRead: (aboutId: string) => Promise<boolean>;              // the flag includes them; false: no second box
tellNote: (aboutId: string, event: { id: string; title: string }) => Promise<void>;
```

**The form.** Two bordered sections, the private one first:

1. A lock icon and the heading "For leadership only": the question, the four answers, "Anything leadership should know?", and "Sample Ben can't see this part."
2. The heading "A note for Sample Ben", tinted like the co-host strip: "Sample Ben reads this, and leadership can see it too. Don't put your answer here." The box is labelled "Your note to Sample Ben (optional)".

**The review screen.** Shown whenever the second box has text, before anything is saved: "Only leadership reads" with the answer and private note, "Sample Ben reads" with the note, then **Send** and **Change it**, which returns to the form with everything still filled in. It is the same POST: without `confirmed=1` it saves nothing. With an empty second box the form saves at once.

**Where the co-host reads it.** On Become a host, a card "A note from Sample Dee" with the event and the text. For 14 days, Home shows a row with a link there. The Discord message says `A host you worked with left you a note about <event>. Read it here: <link>`, never the text. Nothing says that a note is missing. Leadership sees it in the box as "Note to them".

- [ ] **Step 1: Write the failing tests**

```ts
it('shows the review and saves nothing until it is confirmed');
it('puts each text under the right reader on the review');
it('gives everything back on Change it');
it('saves at once when the second box is empty');
it('shows the co-host the note, and never the answer or private note'); // search the whole page for both
it('shows the same page with a note for "Yes" and for "They didn\'t come"');
it('sends one message, without the text, and none for a changed answer');
it('keeps the first note when the answer is changed later');
it('has no second box when the co-host cannot open the page'); // and a posted sharedNote is refused
it('escapes the note'); // '<b>' is shown as typed
```

- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement.**
- [ ] **Step 4: Run** lint, `yarn test`, the type check and the integration tests. Expected: all pass.
- [ ] **Step 5: Screenshots** of the form, the review, and the member's page waiting, done and with a note. Commit - `feat: hosts can leave their co-host a note`. Open PR 4.

---

## PR 5: before anyone asks to host

### Task 9: The New hosts page and staff Home

**Files:**

- Create: `src/web/routes/newHosts.ts`
- Modify: `src/lib/reports/dashboardPaths.ts` (`newHosts: '/hosts/new'`), `src/web/pages.ts` (nav, after Requests), `src/web/routes/home.ts`, `src/web/routes/dashboardPages.ts`, `src/web/dashboardDeps.ts`
- Test: `tst/web/routes/newHosts.test.ts`, `tst/web/routes/home.test.ts`

**Interfaces:**

- Consumes: `newHostBox` (Task 5), `hostRecords`, `recentEvents` (Task 3), `about`.
- Produces:

```ts
export const NEW_HOSTS_DAYS = 180;
/** New hosts who co-hosted in the last 180 days, latest event first. */
export function newHostRows(
  events: HostedWith[],
  records: Map<string, HostRecord>,
  asks: FeedbackAsk[],
): { memberId: string; asks: FeedbackAsk[]; latest: HostedWith }[];
```

The page is mockup `07` with every answer per person, and the filters All, Not yet, and No answer. "Not yet" lists people whose latest answer is that. Someone who isn't in Leadership sees "Only the 1.5 Leadership Team can see this page." (403).

Staff Home, leaders only: "2 new answers about co-hosts", for answers from the last 7 days, linking to the page; and "New host" beside a waiting request from one. Nothing tracks who has read what.

- [ ] **Step 1: Write the failing tests**

```ts
it('lists each New host once, with all their answers, newest first');
it('drops someone once they hosted alone');
it('filters by the latest answer');
it('gives a moderator 403 and no names, and Home without the row');
it("says the list can't be read when the snapshot or store fails");
it('is a 404 with the flag Off');
```

- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement. Step 4: Run** lint, `yarn test` and the type check. Expected: all pass.
- [ ] **Step 5: Screenshots, commit** - `feat: a New hosts page for leadership`. Open PR 5.

---

## PR 6: the welcome message

### Task 10: Welcome someone after their first co-hosted event

Its own small PR, right after the feedback PRs (Hai, 2026-12-23). It starts once leadership has given the text it sends by hand today. Nothing else depends on it.

**Files:**

- Create: `src/lib/hostingPath/welcomeMessage.ts` (the text, as one constant)
- Modify: `src/lib/hostingPath/feedbackTick.ts`, `src/lib/repositories/postgresFeedbackRepository.ts` (table `cohost_welcomes`, member id as the key)
- Test: `tst/lib/hostingPath/feedbackTick.test.ts`, `tst/integration/postgresFeedbackRepository.test.ts`

**Interfaces:**

- Produces: `claimWelcome(memberId: string, now: Date): Promise<boolean>`, true once per member, ever.

It uses the same tick, hours and flag. It goes to a New host whose first counted event was co-hosted, is after `startedAt()` and is at most 7 days old.

- [ ] **Step 1: Write the failing tests:** sent once, the day after the first co-hosted event; not after the second; not for a first event hosted alone; not outside the flag; says nothing about feedback.
- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement. Step 4: Run all checks.** Expected: all pass.
- [ ] **Step 5: Commit** - `feat: welcome new co-hosts`. Do Task 11, then open PR 6.

### Task 11: Delete feedback 12 months after the event

Decided by Hai on 2026-12-23 (board N24, option A: "Delete 12 months after the event"). It covers the whole row: the answer, the comment for leadership and the note to the co-host. A member id and one fact are kept, with no date, so nobody's steps go back: "the feedback step is done" for someone who was answered about, or "has co-hosted" for someone who co-hosted and nobody answered about (board N57). It needs nothing from Task 10. If the welcome text is late, ship this task as its own PR: the first rows are only due for deletion 12 months after the first ask.

**Files:**

- Modify: `src/lib/repositories/postgresFeedbackRepository.ts`, `src/lib/hostingPath/feedbackTick.ts`
- Test: `tst/integration/postgresFeedbackRepository.test.ts`, `tst/lib/hostingPath/feedbackTick.test.ts`

**Interfaces:**

- Produces: `FEEDBACK_KEPT_MONTHS = 12`; `purge(now: Date): Promise<number>`, deleting every `cohost_feedback` row whose `event_at` is more than 12 months before `now`, and returning how many.

The tick calls it once a day (a Redis key with a day's lifetime, taken after the lease), whatever the hour and whatever the flag says: turning the feature off must not keep old answers. A failed purge is logged and tried again the next day; it never stops the asks.

- [ ] **Step 1: Write the failing tests:** a row whose event was exactly 12 months ago stays, and one a minute older goes; answered, unanswered and closed rows all go; rows about other events stay; it runs once a day, also outside 10 AM to 8 PM and with the flag Off; a failure does not stop the asks; the page for an ask that was deleted is the normal 404.
- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement. Step 4: Run all checks.** Expected: all pass.
- [ ] **Step 5: Commit** - `feat: delete co-host feedback 12 months after the event`.

---

## After each merge

- [ ] PR 2: at stage Leadership, ask Hai to check the first real ask on Home and in Discord before the flag is widened.
- [ ] Nothing here changes a config var or Meetup.
