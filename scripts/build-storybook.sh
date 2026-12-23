#!/usr/bin/env bash
# Builds the page previews (storybook/README.md) into storybook/storybook-static,
# which the app serves to the 1.5 Leadership Team at /dashboard/storybook/.
# Run from the repository root after the app's own install (the pages are
# rendered with the app's code). Storybook's own packages are installed for
# the build and removed again, so they are never part of what is deployed.
set -euo pipefail

cd "$(dirname "$0")/.."
# Only remove the packages if this run installed them: a developer's own
# storybook/node_modules is left alone.
installed=0
cleanup() {
  if [ "$installed" = 1 ]; then
    rm -rf storybook/node_modules
  fi
}
trap cleanup EXIT

if [ ! -d storybook/node_modules ]; then
  installed=1
  # --include=dev: Heroku builds with NODE_ENV=production, and everything
  # Storybook needs is a devDependency of its own package.
  (cd storybook && npm ci --include=dev --no-audit --no-fund)
fi
(cd storybook && npx storybook build -o storybook-static --disable-telemetry)
yarn --silent tsx storybook/prerender.ts
