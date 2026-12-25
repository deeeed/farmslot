#!/usr/bin/env bash
# Nightly performance suite (perf-nightly.mts) on this host. launchd starts it (install-perf-nightly.sh).
# It shares the canary's disposable checkout, moves it to origin/main and runs the suite.
#
# Environment (defaults in parentheses):
#   CANARY_CHECKOUT  checkout to run (~/dev/farmslot-worktrees/canary-nightly)
#   CANARY_HOME      history, board and evidence (~/farmslot-canary)
#   CANARY_REF       ref of origin to run (main)
#   PERF_WAIT_MIN    how long to wait for another proof job on this host (30; the canary starts an hour later)
set -euo pipefail

# Run from a copy: the checkout below moves to origin/main, which rewrites this file.
if [ -z "${PERF_NIGHTLY_COPY:-}" ]; then
  copy="$(mktemp -t perf-nightly)"
  cp "$0" "$copy"
  PERF_NIGHTLY_COPY="$copy" exec bash "$copy" "$@"
fi
trap 'rm -f "$PERF_NIGHTLY_COPY"' EXIT

CHECKOUT="${CANARY_CHECKOUT:-$HOME/dev/farmslot-worktrees/canary-nightly}"
export CANARY_HOME="${CANARY_HOME:-$HOME/farmslot-canary}"

# The nightly canary uses this checkout too: whoever holds the lock may move, install and build it.
exec 9>"$CHECKOUT.lock"
if ! lockf -s -t $(( ${PERF_WAIT_MIN:-30} * 60 )) 9; then
  echo "perf-nightly could not run: another nightly job holds $CHECKOUT" >&2
  exit 2
fi
# One heavy job on this host at a time, as in nightly.sh.
deadline=$(( $(date +%s) + ${PERF_WAIT_MIN:-30} * 60 ))
while pgrep -f 'proof\.mts|runner-validation/gateway/|runner-validation/canary/(canary|perf-nightly)\.mts|run-tsx-tests' >/dev/null; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "perf-nightly could not run: another proof job held this host" >&2
    exit 2
  fi
  sleep 30
done
# Before the install and builds below add their own.
PERF_LOAD_1M="$(LC_ALL=C sysctl -n vm.loadavg | awk '{print $2}')"
export PERF_LOAD_1M

git -C "$CHECKOUT" fetch -q origin "${CANARY_REF:-main}"
git -C "$CHECKOUT" checkout -q --detach FETCH_HEAD
cd "$CHECKOUT"
# Install only when the lockfile changed since the last install; nightly.sh shares the marker.
lock="$(shasum yarn.lock | cut -d' ' -f1)"
if [ "$(cat node_modules/.canary-lock 2>/dev/null)" != "$lock" ]; then
  yarn install --immutable
  echo "$lock" > node_modules/.canary-lock
fi
# Module paths come from the sources: a fresh checkout has no built packages until the suite builds them.
TSX_TSCONFIG_PATH="$CHECKOUT/services/gateway/tsconfig.json" node --import tsx scripts/runner-validation/canary/perf-nightly.mts "$@"
