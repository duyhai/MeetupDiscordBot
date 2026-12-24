#!/usr/bin/env bash
# Builds the page previews (storybook/README.md) into storybook/storybook-static:
# a folder of plain files that works under any address, which CI publishes
# to GitHub Pages from main (.github/workflows/node.js.yml). Nothing of it
# is part of the app or of what is deployed to Heroku.
# Run from the repository root after the app's own install (the pages are
# rendered with the app's code). Storybook's own packages are installed for
# the build and removed again.
#
# All or nothing: the build is made in storybook/storybook-static.building
# and moved into place only when every step has finished. If any step fails,
# the build takes longer than the limit, or this script is stopped (TERM,
# INT, HUP), everything it started is stopped and nothing is left behind: no
# storybook-static (not a half-built one, and not an older one either).
# Exits 0 on success, 1 otherwise.
#
# Only what storybook/package-lock.json pins ever runs: the packages always
# come from a clean `npm ci`, and the tools are called by their path inside
# node_modules, never through npx (which fetches a missing tool from the
# registry, outside the lockfile).
set -uo pipefail

cd "$(dirname "$0")/.."

OUT=storybook/storybook-static
BUILDING=storybook/storybook-static.building

if [ "${1:-}" = "--steps" ]; then
  # The steps themselves, run under the limit by the block below.
  set -e
  # Always: `npm ci` removes whatever is in storybook/node_modules first, so
  # a half-filled folder is never built from. --include=dev: everything
  # Storybook needs is a devDependency of its own package, and a machine
  # with NODE_ENV=production would otherwise install none of it. The fetch
  # settings give up on a registry that does not answer instead of npm's
  # default of minutes a try.
  (cd storybook && npm ci --include=dev --no-audit --no-fund \
    --fetch-timeout=30000 --fetch-retries=2 \
    --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=10000)
  (cd storybook && ./node_modules/.bin/storybook build \
    -o storybook-static.building --disable-telemetry)
  ./node_modules/.bin/tsx storybook/prerender.ts "$BUILDING"
  exit 0
fi

# Seconds for everything: a registry that never answers must not keep a CI
# job (a check Heroku waits for before it deploys the app) busy for long.
LIMIT="${STORYBOOK_BUILD_LIMIT_S:-300}"
if ! [[ "$LIMIT" =~ ^[1-9][0-9]{0,4}$ ]]; then
  echo "STORYBOOK_BUILD_LIMIT_S is '$LIMIT', not a whole number of seconds from 1 to 99999: using 300."
  LIMIT=300
fi

echo "Building the page previews with Node $(node -v), limit ${LIMIT}s."

# Only remove Storybook's packages afterwards if they were not here before:
# a developer's own storybook/node_modules stays (freshly installed).
had_packages=0
[ -d storybook/node_modules ] && had_packages=1

built=0
runner=""
finish() {
  trap - EXIT TERM INT HUP
  # Stop the steps if they are still running: the runner below, told to
  # stop, stops npm and everything npm started with it.
  if [ -n "$runner" ] && kill -0 "$runner" 2>/dev/null; then
    kill -TERM "$runner" 2>/dev/null
    wait "$runner" 2>/dev/null
  fi
  if [ "$had_packages" = 0 ]; then
    rm -rf storybook/node_modules
  fi
  if [ "$built" = 1 ]; then
    echo "Page previews built: $OUT"
    exit 0
  fi
  # A folder made read-only would survive rm; make it ours to remove first.
  chmod -R u+w "$OUT" "$BUILDING" 2>/dev/null
  rm -rf "$OUT" "$BUILDING" 2>/dev/null
  if [ -e "$OUT" ] || [ -e "$BUILDING" ]; then
    echo "The page previews build failed (${why:-stopped}), and $OUT or $BUILDING could not be removed: do not publish what is in $OUT." >&2
  else
    echo "The page previews build failed (${why:-stopped}). Nothing was left in $OUT." >&2
  fi
  exit 1
}
trap finish EXIT
trap 'why="stopped by a signal"; finish' TERM INT HUP

# The pages are rendered by running the app's code with tsx, which cannot
# load it below Node 24 (memory-cache-node's named import).
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  echo "The page previews need Node 24 or newer; this is $(node -v). Not built." >&2
  why="Node is too old"
  exit 1
fi

chmod -R u+w "$BUILDING" 2>/dev/null
rm -rf "$BUILDING"

# node, not `timeout`: a Mac has no `timeout`, and node is here on every
# machine that can build this. The steps run in their own process group so
# that at the limit, or when this script is stopped, npm and everything it
# started are stopped together. In the background and waited for, so that a
# signal to this script is acted on at once and not after the steps end.
node -e '
const { spawn } = require("node:child_process");
const [limit, ...cmd] = process.argv.slice(1);
const child = spawn(cmd[0], cmd.slice(1), { stdio: "inherit", detached: true });
const stop = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
const timer = setTimeout(() => {
  console.error(`The page previews build passed its limit of ${limit}s and was stopped.`);
  stop();
  process.exit(124);
}, Number(limit) * 1000);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => { stop(); process.exit(130); });
}
child.on("error", () => { clearTimeout(timer); process.exit(1); });
child.on("exit", (code) => { clearTimeout(timer); process.exit(code ?? 1); });
' "$LIMIT" bash "$0" --steps &
runner=$!
wait "$runner"
status=$?
runner=""
why="status $status"

# Into place only as a whole: the old folder gone, the new one moved, and
# the page that opens Storybook where it should be. Anything else is a
# failure, cleaned up like any other.
if [ "$status" = 0 ] && [ -f "$BUILDING/index.html" ] && [ -f "$BUILDING/page/pages.json" ]; then
  chmod -R u+w "$OUT" 2>/dev/null
  if rm -rf "$OUT" && [ ! -e "$OUT" ] && mv "$BUILDING" "$OUT" && [ -f "$OUT/index.html" ]; then
    built=1
  else
    why="the finished build could not be moved into place"
  fi
fi
exit 1
