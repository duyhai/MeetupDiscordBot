# Storybook trial

Live previews of real pages with made-up data, for design review. A trial:
if it is dropped, delete this folder, the `storybook/` line in
`eslint.config.js`, and the hosted copy's parts listed under "On the site".

## On the site

The 1.5 Leadership Team can open a built copy at
`/dashboard/storybook/` (Settings, "Page previews (Storybook)" in the staff
menu). Nobody else can: signed out goes to the staff sign-in, and a
Moderator gets the dashboard's "not found" page.

- `scripts/build-storybook.sh` builds it (locally: `yarn build:storybook`
  from the repo root): `storybook build`, then `prerender.ts` writes one
  file per story with the same `render.ts` the dev server uses, plus a
  Brotli copy of each text file. It is all or nothing. The work happens in
  `storybook/storybook-static.building` and is moved to
  `storybook/storybook-static` (neither is in git) only when every step has
  finished. If a step fails, or the whole build passes its limit of 300
  seconds, both folders are removed, an older build included, so the address
  answers its plain 404 instead of a half-built Storybook.
- Heroku runs that script after the app's install (`heroku-postbuild` in the
  root `package.json`). Storybook's packages are installed for the build and
  removed again. A failed or stopped build never fails the deploy; CI's
  `previews` job runs the same script and does fail.
- The build needs Node 24 or newer (the pages are rendered by running the
  app's code with `tsx`, which cannot load it on Node 22). The script prints
  the Node version and stops with a clear message below 24. The root
  `package.json` has no `engines` on purpose: adding it would change how
  Heroku picks the Node version the app itself runs on.
- `src/web/routes/storybook.ts` serves the folder: the role is asked of
  Discord (a yes is reused for 30 seconds, a no for 10), only known file
  types are sent, and this path has its own content security policy.

### What runs on the dashboard's address

Storybook's own JavaScript, written by other people, runs in a signed-in
leader's browser on the same address as the staff dashboard. Two things hold
it in: `package-lock.json` here pins every package to an exact version with
an integrity hash, and the content security policy for this path lets the
page load and talk to nothing outside this site. Hai accepted this on
2026-12-23 with one rule:

**Any change to the pinned versions in `storybook/` (`package.json` or
`package-lock.json`) gets a full independent review, the same as app code,
before it merges.** A version bump here is new code on the dashboard's
address, not a tooling chore.

- To take it down: remove `heroku-postbuild` and `build:storybook` from the
  root `package.json`, the `previews` job in `.github/workflows/node.js.yml`,
  `scripts/build-storybook.sh`, `src/web/routes/storybook.ts` with its two
  lines in `dashboardPages.ts` and one in `dashboardDeps.ts`, the link in
  `src/web/pages.ts`, and `tst/web/routes/storybook.test.ts`.

What differs from the dev server in the built copy: there is no Controls
panel (a value typed there has no file to show), an edit under `src/` shows
only after the next deploy, a link inside a previewed page leads to the real
site, which refuses to load in a frame, and a form does not submit.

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
  render functions (`hostLayout`, `homeBody`, `lifetimeTable`) in Node with
  the fixtures in `fixtures/`, and `pageServer.ts` serves the result, and the
  app's real stylesheet, from Storybook's dev server. No markup or CSS is
  copied here, and an edit under `src/` shows on reload. (The built copy
  has the same pages as files, see "On the site".)
- A page that is built inside a route (the quiz, a co-host request) comes
  from the app's own route: `routes.ts` mounts the real `registerPathPages`
  and `registerCohostPages` on a small Express app with made-up data behind
  them and asks it for the page.
- Theme and style are saved to the same two browser storage keys a
  visitor's choice uses, then the page's own theme script applies them. The
  frame's address carries them (`?theme=dark&palette=potluck`).
- The page's own scripts run (account menu, theme toggle).

## What is in it

| Story group                         | Page                                 | How it is rendered                |
| ----------------------------------- | ------------------------------------ | --------------------------------- |
| Header, account menu and bottom bar | any page's frame                     | `hostLayout`                      |
| Home                                | a host's Home                        | `homeBody`                        |
| Leaderboard                         | all-time standings                   | `lifetimeTable`                   |
| Sign-in                             | sign-in, and the one from a pay link | `hostLoginPage`                   |
| Hosting path quiz                   | the questions, not open yet, passed  | route `/host/path/quiz`           |
| Co-host request                     | host's and volunteer's view          | route `/host/path/cohost/request` |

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
- Not in the root `tsconfig.json` and ignored by the root lint. The folder
  ships in the Heroku slug as about 100 KB of text nothing runs, plus the
  built copy (about 7.5 MB of files the app only reads and sends).

## Limits

- `storybook build` alone does not include the pages, which the dev server
  renders on request: use `scripts/build-storybook.sh`, which adds them.
- A story's arguments become its page's file name in the built copy
  (`stories/page.ts`): keep them short, plain values.
- Pages are rendered without a real session or the content security
  policy, and nothing is saved: a form posts nowhere. Anything that needs those (a form post, the sign-in flow, a
  nonce check) is not exercised here.
- Fixtures use made-up names only. This repository is public.

## Adding a page

1. A fixture in `fixtures/` (made-up data).
2. A function in `render.ts` that calls the page's render function and wraps
   it in `hostLayout` (or asks `routes.ts` for the page's own route), plus
   its name in `PAGES`.
3. A stories file of about fifteen lines in `stories/`.
