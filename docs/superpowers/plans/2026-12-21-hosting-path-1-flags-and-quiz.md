# Hosting Path, Plan 1: Feature Flags, Path, Guide and Quiz

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Leadership can switch features on for chosen audiences, and members in the `hosting-path` audience see their path to hosting, read the guide and pass the quiz.

**Architecture:** A small flag service (pure audience rule, Postgres state, short in-process cache) used by both sites, with a staff page to change it. The path is a new set of pages under `/host/path`, reading attendance from the existing snapshot and storing quiz passes in a new table.

**Tech Stack:** TypeScript (ESM), Express, Postgres (`pg`), Vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-21-hosting-path-design.md`

## The whole build

| PR | What | Plan |
|---|---|---|
| 1 | Feature flags and the Features page (Tasks 1-3) | this file |
| 2 | Path, guide and quiz (Tasks 4-6) | this file |
| 3 | Opening events, volunteering, comments, accepting on Meetup | plan 2, after PR 2 and the live Meetup test |
| 4 | Feedback and the New host mark on the queue | plan 3 |
| 5 | Leadership's Co-hosting page, daily post, reminders | plan 3 |

PR 2 stays at stage Leadership until PR 5 is live. The live test of adding a co-host needs Hai's go-ahead and an unannounced event.

## Global Constraints

- The repo is public: no member names or data in code, tests, docs or screenshots. Never commit `.claude/` or `IDEAS.md`.
- Bar: `EVENTS_NEEDED = 3`. Flag key: `hosting-path`.
- Schema changes are additive, idempotent and run under the dashboard schema lock (copy `ensurePromotedHostSchema`).
- Every write: CSRF, live Leadership check where leadership-only (`leadershipOf`), and a clear result message.
- A failed read is never "0 events" or "flag on". Say it is unavailable and change nothing.
- Text goes through `html` / `memberText`. No role pings; `allowedMentions: { parse: [] }`.
- New copy: plain language, no em-dashes. PR bodies follow hai-dev-pr-descriptions, with before/after screenshots at desktop and 390px under `docs/screenshots/<date>-<topic>/`.
- Never connect tests to production. Integration tests use a throwaway Postgres and Redis.

## Review Focus

1. The database is down when a member opens the site: the page works and the flagged feature is hidden (Task 2).
2. A percentage is raised, then lowered: nobody flips back and forth between requests, and lowering removes only the most recently added (Task 1).
3. Two leaders change the same flag at once: the second is told it changed, not silently overwritten (Task 2, Task 3).
4. A leader who is already a host previews the path: they must reach it, although member pages normally differ by role (Task 5).
5. Someone posts quiz answers straight to the address without 3 events, or with the flag off: refused, nothing saved (Task 6).

---

## PR 1: Feature flags

### Task 1: The audience rule

**Files:**
- Create: `src/lib/features/flags.ts`
- Test: `tst/lib/features/flags.test.ts`

**Interfaces:**
- Produces:
```ts
export const FEATURES = {
  'hosting-path': { name: 'Hosting path', description: 'Members see their path to hosting, the guide and the quiz.' },
} as const;
export type FeatureKey = keyof typeof FEATURES;
export const FLAG_STAGES = ['off', 'leadership', 'beta', 'percent', 'on'] as const;
export type FlagStage = (typeof FLAG_STAGES)[number];
export interface FlagState { stage: FlagStage; percent: number } // percent 0-100, used only at 'percent'
export interface Viewer { meetupMemberId: string; leadership: boolean; betaTester: boolean }
export function bucketOf(key: FeatureKey, meetupMemberId: string): number; // 0-99
export function isInAudience(key: FeatureKey, state: FlagState, viewer: Viewer): boolean;
```

- [ ] **Step 1: Write the failing tests**

```ts
const member = { meetupMemberId: '4242', leadership: false, betaTester: false };
const leader = { ...member, leadership: true };
const tester = { ...member, betaTester: true };
const at = (stage: FlagStage, percent = 0) => ({ stage, percent });
const sees = (s: FlagState, v: Viewer) => isInAudience('hosting-path', s, v);

it.each([
  ['off', false, false, false],
  ['leadership', true, false, false],
  ['beta', true, true, false],
  ['percent', true, true, false],
  ['on', true, true, true],
] as const)('%s', (stage, l, t, m) => {
  expect([sees(at(stage), leader), sees(at(stage), tester), sees(at(stage), member)]).toEqual([l, t, m]);
});
it('100 percent includes everyone and raising it only adds people', () => {
  const ids = Array.from({ length: 2000 }, (_, i) => String(i + 1));
  const inAt = (p: number) => ids.filter((id) => sees(at('percent', p), { ...member, meetupMemberId: id }));
  expect(inAt(100)).toHaveLength(2000);
  expect(inAt(50)).toEqual(expect.arrayContaining(inAt(10)));
  expect(inAt(10).length).toBeGreaterThan(140);
  expect(inAt(10).length).toBeLessThan(260);
});
```

- [ ] **Step 2: Run** `yarn vitest run tst/lib/features/flags.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** `bucketOf` is the first 4 bytes of `sha256(key + ':' + id)` as an unsigned integer, modulo 100. In the audience when `bucketOf < percent`.
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: feature flag audience rule`.

### Task 2: Storing flags and the beta list

**Files:**
- Create: `src/lib/repositories/postgresFeatureFlagRepository.ts`, `src/lib/features/service.ts`
- Test: `tst/integration/postgresFeatureFlagRepository.test.ts`, `tst/lib/features/service.test.ts`

**Interfaces:**
- Consumes: Task 1 types; `dashboardPool`, `inDashboardTransaction` and the lock constants.
- Produces:
```ts
export interface StoredFlag extends FlagState { key: FeatureKey; version: number; changedBy: string | null; changedAt: Date | null }
export type FlagChange = { code: 'changed'; flag: StoredFlag } | { code: 'stale' | 'unchanged' };
class PostgresFeatureFlagRepository {
  static instance(): Promise<PostgresFeatureFlagRepository>;
  get(key: FeatureKey): Promise<StoredFlag>;            // no row: { stage: 'off', percent: 0, version: 0, changedBy: null, changedAt: null }
  set(key: FeatureKey, next: FlagState, seenVersion: number, actorDiscordId: string): Promise<FlagChange>;
  history(key: FeatureKey, limit?: number): Promise<{ stage: FlagStage; percent: number; actorDiscordId: string; at: Date }[]>;
  testers(): Promise<{ meetupMemberId: string; addedBy: string; addedAt: Date }[]>;
  isTester(meetupMemberId: string): Promise<boolean>;
  addTester(meetupMemberId: string, actorDiscordId: string): Promise<boolean>;    // false: already there
  removeTester(meetupMemberId: string, actorDiscordId: string): Promise<boolean>; // false: was not there
}
// service.ts
export interface FeatureService { enabled(key: FeatureKey, who: { meetupMemberId: string; leadership: boolean }): Promise<boolean>; forget(): void }
export function featureService(store: () => Promise<Pick<PostgresFeatureFlagRepository, 'get' | 'isTester'>>, options?: { now?: () => number; ttlMs?: number; deadlineMs?: number }): FeatureService;
```
- Tables: `feature_flags` (key primary key, stage and percent with CHECKs, changed_by, changed_at, version), `feature_flag_events` (append-only by trigger, as `promoted_host_events`), `beta_testers` (meetup_member_id primary key, added_by, added_at), `beta_tester_events` (append-only add and remove history).

- [ ] **Step 1: Write the failing integration tests:** `'an unset flag is off at version 0'`; `'set stores the stage, bumps the version and records history'`; `'a set on an old version is stale and changes nothing'`; `'two sets at once on version 0: one changed, one stale'`; `'percent 101 is refused by the table'`; `'adding a tester twice returns false and keeps one row'`; `'removing a tester keeps the history'`; `'the schema can be ensured twice'`.
- [ ] **Step 2: Write the failing service tests:** `'a store failure means hidden'` (rejecting store gives `false`, no throw); `'a store slower than deadlineMs means hidden'`; `'the flag is read once within ttlMs'`; `'a failure is not cached'`; `'isTester is asked only at beta and percent, and not for leadership'`; `'forget makes the next call read again'`.
- [ ] **Step 3: Run both.** Expected: FAIL.
- [ ] **Step 4: Implement.** Compare-and-set as in `PostgresPromotedHostRepository.change`. Service defaults: `ttlMs` 30_000, `deadlineMs` 1_000. Log only the key and error class.
- [ ] **Step 5: Run both.** Expected: PASS.
- [ ] **Step 6: Commit** `feat: store feature flags and beta testers`.

### Task 3: The Features page

**Files:**
- Create: `src/web/routes/features.ts`
- Modify: `src/lib/reports/dashboardPaths.ts` (`features: '/features'`, `featureFlag: '/features/:key'`, `featureTesters: '/features/testers'`), `src/web/pages.ts` (NAV group Settings, label "Features"), `src/web/routes/dashboardPages.ts`, `src/web/dashboardDeps.ts`
- Test: `tst/web/routes/features.test.ts`, plus the nav lists in `tst/web/routes/shell.test.ts` and `access.test.ts`

**Interfaces:**
- Consumes: the Task 2 repository, `leadershipOf`, `deps.audit`, `loadStaffNames`.
- Produces: `registerFeatureRoutes(router, deps)`; one shared `features: FeatureService` instance exported from `src/lib/features/service.ts` as `productionFeatures()`, whose `forget()` runs after a change.

Page: one card per `FEATURES` entry with its name, description, current stage in words, who changed it and when, and a form (stage, percent, hidden version). Below it, the beta list with add (Meetup member id) and remove. Everyone on staff can read it; only leadership can change it.

Stage labels, exactly: `Off`, `Leadership`, `Beta testers`, `Some members`, `Everyone`.

- [ ] **Step 1: Write the failing tests:** `'shows each feature with its stage'`; `'leadership can change the stage, and the change is audited'` (audit title `Feature stage changed`, fields Feature, From, To, By); `'a moderator sees no form and a POST is refused'`; `'Discord unreachable: refused, nothing saved'`; `'a missing CSRF token is refused'`; `'an unknown key is 404'`; `'percent outside 1-99 is refused at Some members'`; `'a stale version says it was changed by someone else and shows the current stage'`; `'adding a tester needs a numeric Meetup id'`; `'moving to Everyone asks for confirmation'` (first POST without `confirm=1` renders the confirm step and saves nothing).
- [ ] **Step 2: Run** `yarn vitest run tst/web/routes/features.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement,** following `hostPromotion.ts` for check order, refusal limits and redirects.
- [ ] **Step 4: Run** `yarn test`, `yarn lint` and the integration suite. Expected: PASS.
- [ ] **Step 5: Screenshots, commit** `feat: Features page for staged rollouts`, open PR 1.

---

## PR 2: Path, guide and quiz

### Task 4: Progress and quiz storage

**Files:**
- Create: `src/lib/hostingPath/progress.ts`, `src/lib/hostingPath/quiz.ts`, `src/lib/repositories/postgresHostingPathRepository.ts`
- Test: `tst/lib/hostingPath/progress.test.ts`, `tst/lib/hostingPath/quiz.test.ts`, `tst/integration/postgresHostingPathRepository.test.ts`

**Interfaces:**
- Consumes: `PostgresSnapshotRepository.memberEvents(meetupId)`, `countsAsAttended`.
- Produces:
```ts
// progress.ts
export const EVENTS_NEEDED = 3;
export type PathStep = 'attend' | 'quiz' | 'cohost' | 'feedback' | 'request';
export interface PathProgress { attended: number; needed: number; quizPassed: boolean; current: PathStep }
export function pathProgress(input: { attended: number; quizPassed: boolean; isHost: boolean }): PathProgress;
export function attendedCount(store: Pick<SnapshotReader, 'memberEvents'>, meetupMemberId: string): Promise<number>;
// quiz.ts
export const QUIZ_VERSION = 1;
export interface QuizQuestion { id: string; text: string; answers: readonly string[]; correct: number; why: string }
export interface GuideSection { id: string; title: string; points: readonly string[]; questions: readonly [QuizQuestion, QuizQuestion] }
export const GUIDE_SECTIONS: readonly GuideSection[]; // 4
export function gradeQuiz(answers: Record<string, string | undefined>): { passed: boolean; wrong: string[]; missing: string[] };
// repository, table hosting_quiz_passes (meetup_member_id, quiz_version, passed_at; one row per member and version)
hasPassed(meetupMemberId: string): Promise<boolean>; // any version: a pass never expires
recordPass(meetupMemberId: string, version: number): Promise<void>; // idempotent, keeps the first time
```

`current` is the first step not done: under 3 events `attend`, then `quiz`, then `cohost`. A host is at `request`. Plans 2 and 3 fill in `feedback`.

Quiz (draft for leadership to approve; correct answer in bold, order varied in code):

| Section | Question | Answers |
|---|---|---|
| What hosts do | Your event is full and a friend asks you to raise the limit for them. What do you do? | **Point them to the waitlist** / Raise the limit by one / Tell them to just show up |
| What hosts do | Someone at your event is making others uncomfortable. What do you do? | **Calm things down if you feel safe, then tell the Organizers** / Ignore it unless it happens twice / Keep it to yourself so nobody is embarrassed |
| Planning | How far ahead should you suggest an event? | **At least a week** / The day before / At least three months |
| Planning | What makes a good first event? | **Something small that you know well** / A big event with prepaid tickets / A weekend trip |
| Welcoming people | Someone new is standing alone. What do you do? | **Go say hi and bring them into a conversation** / Wait for them to join in / Message them after the event |
| Welcoming people | Half the people there are your close friends. What should you avoid? | **Spending the whole time with them** / Introducing them to new people / Asking them to help you |
| Money, cancellations and problems | You paid for tickets upfront and people back out. Who covers the loss? | **You do, as the host** / The group / The leadership team |
| Money, cancellations and problems | You have to cancel. What do you do on Meetup? | **Add CANCELED to the title, post a comment, then cancel without deleting** / Delete the event / Leave it up and don't go |

Guide points come from the wiki's Do, Don't, Getting Started, Welcoming New Members, Paid Events and Cancelling Events lists, 4 to 6 short points per section. Every correct answer must be stated in its own section's points, and `why` repeats that point.

- [ ] **Step 1: Write the failing tests:** progress at 0, 2, 3 attended, 3 plus quiz, and host; `attendedCount` leaves out a cancelled event and rejects when the store rejects; every question has 3 answers, a valid `correct` and a `why`; ids are unique; all correct passes; one wrong gives `passed: false` and that id; missing and unknown answers never pass; the repository records twice without error and keeps the first time.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: hosting path progress and quiz`.

### Task 5: The path page and home card

**Files:**
- Create: `src/web/host/pathPage.ts`
- Modify: `src/web/host/hostRouter.ts` (`MEMBER_PATHS` gains `/path`, `/path/guide`, `/path/quiz`), `src/web/host/hostLayout.ts` (nav item "Hosting path" shown when `showPath`; brand becomes `1.5 Gen Asians`), `src/web/host/hostPages.ts` (`memberBody` card), `src/web/host/hostDeps.ts`
- Test: `tst/web/host/pathPage.test.ts`, `tst/web/host/hostRouter.member.test.ts`

**Interfaces:**
- Consumes: `FeatureService.enabled`, Task 4.
- Produces:
```ts
export interface PathPageDeps {
  features: FeatureService;
  attended: (meetupMemberId: string) => Promise<number>;
  quiz: () => Promise<Pick<PostgresHostingPathRepository, 'hasPassed' | 'recordPass'>>;
}
export function registerPathPages(router: express.Router, deps: PathPageDeps): void;
```

`leadership` for the flag is `session.staffRoles?.includes('leadership') === true`. With the flag off for a viewer, `/path*` is the normal 404 and there is no nav item or card. Members and hosts in the audience both reach `/path`.

The card and page show the five steps from the spec with done, current and later states in words as well as marks. Until plan 2 ships, step 3 says "Coming soon".

- [ ] **Step 1: Write the failing tests:** `'flag off: 404, no nav item, no card'`; `'a leader who is a host can open the path'`; `'2 of 3 events: attend is current and the quiz is not linked'`; `'3 events: the quiz is current and linked'`; `'attendance unavailable: says so, shows no number and no quiz link'`; `'the flag service failing leaves Home working'`; `'the current step has aria-current="step"'`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `yarn vitest run tst/web/host`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: hosting path page and home card`.

### Task 6: The guide and quiz pages

**Files:**
- Modify: `src/web/host/pathPage.ts` (`GET /path/guide`, `GET /path/quiz`, `POST /path/quiz`)
- Test: `tst/web/host/pathPage.test.ts`

**Interfaces:**
- Consumes: Tasks 4 and 5.

The guide shows the four sections, a link to the full wiki guide (`GUEST_HOST_GUIDE_URL`) and, at 3 events, "Take the quiz". The quiz is one form with a radio group per question. A wrong try returns the form with their answers kept and `why` under each wrong one. A pass redirects to `/host/path?passed=1` with "You passed! Next, co-host an event."

- [ ] **Step 1: Write the failing tests:** `'anyone in the audience can read the guide'`; `'all correct saves the pass and redirects'`; `'one wrong: nothing saved, the reason shows, other answers stay selected'`; `'an unanswered question is named'`; `'2 events: POST refused and nothing saved'`; `'flag off: POST is 404 and nothing saved'`; `'attendance unavailable: POST refused, not treated as 0'`; `'a missing CSRF token is refused'`; `'the save failing says to try again'`; `'someone who already passed sees that, not the quiz'`; `'the page never contains which answer is correct before a try'`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `yarn test`, `yarn lint` and the integration suite. Expected: PASS.
- [ ] **Step 5: Screenshots** (0, 2 and 3 events, guide, failed try, passed; desktop and 390px), commit `feat: hosting guide and quiz`, open PR 2.

## After each merge

- PR 1: open Features on production and confirm `hosting-path` reads Off.
- PR 2: leadership sets the stage to Leadership, reads the quiz wording and confirms it. Update the wiki's "Attend at least 5 events" to 3 only when the path goes to Everyone.
