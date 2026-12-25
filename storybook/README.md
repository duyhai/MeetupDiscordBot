# Storybook trial

Live previews of real pages with made-up data, for design review. A trial:
if it is dropped, delete this folder, the `storybook/` line in
`eslint.config.js`, and the published copy's parts listed under "Published".

## Published

A built copy is public at **https://duyhai.github.io/MeetupDiscordBot/**
(GitHub Pages). Anyone with the address can open it, which is fine: the
repository is public already, and every name, event and number in the
previews is made up. Each preview says so in a line across its top. The
1.5 Leadership Team has a link to it in the staff menu (Settings, "Page
previews (Storybook)", a new tab); the address is one constant,
`PAGE_PREVIEWS_URL` in `src/web/html.ts`.

Nothing of Storybook is on our own site or in what Heroku builds. The old
address `/dashboard/storybook/` is like any address the dashboard does not
have: its plain not-found for staff, and the sign-in redirect for someone
signed out.

- `scripts/build-storybook.sh` builds it (locally: `yarn build:storybook`
  from the repo root): `storybook build`, then `prerender.ts` writes one
  file per story with the same `render.ts` the dev server uses and the
  app's stylesheet, then checks the whole folder (below). No compressed
  copies are made: GitHub Pages compresses what it serves. It is all or
  nothing.
  The work happens in `storybook/storybook-static.building` and is moved to
  `storybook/storybook-static` (neither is in git) only when every step has
  finished. If a step fails, or the whole build passes its limit of 300
  seconds, both folders are removed, an older build included.
- CI (`.github/workflows/node.js.yml`) runs that script on every push, in
  the `previews` job. On `main` the `publish-previews` job then publishes
  the folder to GitHub Pages, once that job and the `build` job (lint and
  the unit tests) are green; otherwise it is skipped. Only the publish job
  may write to Pages (every other job's token can only read), one publish
  runs at a time, and every action in the workflow is named by its full
  commit (`tst/storybook/workflow.test.ts` fails otherwise).
- **A failed publish is quiet.** Heroku deploys a commit on `main` only
  when every check on it has passed, and the publish job is one of those
  checks. So that the previews can never hold back a deploy of the app, the
  publish job cannot fail and cannot hang: each step has a time limit (24
  minutes in all, the job 30) and may fail without failing the job. Its
  last step then prints a warning, "The page previews were NOT published",
  with what went wrong. Two ways to see it:
  - the warning on the run's summary page (Actions, the run on `main`,
    "Annotations");
  - the line across the top of every published page ends with "Built
    <date> from <commit>". If that is older than the last commit on `main`,
    the last publish did not happen.

  Re-running the `publish-previews` job tries again. The `previews` job
  itself (the build and its checks) can still fail like `build` does, and a
  red check there does hold the deploy: a page that no longer renders, or
  something that looks like real data, is worth stopping for.

- GitHub Pages is turned on by hand, once: repository Settings, Pages,
  "Build and deployment", Source: **GitHub Actions**. While it is off, the
  publish job's warning says exactly that; nothing else is affected. The
  `github-pages` environment it publishes through must not ask for a
  reviewer: a job waiting for an approval is a check that never ends.
- Every file is addressed relative to the folder, so the copy works under
  `/MeetupDiscordBot/` (or any other folder, or opened from a local static
  server).
- The build needs Node 24 or newer (the pages are rendered by running the
  app's code with `tsx`, which cannot load it on Node 22). The script prints
  the Node version and stops with a clear message below 24.

### Public: made-up data only

The build fails (`prerender.ts`, with the rules in `checks.ts`), and so
does the `previews` job, when:

- a built page points at anything that is not a preview file (see "Links
  inside a preview"). The page is read the way a browser reads it, and
  every place an address can be is looked at: links however they are
  quoted, forms and a button's own `formaction`, pictures and `srcset`,
  frames and `srcdoc`, objects, a timed redirect, `<base>`, `ping`, styles
  (`url()`, `@import`), and addresses written in the page's own scripts
  (the map's tiles);
- anything in **any file of the folder** looks like real data: an email
  address (also written with `&#64;`, `&amp;#64;`, `%40`, `[at]` or the
  wide at-sign), a Discord bot token, a key that says what it is
  (`sk_live_`, `ghp_`, `github_pat_`, `xoxb-`), a login token (`eyJ...`), a
  phone number with dashes, dots, spaces or brackets, a path under
  `/Users/` or `/home/`, or 17 or more digits in a row (a Discord id), also
  when glued to letters or after a dot. Every
  file is read as text, so what Storybook bundles from a story, from
  `.storybook/preview.ts` or from `stories/page.ts` is looked at too. Only
  the map library (`leaflet.*`) is passed over: it is not ours and holds
  no data;
- a file is not text: anything but `.html`, `.js`, `.json`, `.css` and
  `.svg` fails, and so does a NUL byte in one of those (it is still read).
  The one exception is Storybook's own four fonts
  (`sb-common-assets/nunito-sans-*.woff2`, which must start as a font
  does); they are not read;
- in our own output (`page/`, `assets/`, `index.json`, `index.html`,
  `iframe.html`) a number of 8 to 16 digits is found that is not listed in
  `made-up-numbers.txt` (a Meetup member id or a phone number without
  separators looks like that), also right after a JavaScript escape such as
  `\n` or `\u002F`. The list holds six constants of Storybook's own code and
  no fixture id: fixtures use short ids;
- any of these is found once the text's percent escapes are decoded, also
  what was encoded more than once. An outside link becomes one to the note
  page with its address encoded, so a member's number stands right after
  `%2F` there;
- a compressed copy or a source map is in the folder, or a published file
  names one.

CI then looks a second time with other code
(`scripts/check-previews-public.sh`, `grep` over the whole folder, and over
a copy with the percent escapes decoded),
so a mistake in one of the two is caught by the other. A look that breaks
(a tool that stops, a file that cannot be read) fails the job as well.

Each page also carries its own content security policy (a `<meta>`, since
a folder of files sends no headers; `render.ts` `contentPolicy`): scripts
and styles only from the previews' own files or written in that very page
(each named by its hash), pictures from the previews or written into the
page, requests only to the site's own address, and no form is sent
anywhere. Whatever a script on a page tries (fetch, `XMLHttpRequest`,
`sendBeacon`, a picture, a form it makes itself), the browser does not let
it reach another site. The map's tiles come from OpenStreetMap on the real
site; in a preview every tile is one empty picture written into the page,
so a map asks nobody for anything. Event pictures are drawings in
`fixtures/pictures.ts`, written into the page the same way; never use a real
event's picture.

Those checks catch slips, not judgement. They do not see a real name typed
into a fixture, a street address, a handle (a Discord or Instagram name), a
host name, or an id of seven digits or fewer. Fixtures use "Sample ..." names, made-up events in
"Sampleville", short made-up ids and no photos. Keep it that way. The pages
do show what the app's own code says to everyone (the group's name, its
website and Discord invite in the event description template).

### The dependency rule

While Storybook ran on the dashboard's address (2026-12-23, for part of a
day), Hai's rule was that any change to the pinned versions here
(`package.json` or `package-lock.json`) gets a full independent review, the
same as app code. Now that nothing of Storybook runs on our site, that
relaxes to the normal review any dependency change gets. What is left to
protect is small: the packages run in CI's `previews` job (which holds no
secrets) and in the browser of whoever opens the public site, on
`duyhai.github.io`, not on our address. `scripts/build-storybook.sh` still
installs only what `package-lock.json` pins.

- To take it down: turn GitHub Pages off, then remove `build:storybook`
  from the root `package.json`, the `previews` and `publish-previews` jobs
  in `.github/workflows/node.js.yml`, `scripts/build-storybook.sh`,
  `scripts/check-previews-public.sh`, `PAGE_PREVIEWS_URL` with the link in
  `src/web/pages.ts`, `tst/web/routes/pagePreviewsLink.test.ts` and
  `tst/storybook/`.

To do, in a change of its own that gets the dependency review: the
`description` in `storybook/package.json` still says "Built at deploy time
by scripts/build-storybook.sh". It is built by CI, not at deploy; the line
was left alone because that file was not to be touched while this was
reviewed.

What differs from the dev server in the built copy: there is no Controls
panel (a value typed there has no file to show; each choice worth seeing is
a story of its own instead), and an edit under `src/` shows only after the
next push to `main`.

## Links inside a preview

A preview is one page; the site behind its links is not there. So that no
click ends in a broken frame (`links.ts`, applied by `render.ts` to every
page, in the dev server and in the built copy):

- A link to a page that has a story opens that story: the header tabs, the
  phone bottom bar and the account menu move between previews, Storybook's
  sidebar follows, and the toolbar's style, light or dark and width stay as
  they were. A page rendered for someone who has not hosted keeps to the
  member stories where there is one. The table is `STORY_LINKS`; the build
  fails if it names a story that does not exist.
- Any other link lands on a small page, "This page is not in the previews
  yet", which names the real address and has a Back button. A link to
  another site (Meetup, a map) lands there too, since the addresses are
  made up.
- A form is not sent. Sending it lands on the same page, which says what it
  would have sent to ("POST /host/logout"). A button that names its own
  address (`formaction`) has it taken off and kept as a note
  (`data-preview-formaction`), which the same page then shows.
- A page script that asks the site for more (the hall of fame's "all hosts"
  fold, twenty hosts at a time) gets a made-up answer built from the same
  route (`FETCHES`, one line for each batch of the made-up board); any
  other request fails as it would offline, and the page's content security
  policy stops what that does not.

Opened on its own in a tab (`page/home/case-busy.html`), a page still links
only to other preview files.

## Run

The stories import the app's own page code from `src/`, so the app's
packages must be installed first. In a fresh clone, from the repo root:

```bash
yarn install
```

Then:

```bash
cd storybook && npm install && npm run storybook
```

It serves on http://127.0.0.1:6006, and stops if that port is taken. For a
second copy (another checkout, another branch), pick another port:

```bash
cd storybook && npx storybook dev -p 6007 --ci --disable-telemetry
```

The toolbar switches phone (390) or desktop (1280), light or dark, and the
four styles.

## How it works

- A story is one real page in a frame. `render.ts` calls the app's own
  render functions (`hostLayout`, `homeBody`, `checkinBody`, `wrappedBody`) in Node with
  the fixtures in `fixtures/`, and `pageServer.ts` serves the result, and the
  app's real stylesheet, from Storybook's dev server. No markup or CSS is
  copied here, and an edit under `src/` shows on reload. (The built copy
  has the same pages as files, see "Published".)
- Most pages come from the app's own routes: `routes.ts` mounts the real
  register functions (`registerHostPages`, `registerPathPages`,
  `registerCohostPages`, `registerCreatePages`, `registerLeaderboardPage`)
  on a small Express app with made-up data behind them and asks it for the
  page. `staffRoutes.ts` does the same with the whole staff dashboard.
- Four things are added to each page: its
  links and forms are pointed inside the previews (above), a small script
  in its head handles the clicks, its own content security policy comes
  first in its head, and a line across the top says the data is made up
  (in the built copy also the day and commit it was built from). That line
  makes a preview about 25 pixels taller than the real page. The map's
  tile address and the addresses of pictures are changed too, see "Public",
  and on staff pages the made-up Discord ids, see "Staff".
- Theme and style are saved to the same two browser storage keys a
  visitor's choice uses, then the page's own theme script applies them. The
  frame's address carries them (`?theme=dark&palette=potluck`).
- The page's own scripts run: the account menu, the theme and style
  controls inside it, the calendar's day panels, the heat maps' tips, the
  leaderboard's folds and phone rows. A choice made with the page's own
  theme control lasts until the next story; the toolbar's choice is what
  travels.

## What is in it

| Story group                         | Page                                                               | How it is rendered                                 |
| ----------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------- |
| Header, account menu and bottom bar | any page's frame                                                   | `hostLayout`                                       |
| Home                                | a host's Home, eight cases                                         | `homeBody`                                         |
| Home as a member                    | Home before hosting, and a first event                             | route `/host`                                      |
| Calendar                            | December as tiles and as a list                                    | route `/host/calendar`                             |
| Check-in                            | at the door, no signal, finished, closed                           | `checkinBody`                                      |
| Check-in reminders                  | on, off, after a press, not linked                                 | route `/host/checkin-reminders`                    |
| Co-host events                      | the list, for a member and for a host                              | route `/host/path/cohost`                          |
| Co-host request                     | host's and volunteer's view                                        | route `/host/path/cohost/request`                  |
| My hosting                          | the year, one type picked, check-in                                | route `/host/history`                              |
| Leaderboard                         | this month, hall of fame, every host                               | route `/host/leaderboard`                          |
| Host profile                        | your own profile                                                   | route `/host/hosts/:id`                            |
| Become a host                       | three stages, and as a host                                        | route `/host/path`                                 |
| How to host                         | the guide                                                          | route `/host/path/guide`                           |
| Hosting path quiz                   | questions, not open yet, passed, results                           | route `/host/path/quiz`                            |
| Host an event                       | the request form                                                   | route `/host/create`                               |
| Event request                       | waiting, published                                                 | route `/host/requests/:id`                         |
| Wrapped                             | a made-up year                                                     | `wrappedBody`                                      |
| Sign-in                             | sign-in, from a pay link, from check-in, one more step, not let in | `hostLoginPage`, `leaderStepPage`, `hostErrorPage` |
| Previews: Not in the previews       | where a link with no story lands                                   | `render.ts`                                        |

Not in it yet (their links land on the note page): other calendar months,
other leaderboard months and other hosts' profiles, a single day or year of
My hosting, event fees and the pay page, the announce and recreate pages,
and co-host feedback.

### Staff

Every page of the staff dashboard, under "Staff". Where they see different
things a page has a Leadership and a Moderator story; most also have one
with nothing in it (Empty) and one whose data cannot be read (Not
answering).

| Story group                                          | Page                                                      |
| ---------------------------------------------------- | --------------------------------------------------------- |
| Sign-in                                              | sign-in, and "for staff only" once the role is gone       |
| Home                                                 | `/dashboard`                                              |
| No-show workspace, its month, No-show suspension     | `/no-shows`, a month, recording a suspension on a card    |
| No-show history, its month, its member               | `/no-show-history`, a month, a member                     |
| Suspensions, Check a suspension                      | active, past, voided; the step before one is recorded     |
| Banned, Ban reference                                | `/bans`, one ban, Add a ban, one more account; Reference  |
| New members                                          | `/members/new` (behind a switch)                          |
| Identity changes                                     | `/identity`                                               |
| Photo checks, its list, its save                     | `/photo-checks`, who to mark, one save (behind a switch)  |
| Host requests                                        | `/hosts/requests`, and the ones that failed               |
| New hosts, Co-hosting                                | `/hosts/new`, `/hosts/cohosting` (behind a switch)        |
| Host promotion, its profile                          | `/hosts/promotion`, one host                              |
| Hall of Fame, its month                              | `/hall-of-fame`, a month                                  |
| Event changes, Event history                         | `/events`, one event                                      |
| Trends, Retention, Top hosts                         | `/trends`, `/retention`, `/top-hosts`                     |
| Settings, Sessions, Features, Meetup organizer login | `/settings`, `/sessions`, `/features`, `/organizer-login` |

- `staffRoutes.ts` runs the dashboard's own router, sign-in gate included,
  with a made-up session and the stores in `fixtures/staff.ts`. Every read
  is answered from there and every change throws.
- `STAFF_PAGES` in `staffRoutes.ts` lists the pages the stories can ask for,
  and `NO_STORY` each address without one, with why (pictures, and the hops
  to and from Discord and Meetup). **A new staff page needs a story or a
  line there:** `tst/storybook/staff.test.ts` fails otherwise.
- The menu's counts, and the ones on Home, are counted from the fixtures by
  the dashboard's own code (`createMenuCounts`). Not answering shows them as
  "?".
- The menu shows every entry, also the pages behind a switch. Such a page
  names its switch on a second line at the top (`notOnLine`). The line does
  not say whether the switch is on today: the previews are public.
- A page that answers a form gives itself the address it stands for on the
  real site. The previews leave that script out (`render.ts`), and a test
  runs every page and sees that it stays in the folder.
- A made-up store that lacks an answer makes a page say "unavailable". A
  test fails when a story with the usual data says so.
- Which stage each feature is at in the Features story is made up.
- The app turns down a Discord id that is not 17 digits or more, so the
  fixtures count theirs up from a round number and the page shows a short
  stand-in for exactly those ids. Any other long number stays as it is and
  fails the checks.

## Links for a design card

One story, without Storybook's own frame, at a width you choose by sizing
the window:

```
http://localhost:6006/iframe.html?id=<story id>&viewMode=story&globals=theme:dark;palette:potluck
```

With the toolbar (phone or desktop, light or dark, the four styles):

```
http://localhost:6006/?path=/story/<story id>&globals=theme:light;viewport.value:phone
```

On the published copy, the same two addresses start with
`https://duyhai.github.io/MeetupDiscordBot/` instead of
`http://localhost:6006/`.

Story ids are in http://localhost:6006/index.json, for example
`host-home--busy`, `host-co-host-request--host-answers`,
`host-hosting-path-quiz--questions`.

Run it from a checkout that stays on one branch (its own git worktree), so
the stories do not vanish when another checkout switches branch.

## Separate from the app

- Storybook's own packages are in its own `package.json` and
  `package-lock.json`; the root `package.json` and `yarn.lock` do not
  mention Storybook. A root `yarn install` (CI, Heroku) installs none of
  it; the build script installs it for the build only. The stories
  themselves still need the root install, see Run.
- Not in the root `tsconfig.json` and ignored by the root lint, except
  that the tests in `tst/storybook/` (part of `yarn test`) import
  `links.ts`, `checks.ts`, `render.ts`, `prerender.ts`, `staffRoutes.ts` and
  `storyMessage.ts`, so those are type-checked with the app. `checks.ts`
  reads pages with `jsdom` and the workflow test reads YAML with `yaml`,
  both dev dependencies of the root.
  The folder ships in the Heroku slug as about 150 KB of text nothing runs;
  Heroku builds nothing from it.

## Limits

- `storybook build` alone does not include the pages, which the dev server
  renders on request: use `scripts/build-storybook.sh`, which adds them.
- A story's arguments become its page's file name in the built copy
  (`links.ts` `pageFile`): keep them short, plain values.
- Pages are rendered without a real person's session and with the previews' own
  content security policy, not the site's, and nothing is saved: a form is
  never sent. Anything that needs those (a form post, the sign-in flow, a
  nonce check) is not exercised here.
- The policy allows the site's own address, which on GitHub Pages is all
  of `duyhai.github.io`, not only this folder: a `<meta>` policy that must
  work under any folder cannot name one. The click and fetch handlers do
  keep to the folder.
- With scripts switched off in the browser, links still go to preview
  files or the note page, and a form's button does nothing at all (the
  policy sends no form anywhere).
- In the dev server the hall of fame's "all hosts" fold is a plain link to
  the All hosts story (the fold needs the built copy's file names).
- The made-up events have no venue, so the hall of fame's map shows its
  "still being collected" text, not a map.
- Fixtures use made-up names only. This repository and the published copy
  are public.

## Adding a page

1. A fixture in `fixtures/` (made-up data).
2. A function in `render.ts` that calls the page's render function and wraps
   it in `hostLayout` (or asks `routes.ts` for the page's own route), plus
   its name in `PAGES`.
3. A stories file of about fifteen lines in `stories/`.
4. Its real address and story id in `STORY_LINKS` (`links.ts`), so links to
   it open it instead of the note page.

A staff page: its data in `fixtures/staff.ts`, a line in `STAFF_PAGES`
(`staffRoutes.ts`), a stories file, and its address in `FOR_LEADERSHIP` (and
`FOR_MODERATOR` when a moderator sees something else) in `links.ts`.
