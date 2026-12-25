# The hosting path: from member to host

Status: approved by Hai 2026-12-21; feature flags added the same day at Hai's request. Calls
that are not Hai's are marked _my call_. Builds on
`2026-11-02-host-dashboard-design.md` and `2026-11-10-unified-requests-design.md`.

## Why

The group lives on members volunteering to host. Fewer newcomers do: the share of
people who host in the same year they first attend has fallen for two years
running. Members say it isn't clear how to start, and with this many
good hosts they assume they aren't needed. The wiki describes a path, but leaves
people to find a host and ask.

So the site walks each member through it, one visible step at a time:

```
Your path to hosting
✓ 1. Attend 3 events          3 of 3
✓ 2. Read the guide, pass the quiz
→ 3. Co-host an event         4 events need a co-host
  4. Get feedback from your host
  5. Request your own event
```

Success: more newcomers host in the calendar year they join, back above where the
share was before it started to fall.

## Goals

1. Every linked member sees where they are on the path and the next thing to do.
2. Hosts can open an event to co-hosts. Members volunteer, the host accepts or
   declines, and an accepted volunteer becomes a co-host on Meetup.
3. Leadership sees who is new, and what their co-host said, before approving a
   first solo event.

## Non-goals (this project)

- The shared events page and Discord event requests. They are the next project.
- Private messaging. Volunteer requests have a comment thread instead.
- Messaging the active members who already qualify. That can follow launch.
- Changing who approves events, or the Community Host (promoted) tier. Community
  Hosts still publish without the queue, as today.
- The Leadership dashboard button on the host site. It is a separate, smaller PR.

## Anti-goals

- Hosting history alone must never skip the leadership queue. Only the Community
  Host tier does, and leadership grants that by hand.
- An accepted volunteer who silently never appears as a host on Meetup.
- An edit that removes an event's existing hosts or changes its RSVP settings.
- Role pings, or feedback becoming visible to the person it is about.

## What exists

- `/` already redirects to `/host`. A linked member with no hosted events signs
  in with role `member` and may open only `MEMBER_PATHS` (Home and Wrapped).
- One past hosted event, co-hosted included, gives role `host` (`resolveHost`).
- `meetup_events` and `meetup_event_rsvps` hold every past event, its hosts and
  RSVPs, refreshed daily. `countedEvents.ts` is the rule for what counts.
- The queue (`src/web/routes/hostRequests.ts`) shows "N events hosted before".
- `editEvent` is live. Meetup's validator accepts `eventHosts` as a list of
  member ids on it. The bot has only ever set hosts on create.
- The event audit alerts staff when an event's hosts change.

## Approaches

1. **The site does it all (picked by Hai).** Accept adds the co-host on Meetup
   through the API and messages the volunteer on Discord. Most work, no loose ends.
2. **The site only matches people.** The host adds the co-host by hand. Quicker,
   but a forgotten step breaks feedback and the hosted count.
3. **Discord buttons.** Very visible, but posts scroll away and nobody sees their
   progress, which is the problem members named.

## The steps

### 1. Attend 3 events (Hai)

- Count past, counted events with a YES or ATTENDED RSVP, from the snapshot. No-shows
  Meetup still lists as YES are included, as in Wrapped.
- The number lives in one constant. It was 5 on the wiki; the wiki page must change.
- Below 3, the member can read the guide but not take the quiz _(my call)_.

### 2. Guide and quiz (Hai)

- The guide becomes four short sections on the site, taken from the wiki: what hosts
  do, planning, welcoming people, and money, cancellations and problems. Each ends
  with two questions, and the page links to the full wiki _(my call)_.
- Multiple choice, all eight needed, unlimited tries. A wrong answer shows why
  _(my call)_. Leadership approves the wording before launch.
- Passing is saved with the date and quiz version. It never expires _(my call)_.
- The quiz unlocks the co-host list. People who are already hosts skip it _(my call)_.

### 3. Co-host an event

**Opening an event.** The create form asks "Open to a co-host?", yes preselected
(Hai), with a number of spots, 1 by default. Any host of an upcoming event can open
or close it, or change the spots, from their home page. Spots plus current hosts may
not pass 5 _(Hai believes this is Meetup's limit; a few events list more, so the
number is a constant)_. The Discord command does not ask, so its events start closed,
and its reply links to the site _(my call)_.

**The list.** Upcoming open events with a spot left and at least 2 days before the
start _(my call)_: title, date, city, hosts, how many events each has hosted, spots.

**Volunteering.** One button and an optional note. Needs steps 1 and 2 (or host role),
no active suspension or ban, and not already a host of the event. At most 3 waiting
requests per member _(my call)_. A member can withdraw.

**Deciding.** Any current host of the event who already has the host role can accept or
decline, with an optional note (Hai). A first-time co-host does not get host pages
before their event: they see only their own request and its thread _(my call)_. They see the volunteer's name, events attended and events hosted. The
volunteer's no-shows are not shown to hosts _(my call)_. An unanswered request sends
one reminder after 2 days and closes a day before the event _(my call)_.

**Accepting.**

1. Claim the request so two hosts cannot both act, and take a per-event lock.
2. Read the event's hosts live. Stop if it is cancelled, started or full.
3. Send `editEvent` with the complete current host list plus the volunteer. Nothing else.
4. Read the event back. Mark it accepted only when the volunteer is listed and every
   earlier host still is.
5. If Meetup refuses or the read-back disagrees, keep it as "needs a hand": tell the
   host to add the co-host on Meetup, offer Retry, and alert staff. The next
   check that finds the volunteer listed finishes it.

The audit must not raise "hosts changed" for a change the site made itself.

**Stepping down.** An accepted co-host can step down, and a host can remove them, until
the event starts. The site removes only that person, with the same lock, full host
list and read-back as accepting, and the spot opens again. Neither can remove anyone
the site did not add _(my call)_.

**When nothing is open.** Co-hosting stays required before a first solo request, as on the
wiki. A member who has passed the quiz and finds an empty list can ask to be told when
an event opens _(my call)_.

**Comments.** Each volunteer request has one thread, visible to the event's hosts, the
volunteer and leadership (Hai). Plain text, 1,000 characters, no edit or delete.

### 4. Feedback (Hai)

- The day after each event a **New host** (step 5) co-hosts, each of the other hosts
  is asked, not only after the first one (changed 2026-12-23). Each of
  them is asked: "Would you be comfortable with them hosting on their own?" Yes, With
  some support, Not yet, or They didn't come, plus a note. "They didn't come" shows on the
  New host card; Meetup's hosted count is not changed _(my call)_. One reminder after 3 days.
- This follows Meetup's host list, not our requests, so co-hosts added by hand are
  covered. Only events after launch _(my call)_.
- Only leadership can read it. The form says so.
- The host can also leave the co-host a note, which the co-host reads on Become a host
  (Hai, 2026-12-23). It is kept apart from the answer, and nothing on that page hints at
  the answer.
- The first answer completes this step. Later ones only add to leadership's record.

### 5. Request your own event

- The existing create form and queue, unchanged for the member.
- The queue marks a requester **New host** when they have never been the only host of a
  past event and have hosted fewer than 3 _(Hai asked for this on the second event;
  the cut-off of 3 is my call)_. The card shows the events they co-hosted, with whom,
  and the feedback.
- Only leadership sees the mark and the feedback; moderators do not (Hai, 2026-12-23).
  Leadership sees every answer, newest first, with who said it, which event and when,
  under "What their co-hosts said".
- Feedback is deleted 12 months after its event: the answer, both notes, who was asked
  and which event (Hai, 2026-12-23). Only a Meetup member id and one fact are kept, with
  no date, so nobody's steps go back: "the feedback step is done" for someone who was
  answered about, or "has co-hosted" for someone who co-hosted and nobody answered about
  (board N57). If it cannot be read who co-hosted, nothing is deleted that day.
- Approving a New host in Discord first shows that leader a private warning
  (Hai, 2026-12-23).
- With no feedback yet, it says so and offers "Ask for feedback", which messages the
  co-hosts. Leadership can still approve; it is a warning, not a block _(my call)_.

## Telling people

- Discord direct messages for: a new volunteer, a decision, a new comment, a reminder and
  a feedback request. They name the event and link to the site; they never quote
  notes, comments or feedback.
- The bot also tells someone what became of their own request: their event was approved
  or not (with the reason staff wrote for them), their co-host request closed without an
  answer, or the event of an open one was cancelled. Checked every 10 minutes from 10 AM
  to 8 PM Pacific, once per outcome, never for one older than 2 days. A co-host request
  brings one such message at most, also when it closed because they volunteered for another
  event. Nothing is called cancelled while the group's list still has the event. Someone
  banned gets nothing; someone suspended is not asked to try again.
- No linked Discord, or messages turned off: the site's home page shows the same
  items, so nothing depends on a message arriving.
- One daily post in a Discord channel lists newly opened events, and nothing on days without
  any. Channel: #cohost-finder, Hai's pick. No pings.

## For leadership

A "Co-hosting" page in the staff dashboard: volunteer requests with status and
threads, feedback, and how many members are at each step. Read-only apart from "Ask
for feedback" and commenting.

## Constraints

- The repo is public: no member names or data in code, docs or screenshots.
- Existing rules hold: server-side permission checks, CSRF, no organizer token outside
  the app, `allowedMentions: { parse: [] }`, additive schema safe on every start.
- When Meetup, Discord or the snapshot cannot answer, say so and change nothing. Never
  treat a failed read as "0 events" or "not suspended".
- The brand line changes from "host dashboard" to "1.5 Gen Asians". Addresses stay under
  `/host`.

## Feature flags (Hai)

A new feature can be shown to a few people first, then to more. Each flag has one stage,
and each stage includes everyone in the ones before it:

| Stage        | Who sees the feature                              |
| ------------ | ------------------------------------------------- |
| Off          | Nobody                                            |
| Leadership   | The 1.5 Leadership Team                           |
| Beta testers | Leadership and the people on the beta list        |
| Some members | All of those, plus a chosen percentage of members |
| Everyone     | Everyone signed in                                |

- Leadership changes stages and the beta list on a "Features" page in the staff dashboard,
  without a deploy. Every change is recorded with who and when, and posted to the
  activity log.
- The same person always gets the same answer for a feature, and raising the percentage only
  adds people.
- If the flag cannot be read, the feature is hidden _(my call)_.
- A flag hides or shows. It never replaces a permission check.
- One beta list for all features, by Meetup member id, managed by leadership _(my call)_.
- A host asked about a volunteer can open that request even if the flag does not include them
  yet. Shared effects, like the daily post, wait for Everyone _(my call)_.
- This rolls out features inside one release. It does not split Heroku deploys.

## Order of work

1. Path card, guide and quiz.
2. Opening events, the list, volunteering, comments and accepting.
3. Feedback and the New host mark on the queue.
4. The leadership page, the daily post and reminders.

Feature flags come before all four. Everything sits behind the `hosting-path` flag until
all four are in and checked, so members never meet a half-finished path.

**Before part 2 is merged:** test adding a co-host on one unannounced real event, with Hai's
go-ahead, and confirm that the title, RSVP limits, open state and other hosts
are unchanged. `closeEventRsvps` is known to wipe limits, so this is not assumed safe.

## Left to the builder

Table shapes, page layout within the current style, job timing, and message wording other
than the quiz.
