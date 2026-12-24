#!/usr/bin/env bash
# Builds the page previews (storybook/README.md) into storybook/storybook-static,
# which the app serves to the 1.5 Leadership Team at /dashboard/storybook/.
# Run from the repository root after the app's own install (the pages are
# rendered with the app's code). Storybook's own packages are installed for
# the build and removed again, so they are never part of what is deployed.
#
# All or nothing: the build is made in storybook/storybook-static.building
# and moved into place only when every step has finished. If any step fails,
# or the whole build takes longer than the limit, nothing is left behind: no
# storybook-static (not a half-built one, and not an older one either), so
# the address answers its plain 404. Exits 0 on success, 1 otherwise.
set -uo pipefail

cd "$(dirname "$0")/.."

OUT=storybook/storybook-static
BUILDING=storybook/storybook-static.building
# Seconds for everything. Heroku stops a deploy whose build runs too long;
# a registry that never answers must not get near that.
LIMIT="${STORYBOOK_BUILD_LIMIT_S:-300}"

if [ "${1:-}" = "--steps" ]; then
  # The steps themselves, run under the limit by the block below.
  set -e
  if [ ! -d storybook/node_modules ]; then
    # --include=dev: Heroku builds with NODE_ENV=production, and everything
    # Storybook needs is a devDependency of its own package. The fetch
    # settings give up on a registry that does not answer instead of npm's
    # default of minutes per try.
    (cd storybook && npm ci --include=dev --no-audit --no-fund \
      --fetch-timeout=30000 --fetch-retries=2 \
      --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=10000)
  fi
  (cd storybook && npx storybook build -o storybook-static.building --disable-telemetry)
  yarn --silent tsx storybook/prerender.ts "$BUILDING"
  exit 0
fi

echo "Building the page previews with Node $(node -v), limit ${LIMIT}s."

# The pages are rendered by running the app's code with tsx, which cannot
# load it below Node 24 (memory-cache-node's named import).
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  echo "The page previews need Node 24 or newer; this is $(node -v). Not built." >&2
  rm -rf "$OUT" "$BUILDING"
  exit 1
fi

# Only remove Storybook's packages if this run installs them: a developer's
# own storybook/node_modules is left alone.
had_packages=0
[ -d storybook/node_modules ] && had_packages=1

rm -rf "$BUILDING"

# node, not `timeout`: a Mac has no `timeout`, and node is here on every
# machine that can build this. The steps run in their own process group so
# that at the limit npm and everything it started are stopped together.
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
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => { stop(); process.exit(130); });
}
child.on("error", () => { clearTimeout(timer); process.exit(1); });
child.on("exit", (code) => { clearTimeout(timer); process.exit(code ?? 1); });
' "$LIMIT" bash "$0" --steps
status=$?

if [ "$had_packages" = 0 ]; then
  rm -rf storybook/node_modules
fi

if [ "$status" = 0 ] && [ -f "$BUILDING/index.html" ] && [ -f "$BUILDING/page/pages.json" ]; then
  rm -rf "$OUT"
  mv "$BUILDING" "$OUT"
  echo "Page previews built: $OUT"
  exit 0
fi

rm -rf "$OUT" "$BUILDING"
echo "The page previews build failed (status $status). Nothing was left in $OUT." >&2
exit 1
