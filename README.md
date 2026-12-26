# MeetupDiscordBot

A Discord bot for managing the 1.5 Gen Asian Meetup group

# How to fork repo and contribute back into the main repo

https://www.dataschool.io/how-to-contribute-on-github/

# How to set original repository as upstream

https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/configuring-a-remote-for-a-fork

# Development

- We recommend using VSCode for coding
- Once you install VSCode, use the `code-workspace` file to open the project
- Install the recommended plugins
- Install node js: https://nodejs.org/en/
- Install yarn: `npm install --global yarn`
- Download dependencies: `yarn`
- Run the script with `yarn dev`
- Fill out the API keys in the `.env` file
- If you are on Windows, turn off auto CRLF with this command: `git config core.autocrlf false`

# Commands

- `/meetup_identity_report [days]` — mods/organizers only. Downloads a
  self-contained HTML report of member photo and name changes over the last
  N days (default 7), with before/after thumbnails embedded, covering both
  Discord and Meetup.
- `/meetup_get_token [sweep_credential]` — sends your Meetup access token
  privately, and nothing else by default. With `sweep_credential: True`, mods
  and organizers running it in the server additionally see a long-lived
  refresh token, used to set `MEETUP_ORGANIZER_REFRESH_TOKEN` and enable
  Meetup-side identity monitoring; the bot then forgets their Meetup
  connection, so they are asked to connect again on their next Meetup
  command. See "Where the credential must come from" below.

The monthly no-show report is not a command. It is the No-show workspace on the
staff dashboard; months before September 2026 are under No-show history.

# Testing

We have two tiers of automated tests: fast unit tests and slower integration tests that hit real services.

- Unit tests: `yarn test` — no network or external services required. Runs on the pre-push hook and in CI.
- Integration tests: `yarn test:integration` — covers OAuth routes, the GraphQL client, and Redis caching.
- Run both: `yarn test:all`
- The Redis and Postgres integration suites are gated on the `REDISCLOUD_URL` / `DATABASE_URL` env vars: if unset, they skip with a warning. To run them locally, use the Docker stack below (`yarn test:integration:docker` is the one-shot version).
- The pre-push hook only runs unit tests (integration tests need Redis) — CI runs the integration tier separately, so don't expect `git push` locally to catch integration failures.

# Local testing with Docker
The integration suite needs a real Postgres (`DATABASE_URL`) and Redis (`REDISCLOUD_URL`). A `docker-compose.yml` at the repo root spins up both locally so you don't have to install them by hand.

## Install Docker (macOS, Apple Silicon)
We recommend [Colima](https://github.com/abiosoft/colima), a lightweight Docker runtime:
```
brew install colima docker docker-compose
colima start
```
As an alternative, Docker Desktop works too:
```
brew install --cask docker
```
(then launch Docker Desktop once so the daemon is running).

## Bring up the stack and run the integration tests
```
# Start Postgres + Redis and wait until both are healthy.
yarn docker:up

# Point the tests at the containers.
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/meetup_bot
export REDISCLOUD_URL=redis://localhost:6379

# Run the integration suite (Postgres + Redis suites now execute instead of skipping).
yarn test:integration

# Tear the stack down when you're done (the Postgres data volume is preserved).
yarn docker:down
```

`yarn docker:up` prints the exact `export` lines above after the services are healthy, so you can copy them straight from its output.

For a one-shot run that boots the stack, wires the env vars, and runs the integration tests in a single command:
```
yarn test:integration:docker
```
(This leaves the containers running; use `yarn docker:down` afterwards.)

**Rare local hang under Colima.** About 1 full integration run in 40 can stop with "Test timed out in 20000ms" or "Hook timed out in 10000ms", in a random file, with a `pool.end()` in `afterAll` hanging after it. That is a Postgres connect that never completes through Colima's port forward: a connect storm against the forwarded port stalled about 2 connects in 36,000, with no error and no server backend, and one suite run opens about 216 connections. The test pools set no `connectionTimeoutMillis`, so the stalled connect waits forever. CI has never shown it (no timeouts in 12 failed integration jobs across 200 runs, as of 2026-11-18). Rerun before blaming the branch.

The Postgres data volume survives `yarn docker:down`. If the schema ever changes shape or you want a clean slate, reset with `docker compose down -v`.

# Deployment

### Where have we met?

`WHERE_HAVE_WE_MET_LOOKUP` (optional) chooses how `/where_have_we_met` reads
the other person's attendance:

- unset, or any other value: check the attendee list of each event the
  requester went to. Works for any member; the default.
- `member-rsvps`: read the other person's RSVP list directly. Two requests
  instead of one per event, but not yet verified for a requester who isn't an
  organizer, and it doesn't fall back to attendee lists if it fails.

With `no-shows-both-sources` on, an event where a host marked either person as
a no-show on our site is left out.

### Co-hosts on Meetup

`COHOST_WRITE_EVENTS` (optional) says which events' hosts the site may change
on Meetup, when a host accepts or removes a co-host or one steps down:

- unset or empty: none. Accepting says it isn't switched on, and nothing
  changes. The default.
- a comma-separated list of Meetup event ids: only those events.
- `all`: every event.

It is read on every change, so taking it away stops the next one.
Declining, and accepting an event as it already is on Meetup, send nothing and
work either way.

When Meetup did not take a change, the request needs a hand: staff are alerted
and a host adds the co-host on Meetup. Every 10 minutes between 10 AM and 8 PM
Pacific, while `hosting-path` is at any stage but Off, the bot looks whether
Meetup lists them by now. If it does, nothing else about the event changed and
they are not banned or suspended, the request is finished and the volunteer
and the event's hosts are told once. This only reads Meetup. Anything else, and
a removal or step-down that did not finish, waits for a host on the request
page.

### Co-host feedback about a leader

Leaders read what co-hosts said about new hosts, but not what was said about
themselves. The staff site knows a leader's Meetup accounts from two places:

- the Meetup account linked to the Discord account they signed in with;
- the Meetup member on every request sent with that Discord account, so a
  leader who has since linked another Meetup account is still recognised.

Home, New hosts, Host requests and "Ask for feedback" all use both, and so do
the ban and suspension labels on Host requests and the warning in Discord. If
either can't be read, no answers or labels are shown, and nobody can be asked.

A leader can't be recognised when neither place connects the Discord account
they signed in with to the Meetup account the answers are about. They can then
read answers about themselves. For example:

- Their Discord account isn't linked and never sent a request, and the request
  came from their other Discord account. Only Host requests shows them the
  answers: Home and New hosts show none to a leader with no linked account.
- Their second Discord account is linked to a second Meetup account, and never
  sent a request as the first one.
- They linked another Meetup account, and never sent a request as the old one
  with this Discord account.

### Daily co-host post

`COHOST_FINDER_CHANNEL_ID` (optional) is the Discord channel id of
#cohost-finder. Without it there is no daily post.

- The post goes out only while both features, `hosting-path` ("Become a host")
  and `cohost-daily-post` ("Daily co-host post"), are at Everyone. Any other
  stage means no post.
- Set the channel only after a version with the `cohost-daily-post` switch is
  live, and unset it before rolling back to an older one. Older code has no
  separate switch: with the channel set and `hosting-path` at Everyone, it
  posts by itself.
- A day that older code handled can bring one false "may not have gone out"
  alert once the post is On. Nothing is posted twice.
- The first post covers events opened in the 24 hours before the first run
  with both features at Everyone. Events open for longer are never in a daily
  post; they are on the co-host page.
- An hour of failures in a row alerts the staff only while the post is On.
  While it is Off, or the switches have not been read since the start,
  failures are only in the process log. The bot reads the switches at least
  every 10 minutes, day and night. While they cannot be read it goes by what
  it read last, so switching the post Off just before the database fails can
  still bring that alert.

### Identity monitoring

**The schema migrates itself on deploy.** Production already holds the
identity tables from an earlier release (PR #61), in an older shape and with
live data. The first identity query after the new code boots runs a one-way
migration that reshapes them in place, preserving every change row, id and
stored image (see `src/lib/repositories/identitySchema.ts` and the
"Migrating the deployed schema" section of the Meetup identity spec). Two
consequences:

- **Rolling back the release does not roll back the schema.** The previous
  code cannot read the migrated tables, so a rollback leaves identity
  monitoring broken until rolled forward again.
- During the deploy's dyno overlap, the old dyno's identity writes fail once
  the new one has migrated. That window is seconds; the next sweep catches
  anything it missed.

**Discord needs no backfill.** Production's ~2,079 Discord baselines survive
the migration, so existing members are already baselined and will not be
reported as changed. What they lack is a stored avatar image (the column did
not exist before), so each sweep also *heals* baselines that have an avatar
hash but no image -- up to two minutes of fetching per sweep, so the whole
guild heals over the first few daily sweeps rather than in one. A member
whose image has not healed yet still has any change recorded; it just lacks a
before-image.

**Meetup does need a backfill**, once, so its ~6,000 existing members are not
reported as changed on the first digest. The backfill script opens its own
Postgres connection pool on top of whatever the running dyno already holds,
so run it outside a deploy window, not concurrently with one.

Each first sighting also fetches that member's current photo into the
baseline -- the bytes a future change is shown against -- so the backfill
makes one bounded HTTP request per photo and takes substantially longer than
a later sweep: budget roughly 15-30 minutes. Any photo it fails to fetch is
healed by later sweeps, the same way as the Discord side.

**Never run the backfill during hour 18 UTC.** The scheduled sweep makes the
same full roster pass at that hour. Two passes racing each other can each
diff a member before the other advances the baseline, so the same change is
recorded twice.

1. Deploy (merge to `main`). The migration runs on the first identity query.
2. Get the sweep's credential from a **dedicated Meetup account**: one that
   is an organizer of the group and that nobody uses for their own Meetup
   commands. Sign in to meetup.com as that account, run
   `/meetup_get_token sweep_credential:True` in the server as an organizer,
   copy the refresh token from the reply, and set it as
   `MEETUP_ORGANIZER_REFRESH_TOKEN` in Heroku config. See "Where the
   credential must come from" below before doing this.
3. Run the Meetup backfill and confirm it reports 0 changes:

       DATABASE_URL=$(heroku config:get DATABASE_URL -a meetup-discord-bot) \
       MEETUP_KEY=$(heroku config:get MEETUP_KEY -a meetup-discord-bot) \
       MEETUP_SECRET=$(heroku config:get MEETUP_SECRET -a meetup-discord-bot) \
       MEETUP_ORGANIZER_REFRESH_TOKEN=$(heroku config:get MEETUP_ORGANIZER_REFRESH_TOKEN -a meetup-discord-bot) \
       yarn tsx scripts/backfillMeetupIdentity.ts

The Discord backfill script (`scripts/backfillIdentityBaseline.ts`) remains
for a fresh database. Running it against production is harmless but
unnecessary: with baselines present it behaves like a sweep, recording any
genuine drift as `backfill`-sourced changes.

Either backfill script exiting non-zero (including "0 scanned") means something is
wrong with credentials or connectivity, not that the roster is empty --
resolve it before the next digest runs.

#### Where the credential must come from

A Meetup grant must have exactly one thing refreshing it. The sweep refreshes
its credential every day, and the bot also refreshes each member's own
connection whenever they use a Meetup command. If both held the same grant
and Meetup rotates refresh tokens, each refresh would invalidate the other
holder's copy: the sweep would stop, or the member would be asked to
reconnect, at random.

So the seed must never be a token whose owner also uses Meetup commands:

- Use a dedicated Meetup account for monitoring, with organizer access to the
  group so it can read the roster.
- The refresh token is only shown with `sweep_credential: True`. Without the
  option the command shows an access token and leaves your connection alone.
- `/meetup_get_token` returns the token of whichever Meetup account your
  Discord user is connected with. If the reply comes back **without** a
  "connect your Meetup account" prompt first, it is from a connection saved
  earlier -- most likely your own account. Discard it, sign in to meetup.com
  as the dedicated account, and run the command again; this time you will be
  prompted, and the reply is the dedicated account's token.
- Showing the refresh token hands the connection over: the bot forgets it
  straight after the reply, so the sweep is the only holder. The next Meetup
  command you run will ask you to connect again -- sign back in to meetup.com
  as yourself first.

#### Replacing the Meetup organizer credential

Which steps you need depends on whether the *stored* credential still works.
The sweep resolves the stored pair first and only falls back to the config
var, so the two cases are genuinely different:

- **The grant was revoked or expired** (the sweep is alerting). The quickest
  fix is the dashboard's Renew organizer login page
  (`/dashboard/organizer-login`), signed in to Meetup as the dedicated
  account. The config var still works as a fallback: once Meetup definitely
  rejects the stored refresh token (`invalid_grant`, or a bare 401), the
  sweep tries `MEETUP_ORGANIZER_REFRESH_TOKEN`. A timeout, outage, 5xx, 429
  or `invalid_client` never falls through to it -- the stored token may be
  fine. So, signed in to meetup.com as the dedicated account (see above), run
  `/meetup_get_token sweep_credential:True`, copy the refresh token, set
  `MEETUP_ORGANIZER_REFRESH_TOKEN`.
- **The stored pair is still valid but you want a different grant** -- a new
  organizer, or rotating away from someone leaving. Setting the config var
  alone changes nothing, because the still-working stored pair keeps winning.
  Clear the stored row first, then set the var:

      DATABASE_URL=$(heroku config:get DATABASE_URL -a meetup-discord-bot) \
      yarn tsx scripts/backfillMeetupIdentity.ts --clear-credential

  Then set `MEETUP_ORGANIZER_REFRESH_TOKEN` to the new refresh token, obtained
  from the dedicated account as above. The
  next sweep seeds from it and stores the result.

Either way the new token must belong to the organizer account on record
(below): a token of any other Meetup account is refused before it is stored
or used, and the sweep alerts instead.

Revoking the old grant itself is done from Meetup's application settings;
clearing the row only stops this bot from using it.

#### Changing the recorded organizer account

The bot records the organizer account's Meetup member id (in
`oauth_credential_meta`) the first time it sees a working credential, and
from then on refuses any refreshed, seeded or renewed token that belongs to a
different account -- a personal account must never become the sweep
credential. There is no admin page for changing it yet. To move the sweep to
a different dedicated account:

1. Set `MEETUP_ORGANIZER_MEMBER_ID` in Heroku config to the new account's
   Meetup member id (digits only).
2. Delete the recorded id (this also clears any open failure episode):

       heroku pg:psql -a meetup-discord-bot
       DELETE FROM oauth_credential_meta WHERE key = 'meetup_organizer';

3. Renew from the dashboard (`/dashboard/organizer-login`) while signed in to
   Meetup as the new account. The page checks the account against
   `MEETUP_ORGANIZER_MEMBER_ID` and records it.

### Member bans

Bans live on the Suspensions page's **Banned** tab of the staff dashboard.
They are records only: the bot never removes anyone from Discord or Meetup;
staff do that by hand. Moderators and the 1.5 Leadership Team see the tab;
only the 1.5 Leadership Team can add, import, lift or upload a photo, checked
live with Discord on every action. The no-show workspace marks a banned
member's cards and refuses to record or link a suspension for them, and
`/meetup_record_suspension` refuses a CSV row for a member with an active
ban (a lifted ban does not block), lists it as "member <id> is banned" and
records the rest of the file. A number as long as a Discord id (17 to 20
digits) is refused as a Meetup member id when a ban or a suspension is typed or
imported; ones already stored stay as they are and can still be lifted.

- **Someone with an event coming up.** Add a ban looks for events the person
  hosts or co-hosts that are still to come. With none, the ban is saved at
  once. Otherwise a step in between asks "Ban now, or after the event?" and
  lists the events, soonest first, with the other hosts, the fee and who paid.
  It is a warning, never a block: "Ban now" saves exactly what was typed,
  "Don't ban yet" saves nothing and sets no reminder, and "Back to the form"
  keeps the text. The next steps show once more after saving. Adding another
  Meetup or Discord account to a ban shows the same in its check; a CSV import
  does not look. Only the 1.5 Leadership Team sees any of it, checked live.
  - *Where it comes from.* All of the group's upcoming events on Meetup, matched
    on each event's own list of hosts, so co-hosted ones are found. Meetup does
    not say who is the host and who a co-host. The list is kept for 5 minutes.
    When Meetup does not answer, the daily copy is used and the page gives its
    date; when that has nothing either, the page says the events couldn't be
    checked. Drafts are not looked at. An event that has started counts, marked
    "on now", until its start plus its length (three hours when unknown).
  - *How long it may take.* Before saving, Meetup gets 5 seconds and the whole
    look at most 7, with the copy read beside a slow Meetup. "Ban now" does no
    look-up of events. After saving, "Ban recorded." comes with the next steps
    within 3 seconds once Discord has confirmed the role, or says the events
    couldn't be checked. That Meetup did not answer is remembered for 30
    seconds; a blank name is not looked up in that time.
  - *Fees* (only while `event-fees` is not Off). Names of people the host marked
    as paid; people who only say they paid are counted. Another host's fee shows
    its price only. The host's payment details are never shown here. The site
    holds no money.
- **Reference view.** For the 1.5 Leadership Team only, the Banned page has a
  third choice beside Active and Lifted (`/dashboard/bans?show=reference`):
  every active ban as a large photo card, A to Z by name, with its ban number
  and banned-on date, sized to sit in a narrow window beside Meetup's pending
  requests. A person compares and decides; nothing there acts on anyone. It
  shows up to 200 bans (the most recently recorded, and says so past that).
  The "Filter by name" box works in the browser only: it is not a form, so a
  typed name is never sent to the server and never appears in an address,
  browser history or the router's logs. With scripts off there is no box and
  the page is the full list. For a Moderator the choice is absent and the
  address shows the Active list, like any unknown `show` value.
- **Other accounts and names.** An active ban can hold more Meetup ids (or
  profile links), Discord ids and names for the same person. They show as
  tags on the row, in the Manage pop-up and, for the names, on the Reference
  card, where the filter finds them too. A Discord id or mention, or a link
  to a Discord or Meetup profile, is refused as a name: it has a kind of its
  own, which takes the same forms. The 1.5 Leadership Team adds and removes
  them; Moderators only read them. An account that is a staff
  member's, or already on another ban, is not added until the person ticks
  that they checked it, and the other ban is never changed. Adding a ban for
  an account that another ban already lists records it and says so, or says
  that it could not check (a CSV import does neither). Removing an entry
  deletes it: what it was cannot be looked up afterwards. Each change posts to
  the moderation log with the ban number and the kind, never the id or name.
- **Who counts as banned.** One rule for the host site, event requests,
  co-hosting, suspensions and their CSV import, and the no-show workspace
  (`src/lib/repositories/bannedAccounts.ts`): the ban's own Meetup id, every
  other Meetup or Discord account recorded on it, and the account one of those
  is linked to. A name never counts; only the ban watch compares names. A
  lifted ban counts for nobody. For an event request both accounts on it are
  asked about, and the Discord account linked now. If the ban list can't be
  read, nobody new is let in and nothing is published.
- **An active ban closes the host site.** Signing in, pay links, linking an
  account, `/meetup_request_event` and publishing a waiting request are all
  refused. So the 1.5 Leadership Team gets no Approve for someone banned, on
  Host requests or in Discord; someone suspended can still be approved after a
  warning. Neither is shown to a leader about their own request; if publishing
  it fails for that, their card says only that it can't be published. A session
  that is already open is checked at most once a minute, and then ends. The
  page does not mention a ban. Lifting the ban opens everything again at once.
- **An active ban closes the staff dashboard**, whatever Discord roles the
  person holds: the Discord account they sign in with and the Meetup account
  linked to it are both looked up. Sign-in gives the usual "not staff" page.
  An open session is asked about with its role re-check, about every 10
  minutes; a ban ends every staff session of that person. If the ban list
  cannot be read, nobody new can sign in, and staff who are signed in keep
  working while the bot asks again about once a minute.
- **Tables.** `member_bans`, `member_ban_identities`, `member_ban_hits` and
  `member_ban_watch_state` are created on first use under the dashboard schema
  lock, whatever the `ban-watch` flag. No migration step is needed on deploy:
  a `member_ban_hits` table made by an earlier build gets its later columns
  added in the same step, and its rows count as already posted; a
  `member_ban_watch_state` table that only allows the RSVP cursor gets its
  check widened (found by the column it is on, whatever its name), and keeps
  its row and every value it already allowed. The checks on an existing
  `member_ban_hits` table are not rewritten.
- **Photos.** One photo per ban, at most 150 KB. An upload is re-encoded in
  the browser to WebP (JPEG on Safari) at most 512 px on a side; the server
  accepts only WebP or JPEG, re-checks the size and strips metadata. A lifted
  ban keeps its photo, and a re-ban starts with it.
- **Sweep fill.** At 18:00 UTC, with the identity digest, the bot fills a
  photo into active bans that have none: the linked Discord avatar, else the
  Meetup photo, else the newest stored identity image (recorded as
  `identity-thumb`). The stored image is used only when each live source is
  known to have no photo at all: the member is gone from it, or is still
  there with no avatar or Meetup photo. Any
  failed download, missing roster, failed link lookup or partial guild cache
  (the Discord sweep failed) defers the ban to the next day, so a bad day
  never locks in a smaller photo. At most 50 bans per run, a 90 s limit, and
  it never replaces a photo. It logs counts only.
  Sweep photos are kept small only by asking Discord for `size=256` and
  Meetup for `standardUrl` (then `thumbUrl`) and by the 150 KB cap; there is
  no 512 px check on them, unlike uploads.
- **Not yet checked on Safari or iPhone.** The upload has been exercised in
  Chrome (WebP, and the forced JPEG fallback) but not on a real Safari or
  iPhone. Someone must upload a photo from each before staff rely on uploads.
- **Importing the tracker's bans.** Run the local scripts in
  `.superpowers/backfill/` (gitignored): `ban_review.py` writes
  `ban-review.csv` and the extracted photos; after Stacey reviews it,
  `ban_to_import.py` turns it into the import CSV. Paste that into **Import
  bans**, upload each photo with **Upload photo**, then delete the local
  files. Nothing from the tracker is committed, put in a PR or posted to
  Discord.
- **Ban watch (flag `ban-watch`, ships Off).** Tells leadership when someone
  on the ban list, or a likely second account, shows up. It only reports:
  it never bans, declines, removes, blocks or changes a role, and it never
  writes to Meetup. With the flag Off nothing below runs. Any stage other
  than Off means fully on: the watch has no audience, so Leadership, Beta,
  Percent and On all behave the same.
  - *What a ban is known by.* Besides its Meetup member id and name, a ban
    can hold other Meetup ids, Discord ids and other names
    (`member_ban_identities`, at most 20 per ban), added on the Banned page
    (see "Other accounts and names" above). With none added, the watch still
    compares each ban's own Meetup id and name. Extra identities belong to
    the ban row: lifting a ban and banning the same member again makes a new
    row, and the old row's extra identities are not carried over. Add them
    again if they still apply.
  - *Daily, inside the identity digest (18:00 UTC).* After the photo fill: the
    roster the sweep just fetched (every member's id and name, every day;
    Meetup's roster also holds people who are not in the group, so only the
    statuses ACTIVE and LEADER count as members, and someone it lists as
    asking to join is checked as a join request; one on which nobody is known
    to be a member counts as not read), the
    upcoming RSVPs of banned ids that are in the group (at most 25 members a
    run and 5 pages each; a stored cursor moves on past the members that were
    reached, so each has a turn; a member whose read fails is skipped, and
    asked after the others from then on, on up to 5 places of the 25; after 3
    failed runs in a row the log says so), and pending join requests (members
    are dropped from that answer; someone else on the roster is alerted from
    it for an id only). Then, by id only, who
    is in the server (at most 25 lookups a run, with a cursor of its own; one
    lookup that fails loses only that id, until its next turn): the Discord
    ids on a ban, the accounts whose stored link to a Meetup account matches
    a ban, everyone already alerted on Discord, and the linked accounts of
    people who were alerted on a name in the group or on a join request and
    are gone from there. This is what catches a
    verify or join whose own check was skipped, timed out or failed. Whoever
    is found is reported as in the server, once, also when several checks
    saw them.
    The two extra Meetup reads are
    read-only and use the bot's stored organizer credential, like the sweep.
    Whether Meetup shows pending requests to the bot is not known: an empty or
    refused read posts nothing and logs one line with
    `pendingRead=ok|empty|unavailable` and
    `rsvpRead=ok|partial|failed|skipped` (a failed RSVP read, a missing
    organizer token included, is said, not shown as zero). The RSVP lookups
    stop after about 20 s and the server lookups after about 10 s, and go on
    from there the next day; the read of pending requests comes last and gets
    10 s in all. A 60 s limit, after which the run is cancelled and posts
    nothing more; it cannot delay or break the digest.
    An alert that is still waiting is checked again before it is posted: it
    is dropped when the person is not in the group now, and kept for the next
    run when the roster could not be read. Someone who comes back alerts
    again. The log line has the roster's size, how many people have each
    status, and how many were left out.
  - *At Discord verify and at a server join through the site.* The same
    comparison, bounded to 2 s in all per verify or join. The flow always
    continues. A verify posts one alert ("tried to verify", with the Meetup id
    used); the account link it records is not checked a second time. A link
    recorded by any other path is checked after it is saved. If the flag or
    the ban list cannot be read within the 2 s, the checks of the next minute
    are skipped, so a database that does not answer never slows each verify in
    turn; the next daily run catches those by id. The flag and the ban list
    are cached for 60 s per process: a ban lifted, added or changed can take
    up to 60 s to show in these checks (a lifted ban can still alert for that
    long).
  - *Near name.* Case, punctuation and invisible (zero-width) characters are
    ignored, and so are accents, the hamza and madda on Arabic letters, and
    Arabic and Hebrew vowel points. A name with an invisible character is read
    both with it as nothing and with it as a space. `Đ` and `Ð` count as `D`,
    `Ħ` as `H`, `Ł` as `L`, `ı` as `i`, `ø` as `o`, `æ` as `ae` and `ß` as
    `ss`. In kana, Thai and Indic scripts a mark makes another letter (`が` is
    not `か`, `राम` is not `रोम`) and is kept, except the Indic dot (nukta).
    The identical display name always matches, in any word order, whatever its
    length, number of words or script ("Minh N." and "Minh N.", a single name,
    a Chinese or Korean name). Besides that, two names match when every word
    is the same but one, and that one is the longest word of the name, at
    least 7 letters (6 for the shorter spelling), Latin letters only, and a
    single letter apart. So one word never matches two or more, a short given
    name never matches another one letter away under the same family name, a
    different or missing initial is a different name, and a look-alike letter
    from another alphabet is a different letter.
  - *What a stored link can tell.* The link between a Discord and a Meetup
    account is kept after a person leaves. It says who somebody is, never
    that they are there today or that they verified today. So a link alone
    never makes an alert: it only adds the Discord account to those the bot
    looks up in the server. When Discord does not answer, nothing is said
    about that account until its next turn. With more than 25 accounts to
    look up it takes several days to get round to everyone.
    The Meetup name saved with the link is used only when that day's roster
    was read, and neither it nor the join requests say what the person is
    called; and only for the Discord account of that same link. It serves for
    someone found in the server who was alerted on a name before (in the
    server, or in the group or on a join request before they left it), and
    for a held name alert about a Discord account. It may be out of date, and
    it is never in an alert or a log line. Name matches in the server are
    worked out after the join requests are read; only then does the cursor of
    the server lookups move on.
  - *Alerts.* One post in the bot alerts channel per ban, place and person
    (`member_ban_hits`). A Discord account counts once per ban however it was
    seen (verify, link or in the server); the Meetup group, a pending request
    and each RSVP are alerts of their own. A rerun or the next day does not
    repeat it, a lifted ban stops alerting, and a re-ban alerts again. A match
    on an id is still alerted after a match on a name (never the other way
    round). Someone who left and came back is alerted once again, for the
    Meetup group and for Discord separately: they count as having left the
    group only when a finished, non-empty roster read misses them and Meetup,
    asked by id, clearly says they are not a member (an answer that leaves them
    out does not count); and the server when Discord says they are not in it,
    when they leave or are kicked, or when a join through the site had to add
    them. A join request that is gone from a non-empty read of the requests and
    is made again alerts again. A failed, cut short or empty read never counts,
    so the only request in the list, declined and made again, is not seen as
    new. A request is also over once the person is in the group. RSVP alerts
    stay once per event. The daily run stores every hit before its cursors move
    on and before it posts, so one left over by the cap, the 60 s limit or a
    failed post is held for the next run. A held alert is checked again before
    it is posted, after that day's own id matches. It is dropped when the ban
    no longer lists the id, when the roster read that day does not have the
    person, when their RSVPs were read and the event is not among them, when
    the join request is gone, or when Discord says they are not in the server.
    When that cannot be checked, the alert says on which day it was seen. A
    held match on a name is posted only when the person's name is known, from
    that day's roster or join requests or else from the account link as said
    above, and is still close to a name on the ban; until then it waits. The
    same goes for what was held before the flag was switched Off. An alert is not posted, or stored, once the ban is
    lifted or no longer lists the id. Whatever a run finds counts as seen when
    the run began, so someone kicked, or joining, while it works is not taken
    for somebody who came back, or left. A row is marked posted after its post:
    when the post fails, or the bot dies in between, the next daily run posts
    it (after 10 minutes at the earliest), and only the process holding the
    claim posts. When the post lands but cannot be marked, the mark is tried 4
    times. When Discord takes the post but its reply is lost, the alert is sent
    again by a later run. Each claim carries a token, so a slow poster whose
    claim was taken over cannot release or mark the other's. One sighting that
    cannot be recorded is logged and the rest of the batch goes on. At most 10
    new alerts per run, id matches first (of those, at most 3 for one person's
    RSVPs, and the second and third only after everyone else's id matches of
    that run, held ones included), then one "more hits than usual" post that
    counts only what was
    never alerted; the rest come on the next runs. An alert carries ids, the
    ban record number and links: that ban (`/dashboard/bans?ban=12`, which
    opens it for Moderators and the Leadership Team, also once it is lifted),
    the person's Meetup and Discord profiles when those ids are known, and the
    event for an RSVP. Links are made from digits only. No name, reason or
    notes, and no ping of any kind; photos only with the `alert-photos` flag
    (see "Photos in the alerts"). Someone who has to sign in first comes
    back to that ban afterwards (`src/web/dashboardReturn.ts`: only pages under
    `/dashboard`). A name match says that shared names are
    common and it is most likely a different person.
  - *What it can still miss or get wrong.* Someone known only by name is found
    again in the server only through the link of the Discord account they come
    back with. Without one (never linked, link removed, or another Discord
    account) they are not alerted again until they verify again or show up in
    the group or the join requests; a held name alert about them waits just as
    long. Someone alerted on a name in the group or on a join request is looked
    for in the server only once the bot has seen them leave there, so a day or
    more later; who is back in the group too is alerted for the group only, and
    who was first alerted on a join request and has one open again, usually for
    the request only (for both if they came back to both between two runs). If
    the roster misses someone for a day, a person first alerted on a join
    request can get a "Check" for the server although they never left. That also means one "Check" for someone who left only the
    group and is still in the server. Names are compared in the server only for
    the ban a person was alerted for on a name: someone linked who is in the
    server but not in the group is not found when their name is added to a ban
    later, nor when their alert was on an id that was taken off the ban since.
    Someone who changed their Meetup name since they were linked is judged by
    the old one while neither the roster nor a join request shows the new one.
    On a day the roster cannot be read, people outside the join requests are
    not compared by name in the server; that comes with the next roster.
    Someone kicked in the seconds between the lookup and the post is still
    reported as there. When a person leaves the server and is back within
    seconds, and the note that they left is saved late, that return can be
    missed. Someone who leaves and is back between two daily runs is noticed in
    the server only when the bot was running, and in the Meetup group not at
    all. When the roster cannot be read, the RSVPs of every banned id are asked
    for, and those not in the group count as failed reads. A name alert is sent
    a second time when an id was added to the ban, the alert for that id could
    not be posted, and the id was taken off again.
  - *First supervised run.* Before and in the days after switching it on:
    1. Compare the first alerts with the ban list by hand.
    2. Look for `pendingRead` in the log. If it is always `empty` or
       `unavailable`, Meetup does not show the bot the join requests.
    3. See how many "Check" alerts come from names that many people share.
    4. After a "more hits than usual" post, expect several days until everyone
       is reported: at most 10 alerts and 25 server lookups a day.
    5. When a "Check" turns out to be the banned person, add that second Meetup
       account, and their Discord id if you know it, to the ban before removing
       them. Their return with either account is then URGENT. Going by the name
       alone, a return can be missed (see above).
  - *Places are a fixed list.* `member_ban_hits.source` only accepts roster,
    rsvp, pending, verify, link, server-join and picture (a table check).
    The deploy step widens the check of an older table by itself when the
    code's list has grown (`pictureHashSchema.ts`).
  - *New members.* `/dashboard/members/new`, for the 1.5 Leadership Team
    only and only while the flag is not Off: everyone the daily sweep saw in
    the Meetup group for the first time in the last 30 days. Anyone whose
    name (now, or when first seen) or Meetup account matches an active ban
    comes first, beside that ban, with what matched. The comparison is made
    when the page opens and may show more than the alerts do. It only shows: nothing on the
    page acts on anyone. This list does not compare photos.
    "First seen" is the day the bot first saw someone, not the day they
    joined. Someone the roster has who is not in the group is not listed until
    they are; someone who was already on the roster without being a member
    when this rule came in is not shown as new when they join. Ban alerts do
    cover them. Pictures are the ones the sweep already stores; their addresses
    hold a row number, never a Meetup id.
    The list is `member_new_sightings`, one row per person, written inside
    the sweep before it stores any baseline; `member_new_sighting_runs` has
    one row per day the roster was read, so the page can name the days with
    no check. If the list cannot be written, that day gets no row and the
    sweep stores no baseline for anyone who has none, so the next run still
    sees them as new. Both tables are made on first use after the flag leaves
    Off. Rows over 30 days old are deleted each day, also after the flag is
    back to Off. This does not touch the name and picture the sweep keeps for
    every member in `meetup_identity`. More than 200 first sightings in
    one run is taken for a backfill: nobody is kept or posted that day, and
    the page says so. After the sweep, at most one post a day in the bot
    alerts channel, only when someone is new: how many, a link, and that the
    page is for the Leadership Team only. Each of
    the two steps has a 10 s limit and cannot stop the sweep or the digest.
  - *Logs.* The watch logs ban record ids and counts only: no member id, no name, and
    no Meetup request or error body.
- **Notes from host check-in (flag `check-in`, ships Off).** Hosts, and
  leadership looking in, send quiet notes to the bot alerts channel from the
  check-in page. These rules hold for them:
  - *A "not sure" is kept and sent once, except for the limits below.* It is
    kept in `event_checkin_doubts` even when it cannot be a mark (the person
    left the list, check-in has closed, the photo is gone, another answer
    stands). When its note does not go at once, a tick sends it later: every
    5 minutes, at any hour, for up to 30 days, while the flag is not Off
    (`src/lib/checkin/doubtTick.ts`). It never becomes a match or a no-show.
    An event Meetup cannot read holds up only its own notes; when none can be
    read the tick fails, and an hour of that posts an alert.
  - *Beside a late correction.* After closing, and for someone who left the
    list, leadership can correct a mark. A "not sure" never is a correction,
    also from someone on the Leadership Team: it is kept and told before
    those rules are asked, and Discord need not answer first. A correction
    leaves every stored doubt as it is. When it takes back a match, an earlier
    doubt of that same host counts for the photo again, but no note is sent
    about it: they had settled it themselves (`withdrawn`).
  - *Every note has its links* (`src/lib/checkin/noteLinks.ts`): check-in at
    that person or for the event, and the Meetup profiles. Also one that the
    tick sends, or that is sent again. `by_leadership` in
    `event_checkin_doubts` keeps whether it is from a host of the event or
    from leadership looking in, so a late note says it right.
  - *People who are not on the list have a number.* The first one reported at
    an event is person 1. Words added to a note carry its number. A number is
    never used for somebody else, so one can be missing. The page answers
    after about 5 seconds; a note still on its way after 5 minutes counts as
    not sent, uses up none of the event's five, and its host is asked to send
    it again. The 5-minute tick does not send these.
  - *Limits.* An answer that is only on a phone is lost when the host signs
    out, the sign-in runs out, or the page is never opened again. A note can
    arrive twice: when Discord takes it but its answer is lost, when the site
    stops before it is recorded as sent, or when recording that fails. Each
    note carries a fixed Discord nonce, so a second try within a few minutes
    is not posted again; a later one can be.
- **No-shows from both places (flag `no-shows-both-sources`, ships Off).** The
  staff no-show numbers (reports, the 12-month history, the no-show
  slash command) can count marks from Meetup and from host check-in together.
  - *Off* is Meetup alone: none of our tables is read. Only the last stage
    (on for everyone) turns it on, because a report is the same for everyone
    who reads it. It does nothing while `check-in` is Off, and it only counts
    our marks for events that start after it was first turned on.
  - *On the check-in page.* A host or co-host of the event can forgive a
    no-show there, or take that back, from when check-in opens until 7 days
    after the event, also after Finish (`src/lib/checkin/forgive.ts`,
    `src/web/host/checkinForgive.ts`). Not their own, and not once leadership
    has answered. Any host of the event may take back what another host
    forgave. Someone marked as a no-show only on Meetup counts as marked, so
    they do not keep Finish waiting. Changing a forgiven no-show to Here takes
    the forgiveness back in the same transaction, unless Meetup says no-show
    too or the read of Meetup may be missing someone: then it stays. Changing
    Here to No-show also ends a host's older forgiveness, unless Meetup says
    no-show: a new no-show is not forgiven by itself. Nothing about forgiving
    is kept on the phone for later. With the switch Off, or while our tables
    cannot be read, Forgive is hidden and marking goes on.
  - *When our mark and Meetup differ*, a host can forgive it as well. Marked
    Here and a no-show on Meetup: the row says to correct Meetup first, with a
    link to the event. Forgiven, it is not a no-show, and they count as
    attended only once Meetup is corrected. Marked No-show and attended on
    Meetup: the row says when to change the mark and when to forgive, and does
    not mention Meetup.
  - *A forgiven no-show that is gone from Meetup.* When Meetup alone had it (we
    have no mark, or one that says they came), a host's forgiveness ends the
    next time the event's check-in page is opened after a complete read of Meetup without it; else a later no-show would be
    forgiven by itself. Complete: every entry could be read, and there are as
    many different people as Meetup's own total. Never after another read,
    and never leadership's answer. The report build does not do this: it only
    reads, the slash command shares it, and it starts over after a refused
    sign-in. So nothing ends while nobody opens the page.
  - *The reason.* Forgive asks why: optional, plain text, one line, at most
    200 characters. The event's hosts read it on the check-in page and the
    Leadership Team there and under Forgiven on the month's page. The person
    it is about never does, also when they are a host or a leader, and
    moderators do not. A leader with no Meetup link sees none on the month's
    page, because they could be that person. It is never in a log, a report, an address, an error
    or Discord. It is erased at once when the forgiveness is taken back,
    replaced by leadership, overruled by "Count as a no-show", or outlived by
    the no-show. Otherwise
    it is kept as long as the forgiveness; nothing deletes that by age.
  - *The rule* is one pure function, `src/lib/noShows/merge.ts`. A person
    counts once per event. A no-show in either place counts at once, also when
    the other place says they came. Leadership is then asked on the month's
    workspace page: "Count as a no-show" keeps it, "They were there" clears
    it. The answer stands when a mark changes afterwards, and leadership is
    asked again. Meetup gives no time for its marks, so a mark there that was
    changed and put back is not noticed.
  - *Not attended.* Someone marked as a no-show on our site also does not
    count as attended (`src/lib/noShows/attendance.ts`), as someone Meetup
    marks already does not. That covers the three-event bar, the leaderboard's
    and profiles' attendee numbers, both Halls of Fame, Wrapped, retention, the
    co-hosting page's steps, Where have we met, new attendance badges and the
    staff photo check list (who came lately, and to how many events). A
    forgiven no-show is not held against the person, but they were still not
    there, so it does not count as attended. A no-show on our site also stands
    against Meetup's "attended", until leadership says they were there. Someone
    Meetup itself has as a no-show stays not attended until Meetup is
    corrected, whatever our site or leadership says. Hosting an event is not
    attending it: hosted counts, medals and streaks stay as they are. The notes
    on Wrapped, host profiles, retention and Where have we met say so while it
    counts.
  - *Marks that cannot be read.* A page waits at most a second, then shows
    Meetup's numbers. Pages that ask at the same time share one read, and
    the database ends each of its queries (the switches and the marks) after
    a second, so a stuck table holds one connection of the pool at a time,
    not all of them. After three seconds without any answer the next page
    starts a new read. A Wrapped
    built then is shown but not stored, and a badge sync leaves the
    attendance badges as they are until one that can read them. The daily
    Wrapped refresh stops and tries again, and the monthly report is not saved.
  - *When it shows.* Pages follow a new or corrected mark at once, the
    leaderboard within a minute, once the daily snapshot has the event as
    past. A stored Wrapped follows at the member's next daily refresh (within
    about a week for a member the snapshot cannot serve), the monthly report
    at its next build. Badges and Where have we met read Meetup live, so for
    them a mark counts as soon as the event is over; only an event newer than
    the last daily snapshot is not known yet.
  - *Badges.* Meetup may have taken the person out of its count itself, so
    the bot looks at the member's own events before it subtracts anything.
    If it cannot read them it gives no new badge from that count. A Discord
    badge someone already has is never taken away for a mark, and nobody
    loses host status.
  - *Our own record.* "Count as a no-show" also corrects our check-in mark, in
    the same transaction. The check-in log keeps who (`leadership:` and their
    Discord id), when and the old value. Changing the decision to "They were
    there" puts the old value back, whatever Meetup says by then, unless a
    host changed the mark since. Nothing is written to Meetup: its API
    has no way to change attendance.
  - *Forgiving.* A no-show stays on record. One that is forgiven counts
    nowhere, and is listed under Forgiven on the month's page. Leadership has
    the last word: once they counted, forgave or took one back, a host's
    answer is refused.
  - *After an answer* the workspace page shows the new count at once. The
    stored report, Home and the history follow at the next 15-minute check.
    Until then a card with too few no-shows left, or with none from its own
    month, offers no message and no suspension.
  - *Suspending waits for the answer* (`src/lib/noShows/suspension.ts`). While
    our site and Meetup disagree and leadership has not answered, nobody is
    suspended if the suspension depends on it: without the open ones it would
    be less than two, or none from the card's own month. Until then the card
    has no "Suspend member" button and no message to copy. It asks the
    question instead ("Was ... at ...?"), one for each no-show that can decide
    it, and leadership answers there with the same two buttons as under
    "Marks that differ", where the answer can be changed. Moderators, and
    everyone while Discord cannot confirm the role, read the question without
    buttons. The workspace card, its confirm page and
    `/meetup_record_suspension` all check this when they save. The command
    leaves out only those rows, says which, and records the rest. It also
    leaves out a row when too few no-shows count now, as the card does. The
    date in a file is typed by hand, so the command checks the month it is in,
    the month before, and the newest report with a suspension case for that
    person. An earlier row of the same file counts as on file for a later
    one, whatever their order in the file. A row dated before the month of
    the case is taken for an older suspension and is recorded: a mistyped
    early date is not refused. The reply lists it under "dated before their
    open case: check the date", unless a suspension for that case or a later one is on file
    or in the same file. A row that is on file already is reported as that.
    Any answer settles it, also one whose marks changed afterwards. Warnings
    do not wait, and neither does Add suspension, which a leader types by
    hand. If the marks cannot be read, nothing is recorded, and the card of a
    suspension says so instead of offering the button and the message. A
    banned person's card asks nothing, since they cannot be suspended.
  - *The reads* go through one file, `src/lib/noShows/facts.ts`. A read that
    fails also fails the build, so no smaller number is ever saved. A switch
    that cannot be read also stops the Hall of Fame report (built in the same
    run) and the no-show slash command, even while Off.
  - *Turning it, or `check-in`, Off or On again.* The current month follows at
    its next daily build, and last month is rebuilt once, from 16:00 UTC.
    Older months keep the numbers they were built with: press Refresh on each
    one that should change. After turning either On, build the current and
    last month's reports again first ("Refresh from Meetup"): one built while
    it was Off knows no marks of ours, so nobody in it waits for an answer.
  - *A mark corrected late.* Once an event's check-in has closed (7 days after
    it), only the Leadership Team can still correct a mark, on the check-in
    page. An older month is then built again at the next look: the event's own
    and one that names the person at that event. Last month follows once from
    16:00 UTC, because its cards count 12 months, and this month at its daily
    build. A decision or forgiveness that leadership already gave stands; if
    the marks still disagree with a decision, leadership is asked again. A
    warning or suspension already recorded stays.
  - *Tables.* `no_show_decisions` and `no_show_forgiveness`, each with an
    append-only log, are created on first use. A host's reason is a column of
    `no_show_forgiveness` alone, never of the log.
- **The ways in to host check-in (flag `check-in`).** Everything here asks the
  same switch as the check-in page (`decide`), for the person looking; when it
  says no or cannot be read, nothing is shown or sent.
  - *Home* (`src/lib/checkin/entry.ts`, `src/web/host/checkinHome.ts`). A Check-in
    button on each of the person's own events; a strip at the top from midnight
    (Pacific) of the day check-in opens until the event ends; then a "Finish
    check-in" card until it is finished or 7 days have passed. A first-time
    host sees the same on the member's Home. The group's events are one shared
    read, kept 5 minutes. One limit of 4 seconds goes around everything read
    for check-in; then Home shows what is known by then. A failed read
    leaves its part out.
  - *My hosting.* Our button for 7 days, before "Attendance on Meetup". While
    no-shows marked on our site do not count in the staff numbers, both pages
    ask for them on Meetup too.
  - *Staff.* Leadership has a Check-in link on an event's page under Event
    changes, whether they host it or not.
  - *The Discord message* (`src/lib/hosts/checkinOpeningTick.ts`, every 2
    minutes). One private message to each host and co-host, from one hour
    before the start until the start. Each is claimed in
    `event_checkin_opening_messages` (created on first use) before it is
    sent, so it never goes out twice, also when Discord refuses it. The
    event is read again right before, so a cancelled or moved one gets none.
    When Discord fails, or takes none of several messages, one alert says so.
  - *Stopping that message.* Each host can, with the button under it
    (`src/buttonMenu/checkinReminders.ts`) or on Check-in reminders in the
    account menu (`/host/checkin-reminders`), and turn it back on in the same
    two places. One row per Meetup member id in `checkin_reminder_choices`
    (created on first use); no row means On. The choice is read before
    anything is looked up about a host and again right before the claim; one
    that cannot be read sends nothing and is tried again. It stops only this
    message: answers about host and co-host requests never look at it.
- **Who paid for an event (flag `event-fees`, ships Off).** The list a host
  ticks off by hand (`src/lib/fees/paidList.ts`, `src/web/host/paidListPage.ts`).
  The site never holds or moves money, and only the host who set the fee can
  open the list.
  - *A press counts once.* Each payment row counts its own changes
    (`version` in `event_fee_payments`; a row made by "Mark paid" starts at
    1). A press carries the number its page showed, so one from an old page
    changes nothing, also when the row looks the same again. "Paid how?" is
    not such a change.
  - *My payment details* (`/host/payment-details`,
    `src/web/host/paymentDetails.ts`), in the account menu, is where a host
    corrects or deletes their own Venmo, PayPal, Zelle and Cash App details,
    with or without an event. Pay pages read them each time they open. This
    form and the fee form both carry what their page showed, so an old tab
    never undoes a newer change or brings back a deleted detail. With the
    switch Off for them, the menu item stays only while they have something
    saved, and the page only deletes. That is one small read on every host
    page, with the switch Off too: the database ends it after half a second,
    all pages together make one at a time, and after one fails none is made
    for 5 seconds. The item is then left out, and no page waits more than a
    second. The menu never creates the tables; a missing one means nothing
    is saved.
  - *When a fee's host can't settle it,* the pay page hides how to pay and
    names the group's organizers, with a link to them on Meetup. Everyone keeps
    their own code and what is noted about their payment, and "I've paid" and
    Undo keep working. "What it covers" is left out when it holds one of the
    host's saved details. Each view that needs to know asks again: views that
    arrive together share one look-up, and the database ends it within 4
    seconds. Without an answer the page says it can't be opened right now.
  - *A sign-in that opens check-in only* never reaches a fee page.
  - *After the event.* "Needs you" on Home has one row per event that is over
    or cancelled and not settled (`src/lib/fees/afterEvent.ts`), until
    everyone is settled, the host takes it off, or 30 days have passed. My
    hosting links to the list until it is deleted, 90 days after the event.
    It is over once Meetup says so or its end time has passed (start plus
    length; three hours when Meetup gives none, or one above two weeks), the
    same time check-in goes by. While it is still on but gone from the
    upcoming list, "say they paid" shows. When Meetup does not answer, it counts as over a day after the start;
    before that, once it left the upcoming list, only "say they paid" shows.
  - *Home with check-in.* Each shows by its own switch, and a slow or failed
    read of one never hides the other. Both count from the same moment and
    share check-in's limit of 4 seconds; of that, fees wait at most 3 for
    Meetup. Past it, Home shows what is stored. "All caught up" shows only
    when both were read, no check-in waits to be finished and no money row
    is there. A switch that is Off counts as read; one that cannot be read,
    or not in time, hides its part and "All caught up" for that page load.
    The two ask Meetup for different lists (check-in leaves out
    the waitlist and excused people), so an event with both is asked about
    twice, at most once a minute each.
- **Reused picture check (flag `reused-picture`, ships Off).** Asks
  leadership to compare when a group member's Meetup profile picture looks
  like the photo on an active ban record, also when it was resized or
  re-compressed. It compares whole pictures, not people or faces, and it only
  reports: "looks like the same picture as the photo on ban record N. Please
  compare them yourself." Its flag is separate from `ban-watch`; any stage
  other than Off is fully on. While the flag was never set it reads,
  downloads, decodes and writes nothing, and the image library (`sharp`) is
  not loaded. Switched back to Off, the next daily run empties the hash
  tables (they can be made again) and does nothing else; a run under way
  notices within 25 pictures and does the same.
  - *When.* Once a day, after the identity digest is posted and marked done,
    on the roster that sweep fetched (`src/lib/bans/pictures/daily.ts`, called
    from `digest.ts`), and only of the people on it who are in the group. Who
    has no known status that day is left for a later one. At most 500 new
    pictures and 4 minutes a run, one at a time; a stored cursor carries on the next day until everyone is covered.
    The cursor is saved, and the member marked as looked at, before each
    picture is read, so one that takes the process down is not tried again
    until it changes.
    After that only new and changed pictures are downloaded.
  - *What is downloaded.* Only `https` addresses under `/photos/` on Meetup's
    photo host, at most 150 KB. Only JPEG, PNG and WebP are decoded, first
    frame only, at most 4 million pixels, 2 seconds and (JPEG) 100 scans
    each. Everything that is not image data (text, colour profile, EXIF) is
    taken out first, because it can unpack to hundreds of MB, and a WebP with
    more than 50 KB of lossless data is not decoded for the same reason
    (`src/lib/bans/pictures/cleanPicture.ts`). A broken picture is skipped
    and counted.
  - *How two pictures are compared.* First 128 light-to-dark steps, then a
    12 by 12 brightness grid and an 8 by 8 colour grid; both must agree. A
    picture with a rotation tag is compared both ways up.
  - *What it misses.* A copy that was mirrored or edited, often one of 50 px
    or with as little as 3% cut off each side, and a dark one saved at low
    quality: in the dark the two must be nearer to each other in colour.
  - *What can match and is not the same.* Pictures that differ only in small
    details: two avatars from one avatar maker with another mouth or other
    eyes, or one logo or badge with another small name under it. Rarely, two
    very dark and simple ones.
  - *What is kept.* Those numbers (384 bytes, twice that with a rotation
    tag), never the picture (`member_ban_picture_hashes`,
    `member_picture_hashes`, `member_picture_state`, made by the ban schema
    step). They amount to a very coarse, blurred outline of it. A ban's go
    when the ban is lifted or its photo changes. A member's go when their
    stored Meetup record is deleted, and on the next run after they leave the
    group, change their picture, or no active ban has a photo to compare
    with. When the way of making them changes, raise `PICTURE_HASH_VERSION`
    and the next run makes them again.
  - *What never matches.* Blank, one-colour and nearly plain pictures are not
    compared.
  - *Alerts.* The ban watch's own steps: one alert per person and ban record,
    ever, at most 10 a run, no ping. A post that failed is tried again on the
    next daily run. Right before each one the ban is checked again: lifted,
    or with another photo, it is not alerted. Every alert says it may just be
    a common picture. A ban
    photo that looks like more than 5 members' is counted in the log and not
    alerted at all.
- **Photo checks (flag `photo-checks`, ships Off).** `/dashboard/photo-checks`,
  under Member moderation, for the Leadership Team only: leaders mark the
  people they already know, so hosts are not asked to compare those people
  with their Meetup photo at check-in. Any stage other than Off opens it. It
  does not need host check-in to be on: what is marked is kept and used once
  check-in starts. Turning host check-in on does not open this page.
- **Photos in the alerts (flag `alert-photos`, ships Off).** Puts photos into
  two posts in the bot alerts channel, so staff can compare without opening
  anything. Any stage other than Off is fully on. With it Off both posts are
  exactly as before, no photo is read and `sharp` is not loaded for it. Turn
  it on or off on the Features page; it applies from the next post.
  - *Ban alerts* (a close name, an id and a reused picture alike): one picture
    under the text, the ban record's photo on the left and the person's current
    one on the right. The person's is today's Meetup photo, else the small copy
    on file, else their Discord picture. The bot does not compare them and
    never says that they match; a name alert still says it is most likely a
    different person.
  - *The daily identity post:* a numbered before and after row for each photo
    change, from the copies on file (nothing is downloaded). Up to 24 photo
    changes in up to 4 pictures, all in the one message; the others stay as
    text lines. The number is at the end of the change's line. On a day so full
    that the numbers do not fit, the lines stay as they are and a note above
    each picture says whose photos are in it. A number never pushes a line out.
  - *A missing photo* is a grey square with a few words. With nothing to show,
    there is no picture.
  - *The text comes first.* An alert waits at most 3 s for its picture, all
    alerts of a run together 10 s, and none is made once the daily check has
    run for 30 s; the identity post waits at most 15 s. When a picture fails,
    is late, or is refused by Discord, the text goes out without it. After a
    timeout nobody knows whether Discord took the post, so it is not sent again
    then; as before, a later run posts it.
  - *What Discord then stores, and for how long.* The finished picture is
    uploaded to the alerts channel and belongs to that message. **Discord keeps
    it until someone deletes the message. The bot never deletes it:** not when
    the ban is lifted, not when the person changes or removes their photo,
    leaves, or has their stored record deleted. To remove a photo, delete the
    message. Everyone who can open the channel sees the photos, also those who
    cannot open ban photos on the site, so check who that is before turning it
    on. Each picture is a new JPEG made from pixels alone: no location, camera
    data or other hidden data, no name, reason or note in it, and a file name
    that is only a number. The bot itself stores nothing new.
  - *Limits.* The same as for the reused-picture check: JPEG, PNG and WebP
    only, at most 150 KB and 4 million pixels, and downloads only from Meetup's
    and Discord's picture hosts. The words are ready-made pictures
    (`src/lib/alertPhotos/words`, made by `scripts/makeAlertPhotoWords.ts`),
    because the server has no fonts.
- **Deploys.** Deploys between 18:00 and 19:00 UTC restart the bot during the
  daily identity sweep.
