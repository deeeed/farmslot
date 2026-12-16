#!/usr/bin/env bash
# install.sh step_cli builds the task CLI snapshot only when the selected checkout
# ships scripts/lib/cli-snapshot.sh: a FARMSLOT_REPO_REF pinned before the helper
# still installs. Runs the real step_cli; only the long builds are skipped.
# The stubs and variables below are read by the step_cli body evaluated from install.sh.
# shellcheck disable=SC2016,SC2034,SC2329
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

fail() {
  echo "[install-cli-snapshot] FAIL: $1" >&2
  exit 1
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/farmslot-install-cli-snapshot-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

step_cli_source="$(sed -n '/^step_cli() {$/,/^}$/p' "$REPO_ROOT/install.sh")"
[ -n "$step_cli_source" ] || fail "no step_cli in install.sh"

run_step_cli() {
  local clone="$1"
  mkdir -p "$clone/packages/cli/bin"
  printf '#!/bin/sh\necho 0.0.0\n' > "$clone/packages/cli/bin/farmslot.mjs"
  chmod +x "$clone/packages/cli/bin/farmslot.mjs"
  (
    bold() { :; }
    green() { echo "$1"; }
    # The snapshot step runs for real; dependency and dashboard builds are out of scope.
    run_step() {
      case "$1" in
        *snapshot*) shift && "$@" || exit 1 ;;
        *) : ;;
      esac
    }
    eval "$step_cli_source"
    CLONE="$clone" BIN_DIR="$WORK/bin" HOME_DIR="$WORK/home" FARMSLOT_MINIMAL=1 PATH="$WORK/bin:$PATH"
    step_cli
  )
}

# A pinned pre-helper checkout installs: its CLI is linked, and no snapshot is attempted.
out="$(run_step_cli "$WORK/pinned")" || fail "step_cli failed for a checkout without cli-snapshot.sh"
[ "$(readlink "$WORK/bin/farmslot")" = "$WORK/pinned/packages/cli/bin/farmslot.mjs" ] \
  || fail "farmslot was not linked to the pinned checkout"
case "$out" in *code/bin/farmslot*) fail "a snapshot was reported for a pre-helper checkout" ;; esac
[ ! -e "$WORK/home/code" ] || fail "a snapshot was attempted for a pre-helper checkout"

# A checkout that ships the helper runs it.
mkdir -p "$WORK/current/scripts/lib"
printf 'farmslot_cli_snapshot() { mkdir -p "$2/code/bin" && ln -s "$1" "$2/code/bin/farmslot"; }\n' \
  > "$WORK/current/scripts/lib/cli-snapshot.sh"
run_step_cli "$WORK/current" > /dev/null || fail "step_cli failed with the snapshot helper"
[ "$(readlink "$WORK/home/code/bin/farmslot")" = "$WORK/current" ] \
  || fail "the snapshot helper did not run"

echo "[install-cli-snapshot] PASS"
