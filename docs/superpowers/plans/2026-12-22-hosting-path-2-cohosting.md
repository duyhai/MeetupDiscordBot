# Hosting Path, Plan 2: Volunteering to Co-host

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hosts open an event to co-hosts, members who passed the quiz volunteer, and an accepted volunteer becomes a co-host on Meetup.

**Architecture:** A new store holds openings, requests, comments and the host changes the site made. New pages under `/host/path/cohost` use it. Accepting and removing share one function that reads the event live, sends the complete host list and reads it back. A config var limits which events that function may change until a live test passes.

**Tech Stack:** TypeScript (ESM), Express, Postgres (`pg`), discord.js, Vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-21-hosting-path-design.md`, step 3 and "Telling people"

## The two PRs

| PR | What | Changes Meetup? |
|---|---|---|
| A | Opening events, the list, volunteering, withdrawing, comments, declining (Tasks 1-4) | No |
| B | Accepting, stepping down, removing, the audit, Discord messages (Tasks 5-7) | Only events named in `COHOST_WRITE_EVENTS` |

Both stay behind the `hosting-path` flag at stage Leadership.

**Change from the spec.** The spec wants a live test before this is merged. Only the running app may use the organizer login, so an unmerged branch cannot make that test. Instead PR B ships with Meetup writes off, and Task 8 turns them on for one event, then for all.

**Left for plan 3:** reminders for unanswered requests, "tell me when an event opens", the daily post, the Discord command's link, feedback, the New host mark, leadership's Co-hosting page.

## Global Constraints

- The repo is public: no member names, data or group statistics in code, tests, docs, screenshots or PR text. Never commit `.claude/` or `IDEAS.md`.
- `MAX_HOSTS = 5` (current hosts plus open spots), `MAX_WAITING = 3` per member, volunteering closes 2 days before the start, waiting requests close 1 day before. Notes and comments: 1,000 characters, plain text.
- `MEMBER_PATHS` stays an exact-match list. Member addresses carry ids in the query or form, never in the path.
- Every write: CSRF, a permission check made on the server for that request, and a clear result message.
- A failed read is never "0 events", "not suspended" or "no spots". Say it is unavailable and change nothing.
- Hosts never see a volunteer's no-shows or suspensions. Discord messages never quote notes or comments. `allowedMentions: { parse: [] }`.
- `editEvent` for hosts sends `eventId` and `eventHosts` only. A write is never repeated automatically.
- Schema changes are additive, idempotent and run under the dashboard schema lock (copy `ensureHostingPathSchema`).
- New copy: plain language, no em-dashes. Screenshots at desktop and 390px, made-up data, under `docs/screenshots/<date>-<topic>/`.
- Never connect tests to production. Integration tests use a throwaway Postgres and Redis.

## Review Focus

1. Two hosts accept different volunteers for the last spot at the same moment: one is added, the other is told the event is full (Tasks 1, 5).
2. Someone changes the hosts on Meetup between our read and our write: the read-back notices, nothing is marked accepted, staff are alerted (Task 5).
3. The app restarts halfway through an accept: Retry finds the volunteer already listed and finishes without a second write (Task 5).
4. A member opens another member's request by changing the id: the normal 404, with nothing about whether it exists (Task 4).
5. An event is cancelled or moved after people volunteered: it leaves the list, and accepting says why it cannot go ahead (Tasks 3, 5).

---

## PR A: opening, volunteering, comments

### Task 1: The store

**Files:**
- Create: `src/lib/repositories/postgresCohostRepository.ts`
- Modify: `src/lib/repositories/postgresEventRequestRepository.ts` (one column)
- Test: `tst/integration/postgresCohostRepository.test.ts`, `tst/integration/postgresEventRequestRepository.test.ts`

**Interfaces:**
- Produces:
```ts
export type CohostStatus =
  | 'pending' | 'accepting' | 'accepted' | 'needs_hand' | 'declined'
  | 'withdrawn' | 'removing' | 'stepped_down' | 'removed';
export interface Opening { eventId: string; spots: number; version: number }
export interface CohostRequest {
  id: string; eventId: string; meetupMemberId: string; memberName: string;
  note: string | null; status: CohostStatus; decisionNote: string | null;
  decidedBy: string | null; failure: string | null; version: number;
  createdAt: Date; updatedAt: Date;
}
export interface CohostComment { id: string; authorId: string; authorName: string; body: string; createdAt: Date }
export interface SiteHostChange { eventId: string; memberId: string; action: 'add' | 'remove'; at: Date }

class PostgresCohostRepository {
  static instance(): Promise<PostgresCohostRepository>;
  openings(eventIds: string[]): Promise<Map<string, Opening>>;
  setOpening(eventId: string, spots: number, seenVersion: number, actor: string): Promise<'saved' | 'stale'>;
  volunteer(input: { eventId: string; memberId: string; memberName: string; note: string | null }):
    Promise<{ code: 'created'; request: CohostRequest } | { code: 'already' | 'too-many' | 'declined-before' }>;
  get(id: string): Promise<CohostRequest | undefined>;
  forMember(memberId: string): Promise<CohostRequest[]>;
  forEvents(eventIds: string[]): Promise<CohostRequest[]>;
  /** pending -> declined | withdrawn; undefined when the version has moved on. */
  close(id: string, seenVersion: number, to: 'declined' | 'withdrawn', actor: string, note: string | null): Promise<CohostRequest | undefined>;
  /** Takes the event's one write slot; 'busy' when another request of it holds the slot. */
  claim(id: string, seenVersion: number, to: 'accepting' | 'removing', actor: string, stuckBefore: Date): Promise<CohostRequest | 'busy' | 'stale'>;
  finish(id: string, version: number, to: 'accepted' | 'needs_hand' | 'stepped_down' | 'removed' | 'pending', extra: { failure?: string; note?: string | null }): Promise<CohostRequest | undefined>;
  addComment(requestId: string, authorId: string, authorName: string, body: string): Promise<CohostComment>;
  comments(requestId: string): Promise<CohostComment[]>;
  recordHostChange(change: Omit<SiteHostChange, 'at'>): Promise<void>;
  hostChangesSince(eventIds: string[], since: Date): Promise<SiteHostChange[]>;
}
```
- `event_requests` gains `cohost_spots INTEGER NOT NULL DEFAULT 0 CHECK (cohost_spots BETWEEN 0 AND 4)`; `NewEventRequest` gains `cohostSpots?: number` (default 0).

Tables: `cohost_openings`, `cohost_requests`, `cohost_comments`, `cohost_request_events` (append-only history), `cohost_host_changes`. Two partial unique indexes on `cohost_requests` carry the rules: `(meetup_event_id) WHERE status IN ('accepting', 'removing')` is the per-event lock, and `(meetup_event_id, meetup_member_id) WHERE status IN ('pending', 'accepting', 'accepted', 'needs_hand', 'removing')` stops a second live request.

`openings()` returns the `cohost_openings` row, or for an event without one, `{ spots: cohost_spots, version: 0 }` from its published `event_requests` row. Nothing has to run at publish time, so a failed step there cannot lose the host's choice.

- [ ] **Step 1: Write the failing integration tests**

```ts
it('uses the create form choice until a host changes it');            // cohost_spots 2 -> {spots:2,version:0}; setOpening(…,1,0) -> {spots:1,version:1}
it('refuses a stale change to an opening');                            // same seenVersion twice -> 'saved', 'stale'
it('keeps one live request per member and event');                     // second volunteer() -> 'already'
it('allows volunteering again after withdrawing, not after a decline');// 'created'; 'declined-before'
it('stops at 3 waiting requests, also when four arrive at once');      // Promise.all of 4 -> 3 'created', 1 'too-many'
it('lets one request per event hold the write slot');                  // claim two of one event at once -> one request, one 'busy'
it('lets a stuck claim be taken again');                               // updated_at before stuckBefore -> claimed
it('refuses finish on an old version');                                // undefined, row unchanged
it('creates its schema twice without error');
```

`volunteer()` takes `pg_advisory_xact_lock(MEMBER_LOCK_CLASS, hashtext('cohost:' || member id))` so the count of 3 holds.

- [ ] **Step 2: Run them** - `yarn test:integration tst/integration/postgresCohostRepository.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the store and the column.**
- [ ] **Step 4: Run both integration files.** Expected: PASS.
- [ ] **Step 5: Commit** - `feat: store for co-host openings, requests and comments`

### Task 2: The rules

**Files:**
- Create: `src/lib/hostingPath/cohostRules.ts`
- Test: `tst/lib/hostingPath/cohostRules.test.ts`

**Interfaces:**
- Consumes: `HostEvent` (`hostEvents.ts`), `Opening`, `CohostRequest`.
- Produces:
```ts
export const MAX_HOSTS = 5;
export const MAX_WAITING = 3;
export const VOLUNTEER_CUTOFF_MS = 48 * 60 * 60 * 1000;
export const REQUEST_CUTOFF_MS = 24 * 60 * 60 * 1000;
/** Spots nobody has yet; accepted, accepting and needs_hand each use one. Never above MAX_HOSTS minus current hosts. */
export function spotsLeft(event: HostEvent, opening: Opening, requests: CohostRequest[]): number;
export function maxSpots(event: HostEvent, requests: CohostRequest[]): number;
export function isOpen(event: HostEvent, opening: Opening | undefined, requests: CohostRequest[], now: Date): boolean;
/** A pending request whose event starts within a day reads as closed; nothing has to run for it. */
export function hasLapsed(request: CohostRequest, event: HostEvent | undefined, now: Date): boolean;
export type VolunteerBlock = 'not-ready' | 'suspended' | 'banned' | 'already-host' | 'closed' | 'unavailable';
export interface VolunteerFacts {
  isHost: boolean; attended: number | undefined; quizPassed: boolean | undefined;
  suspended: boolean | undefined; banned: boolean | undefined;
}
export function volunteerBlock(facts: VolunteerFacts, event: HostEvent, memberId: string, open: boolean): VolunteerBlock | undefined;
```

- [ ] **Step 1: Write the failing tests.** Cover: 48 h exactly is open and one minute less is closed; 24 h likewise for `hasLapsed`; 4 hosts with 3 spots leaves 1; an accepted co-host already in `event.hosts` is not counted twice; a host skips attendance and quiz; each `undefined` fact gives `'unavailable'`, never a pass; a cancelled event (`counted: false`) is closed.
- [ ] **Step 2: Run** `yarn test tst/lib/hostingPath/cohostRules.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Pure functions, no I/O.
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** - `feat: rules for who can co-host what`

### Task 3: Opening an event, and the list

**Files:**
- Create: `src/web/host/cohostPages.ts`, `src/lib/hostingPath/cohostFacts.ts`
- Modify: `src/web/host/createPage.ts`, `src/web/host/hostPages.ts` (upcoming events on Home), `src/web/host/hostDeps.ts`, `src/web/host/hostRouter.ts` (`MEMBER_PATHS`), `src/web/host/pathPage.ts` (step 3), `src/lib/hosts/hostEvents.ts` and `src/lib/client/meetup/queries.ts` (venue city)
- Test: `tst/web/host/cohostPages.test.ts`, `tst/web/host/createPage.test.ts`, `tst/web/host/hostPages.test.ts`, `tst/web/host/hostRouter.member.test.ts`, `tst/web/host/pathPage.test.ts`

**Interfaces:**
- Produces:
```ts
export interface CohostPageDeps {
  store: () => Promise<PostgresCohostRepository>;
  upcoming: () => Promise<HostEvent[]>;          // group's ACTIVE events, the 5-minute cache
  facts: (memberId: string, isHost: boolean) => Promise<VolunteerFacts>;
  hostedCounts: (memberIds: string[]) => Promise<Map<string, number>>; // counted events, from the snapshot
  attended: (memberId: string) => Promise<number>;
  now: () => Date;
}
export function registerCohostPages(router: express.Router, deps: CohostPageDeps): void;
```
- `HostEvent` gains `city?: string`. Check the field on gql-ext with a token-free validation request before using it.
- `cohostFacts.ts` builds `VolunteerFacts` from the snapshot, quiz passes, suspension and ban stores. Reuse the suspension store's own rule for "active"; do not write a second one.

Behaviour:
- `GET /path/cohost` (in `MEMBER_PATHS`): open events, soonest first, with title, date, city, hosts and how many events each has hosted, and spots left. Someone not ready sees which step is missing and no list. An empty list says "No events need a co-host right now. Check back soon."
- Create form: "Open to a co-host?" Yes (preselected) or No, and a number of spots from 1 to 4, preset 1. Only for people in the flag's audience; for anyone else the field is absent and a posted value is ignored.
- Home, on each upcoming event of a host in the audience: open, close, or change the spots. `POST /events/:eventId/cohosts` with `spots` 0 to `maxSpots`. Only a current host of that event, with the host role.
- Path page: step 3 becomes "N events need a co-host" with a link. If that cannot be read, the step shows without a number.

- [ ] **Step 1: Write the failing tests.** Name at least: flag off gives 404 on every new address; a member below 3 events sees no list; Meetup unavailable gives 503 and no "nothing open" text; a non-host of the event gets 403 on the spots form; spots above the cap are refused with the allowed number; a stale version says the setting changed; an event cancelled on Meetup is not listed; the create form keeps the choice after a validation error; someone outside the audience posting `cohost_spots=3` saves 0.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `yarn test tst/web/host`. Expected: PASS.
- [ ] **Step 5: Commit** - `feat: open an event to co-hosts and list open events`

### Task 4: Volunteering, the request page, comments and declining

**Files:**
- Modify: `src/web/host/cohostPages.ts`, `src/web/host/hostRouter.ts` (`MEMBER_PATHS`), `src/web/host/hostPages.ts` (Home: requests waiting for me, my requests)
- Test: `tst/web/host/cohostPages.test.ts`, `tst/web/host/hostRouter.member.test.ts`, `tst/web/host/hostRouterFromEnv.test.ts`

**Interfaces:**
- Produces:
```ts
export type RequestViewer = 'volunteer' | 'host' | 'leader';
/** undefined means 404: this person has no business knowing it exists. */
export function requestViewer(request: CohostRequest, event: HostEvent | undefined, session: { userId: string; role: 'host' | 'member' }, leader: boolean): RequestViewer | undefined;
```

| Address | Who |
|---|---|
| `POST /path/cohost/volunteer` (`event`, `note`) | Ready member or host |
| `GET /path/cohost/request?id=` | Volunteer, current hosts of the event with the host role, leadership |
| `POST /path/cohost/withdraw`, `POST /path/cohost/comment` | Volunteer; volunteer, hosts and leadership |
| `POST /cohost/decline` (`id`, `version`, `note`) | Current hosts of the event with the host role |

The four `/path/cohost...` addresses join `MEMBER_PATHS`. `/cohost/decline` does not.

The request page shows the event, the status in plain words, the note, the decision note and the thread. Hosts and leadership also see events attended and hosted. A host outside the flag's audience can still open and answer a request on their own event. Volunteering re-reads every fact; nothing is trusted from the form. All results use post, redirect, get. Until PR B, the page tells hosts that accepting is coming and offers Decline only.

- [ ] **Step 1: Write the failing tests.** Name at least: another member's id gives the same 404 as an unknown id; a first-time co-host sees their own request and no host page; no-show and suspension data never appear in a host's view; a suspended member is refused, and an unreadable suspension store gives 503 with nothing saved; a comment with HTML is shown as text; 1,001 characters are refused with the text kept; an empty comment is refused; declining twice says it was already answered; withdrawing after a decline changes nothing; a request on an event starting within a day reads "closed" and cannot be answered; a host outside the audience can open and decline.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** lint, `yarn test`, the type check and the integration tests. Expected: all pass, no type errors in `src` or `tst`.
- [ ] **Step 5: Screenshots** of the create form, Home, the list, and the request page as volunteer and host. Commit - `feat: volunteer to co-host, with a comment thread`. Open PR A.

---

## PR B: changing the hosts on Meetup

### Task 5: The one function that changes hosts

**Files:**
- Create: `src/lib/hostingPath/changeHosts.ts`
- Modify: `src/lib/client/meetup/queries.ts`, `types.ts`, `gqlClient.ts` (`getEventForHosts`: status, dateTime, hosts, title, RSVP settings, and RSVP state)
- Test: `tst/lib/hostingPath/changeHosts.test.ts`

**Interfaces:**
- Produces:
```ts
export interface LiveEvent { id: string; title: string; status: string; dateTime: string; hostIds: string[]; rsvp: string /* stable JSON of limits and open state */ }
export interface ChangeHostsDeps {
  store: Pick<PostgresCohostRepository, 'claim' | 'finish' | 'recordHostChange'>;
  read: (eventId: string) => Promise<LiveEvent>;                       // fresh, never cached
  write: (eventId: string, hostIds: string[]) => Promise<unknown>;     // editEvent, organizer client, no retry
  writesAllowed: (eventId: string) => boolean;
  alert: (entry: LogEntry) => Promise<unknown>;
  now: () => Date;
}
export type ChangeCode = 'done' | 'needs-hand' | 'busy' | 'stale' | 'full' | 'started' | 'cancelled' | 'unavailable' | 'not-enabled';
export function acceptVolunteer(deps: ChangeHostsDeps, request: CohostRequest, actor: string, note: string | null): Promise<ChangeCode>;
export function removeCohost(deps: ChangeHostsDeps, request: CohostRequest, actor: string, as: 'stepped_down' | 'removed'): Promise<ChangeCode>;
/** COHOST_WRITE_EVENTS: unset or empty = none, 'all' = every event, else a comma-separated list of event ids. */
export function cohostWritesFromEnv(env: Record<string, string | undefined>): (eventId: string) => boolean;
```

Order for accepting:
1. `writesAllowed`, else `not-enabled`. Nothing claimed.
2. `claim(..., 'accepting')`. A claim older than 10 minutes may be taken again.
3. `read`. Cancelled, started, or `hostIds.length >= MAX_HOSTS`: `finish` back to `pending`, return the reason. If the read fails: the same, `unavailable`.
4. Volunteer already listed: `finish('accepted')`, no write.
5. `recordHostChange`, then `write(eventId, [...hostIds, volunteer])`.
6. `read` again. `accepted` only when the volunteer and every earlier host are listed and `title` and `rsvp` are unchanged. Anything else, including a refused write or a failed read-back: `needs_hand` with a plain `failure`, and an alert with no mentions.

Retry on `needs_hand` runs the same steps. Removing mirrors this: it sends the list without that person, refuses anyone the site did not add, and on failure returns to `accepted` with `failure` set.

- [ ] **Step 1: Write the failing tests.** One per numbered outcome, plus: the write carries only the event id and the full host list, in the original order; two accepts for the last spot give one `done` and one `busy` or `full`; an earlier host missing from the read-back gives `needs-hand` and an alert; changed RSVP settings give `needs-hand` even though the volunteer is listed; Retry after a crash at step 5 makes no second write when the volunteer is listed; a failed `finish` after a good write alerts and does not say the volunteer was refused; removing leaves everyone else; each env value of `COHOST_WRITE_EVENTS`.
- [ ] **Step 2: Run** `yarn test tst/lib/hostingPath/changeHosts.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Check the new query against gql-ext without a token first.
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** - `feat: add and remove a co-host on Meetup, checked by reading back`

### Task 6: Accept, step down, remove, and a quiet audit

**Files:**
- Modify: `src/web/host/cohostPages.ts`, `src/web/host/hostRouter.ts` (`MEMBER_PATHS`: `/path/cohost/step-down`), `src/web/host/hostServices.ts`, `src/web/host/hostDeps.ts`, `src/lib/eventAudit/alerts.ts`, `src/lib/eventAudit/job.ts`
- Test: `tst/web/host/cohostPages.test.ts`, `tst/lib/eventAudit/alerts.test.ts`, `tst/integration/eventAuditJob.test.ts`

**Interfaces:**
- Consumes: Task 5.
- Produces:
```ts
/** True only when the difference between old and new hosts is exactly what the site changed. */
export function explainedBySite(change: EventChange, siteChanges: SiteHostChange[]): boolean;
```

`POST /cohost/accept`, `POST /cohost/retry` and `POST /cohost/remove` are for current hosts of the event with the host role, checked against a fresh read of the event. `POST /path/cohost/step-down` is for the accepted volunteer, until the start. Each `ChangeCode` has one plain sentence. `needs-hand` tells the host to add the person on Meetup themself and shows Retry. `not-enabled` says "Accepting isn't switched on for this event yet." An explained change is still stored in the audit's history; only its alert is skipped.

- [ ] **Step 1: Write the failing tests.** Name at least: a member posting to `/cohost/accept` gets 403; someone removed as host on Meetup a minute ago can no longer accept; every `ChangeCode` has its message; step down is refused after the start; the site adds A and someone adds B on Meetup in the same pass: the alert still goes out; the site's change alone: no alert, history kept; if site changes cannot be read, the alert goes out.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `yarn test tst/web/host tst/lib/eventAudit`. Expected: PASS.
- [ ] **Step 5: Commit** - `feat: accept and remove co-hosts from the site`

### Task 7: Discord messages

**Files:**
- Create: `src/lib/hostingPath/cohostMessages.ts`
- Modify: `src/web/host/cohostPages.ts`, `src/web/host/hostDeps.ts`
- Test: `tst/lib/hostingPath/cohostMessages.test.ts`, `tst/web/host/cohostPages.test.ts`

**Interfaces:**
- Produces:
```ts
export type CohostNews = 'volunteered' | 'withdrawn' | 'accepted' | 'declined' | 'commented' | 'stepped-down' | 'removed';
/** Never throws and never holds up the page: a closed inbox or no linked Discord is only logged, without ids. */
export function tellCohosts(deps: { discordIdFor: (meetupId: string) => Promise<string | undefined>; send: (discordId: string, text: string) => Promise<unknown> },
  news: CohostNews, event: { title: string }, requestUrl: string, toMemberIds: string[]): Promise<void>;
```

The person who acted gets no message. Each text names the event and links to the request, nothing more. Example: `Someone volunteered to co-host "Sample dinner". See their request: <link>`. For comments, one message per person and request every 10 minutes.

- [ ] **Step 1: Write the failing tests.** Each kind goes to the right people; the actor is left out; note and comment text never appear; a failed send leaves the page's result unchanged; Markdown and mentions in an event title are escaped; five comments in a minute send one message.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** lint, `yarn test`, the type check and the integration tests. Expected: all pass.
- [ ] **Step 5: Screenshots** of accept, needs a hand, and step down. Commit - `feat: tell people about co-host requests on Discord`. Open PR B.

### Task 8: The live test (with Hai)

Needs Hai's OK for the exact event and for each config change. It takes two people from leadership: the event's host and a volunteer.

- [ ] **Step 1:** Hai names an upcoming, unannounced event that starts more than 2 days from now. Write down its title, hosts, RSVP limits and open state.
- [ ] **Step 2:** After Hai's OK, set `COHOST_WRITE_EVENTS` to that event's id.
- [ ] **Step 3:** The host opens a spot, the volunteer asks, the host accepts. Check on Meetup: the volunteer is a host, and everything written down in Step 1 is unchanged.
- [ ] **Step 4:** The volunteer steps down. Check again: only they are gone.
- [ ] **Step 5:** Check that both got their Discord messages and that the audit posted no "hosts changed" alert.
- [ ] **Step 6:** All good and Hai agrees: set `COHOST_WRITE_EVENTS=all`. Anything wrong: unset it, put the event right by hand, and fix the cause first.
