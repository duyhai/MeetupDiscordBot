# Storybook trial

Live previews of real pages with made-up data, for design review. A trial:
if it is dropped, delete this folder, the `storybook/` lines in
`eslint.config.js` and `.slugignore`, and nothing else changes.

## Run

```bash
cd storybook && npm install && npm run storybook
```

It serves on http://127.0.0.1:6006. The toolbar switches phone (390) or
desktop (1280), light or dark, and the four styles.

## How it works

- A story is one real page in a frame. `render.ts` calls the app's own
  render functions (`hostLayout`, `homeBody`, `lifetimeTable`) in Node with
  the fixtures in `fixtures/`, and `pageServer.ts` serves the result, and the
  app's real stylesheet, from Storybook's dev server. No markup or CSS is
  copied here, and an edit under `src/` shows on reload.
- Theme and style are saved to the same two browser storage keys a
  visitor's choice uses, then the page's own theme script applies them.
- The page's own scripts run (account menu, theme toggle).

## Separate from the app

- Own `package.json` and `package-lock.json`; the root `package.json` and
  `yarn.lock` do not mention Storybook. A root `yarn install` (CI, Heroku)
  installs none of it.
- Not in the root `tsconfig.json`, ignored by the root lint, and left out of
  the Heroku slug by `.slugignore`.

## Limits

- Dev server only: `storybook build` would not include the pages, which are
  rendered on request.
- Pages are rendered without a request, a session or the content security
  policy. Anything that needs those (a form post, the sign-in flow, a
  nonce check) is not exercised here.
- Fixtures use made-up names only. This repository is public.

## Adding a page

1. A fixture in `fixtures/` (made-up data).
2. A function in `render.ts` that calls the page's render function and wraps
   it in `hostLayout`, plus its name in `PAGES`.
3. A stories file of about fifteen lines in `stories/`.
