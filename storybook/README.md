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

Nothing of Storybook is on our own site or in what Heroku builds:
`/dashboard/storybook/` is the dashboard's plain not-found for everyone.

- `scripts/build-storybook.sh` builds it (locally: `yarn build:storybook`
  from the repo root): `storybook build`, then `prerender.ts` writes one
  file per story with the same `render.ts` the dev server uses, the app's
  stylesheet, and a Brotli copy of each text file. It is all or nothing.
  The work happens in `storybook/storybook-static.building` and is moved to
  `storybook/storybook-static` (neither is in git) only when every step has
  finished. If a step fails, or the whole build passes its limit of 300
  seconds, both folders are removed, an older build included.
- CI (`.github/workflows/node.js.yml`) runs that script on every push, in
  the `previews` job. On `main` the `publish-previews` job then publishes
  the folder to GitHub Pages. Only that job may write to Pages, one publish
  runs at a time, and the three GitHub actions it uses are pinned to full
  commits. It is separate from the app's `build` and `integration` jobs and
  from the Heroku deploy: none of them waits for it.
- GitHub Pages is turned on by hand, once: repository Settings, Pages,
  "Build and deployment", Source: **GitHub Actions**. While it is off, the
  publish job fails and says exactly that; nothing else is affected.
- Every file is addressed relative to the folder, so the copy works under
  `/MeetupDiscordBot/` (or any other folder, or opened from a local static
  server).
- The build needs Node 24 or newer (the pages are rendered by running the
  app's code with `tsx`, which cannot load it on Node 22). The script prints
  the Node version and stops with a clear message below 24.

### Public: made-up data only

The build fails (`prerender.ts`), and so does the `previews` job, when:

- a built page links to anything that is not a preview file (see "Links
  inside a preview");
- anything in the built pages looks like a real Discord id (17 to 20 digits
  in a row) or an email address. CI also looks through the stories as
  Storybook bundled them.

Those checks catch slips, not judgement: a real name typed into a fixture
passes them. Fixtures use "Sample ..." names, made-up events in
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
  `PAGE_PREVIEWS_URL` with the link in `src/web/pages.ts`,
  `tst/web/routes/pagePreviewsLink.test.ts` and `tst/storybook/`.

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
  would have sent to ("POST /host/logout").
- A page script that asks the site for more (the hall of fame's "all hosts"
  fold) gets a made-up answer built from the same route (`FETCHES`); any
  other request fails as it would offline.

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
  render functions (`hostLayout`, `homeBody`, `wrappedBody`) in Node with
  the fixtures in `fixtures/`, and `pageServer.ts` serves the result, and the
  app's real stylesheet, from Storybook's dev server. No markup or CSS is
  copied here, and an edit under `src/` shows on reload. (The built copy
  has the same pages as files, see "Published".)
- Most pages come from the app's own routes: `routes.ts` mounts the real
  register functions (`registerHostPages`, `registerPathPages`,
  `registerCohostPages`, `registerCreatePages`, `registerLeaderboardPage`)
  on a small Express app with made-up data behind them and asks it for the
  page.
- Three things are added to each page, and nothing else is changed: its
  links and forms are pointed inside the previews (above), a small script
  in its head handles the clicks, and a line across the top says the data
  is made up. That line makes a preview about 25 pixels taller than the
  real page.
- Theme and style are saved to the same two browser storage keys a
  visitor's choice uses, then the page's own theme script applies them. The
  frame's address carries them (`?theme=dark&palette=potluck`).
- The page's own scripts run: the account menu, the theme and style
  controls inside it, the calendar's day panels, the heat maps' tips, the
  leaderboard's folds and phone rows. A choice made with the page's own
  theme control lasts until the next story; the toolbar's choice is what
  travels.

## What is in it

| Story group                         | Page                                     | How it is rendered                |
| ----------------------------------- | ---------------------------------------- | --------------------------------- |
| Header, account menu and bottom bar | any page's frame                         | `hostLayout`                      |
| Home                                | a host's Home, four cases                | `homeBody`                        |
| Home as a member                    | Home before hosting                      | route `/host`                     |
| Calendar                            | December as tiles and as a list          | route `/host/calendar`            |
| Co-host events                      | the list, for a member and for a host    | route `/host/path/cohost`         |
| Co-host request                     | host's and volunteer's view              | route `/host/path/cohost/request` |
| My hosting                          | the year, and one type picked            | route `/host/history`             |
| Leaderboard                         | this month, hall of fame, every host     | route `/host/leaderboard`         |
| Host profile                        | your own profile                         | route `/host/hosts/:id`           |
| Become a host                       | three stages, and as a host              | route `/host/path`                |
| How to host                         | the guide                                | route `/host/path/guide`          |
| Hosting path quiz                   | questions, not open yet, passed, results | route `/host/path/quiz`           |
| Host an event                       | the request form                         | route `/host/create`              |
| Event request                       | waiting, published                       | route `/host/requests/:id`        |
| Wrapped                             | a made-up year                           | `wrappedBody`                     |
| Sign-in                             | sign-in, and the one from a pay link     | `hostLoginPage`                   |
| Previews: Not in the previews       | where a link with no story lands         | `render.ts`                       |

Not in it yet (their links land on the note page): other calendar months,
other leaderboard months and other hosts' profiles, a single day or year of
My hosting, event fees and the pay page, the announce and recreate pages,
co-host feedback, and the staff dashboard.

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
  that `tst/storybook/links.test.ts` (part of `yarn test`) imports
  `links.ts` and `render.ts`, so those two are type-checked with the app.
  The folder ships in the Heroku slug as about 150 KB of text nothing runs;
  Heroku builds nothing from it.

## Limits

- `storybook build` alone does not include the pages, which the dev server
  renders on request: use `scripts/build-storybook.sh`, which adds them.
- A story's arguments become its page's file name in the built copy
  (`links.ts` `pageFile`): keep them short, plain values.
- Pages are rendered without a real session or the content security
  policy, and nothing is saved: a form is never sent. Anything that needs
  those (a form post, the sign-in flow, a nonce check) is not exercised
  here.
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
