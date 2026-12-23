# Storybook trial

Live previews of real pages with made-up data, for design review. A trial:
if it is dropped, delete this folder and the `storybook/` line in
`eslint.config.js`, and nothing else changes.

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
  copied here, and an edit under `src/` shows on reload.
- A page that is built inside a route (the quiz, a co-host request) comes
  from the app's own route: `routes.ts` mounts the real `registerPathPages`
  and `registerCohostPages` on a small Express app with made-up data behind
  them and asks it for the page.
- Theme and style are saved to the same two browser storage keys a
  visitor's choice uses, then the page's own theme script applies them.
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
  it. The stories themselves still need the root install, see Run.
- Not in the root `tsconfig.json` and ignored by the root lint. The folder
  does ship in the Heroku slug, as about 100 KB of text nothing runs.

## Limits

- Dev server only: `storybook build` would not include the pages, which are
  rendered on request.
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
