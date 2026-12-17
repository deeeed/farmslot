#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./agentic.conf
source "${SCRIPT_DIR}/agentic.conf"
# shellcheck source=./slot-context.sh
source "${SCRIPT_DIR}/slot-context.sh"

case "${PLATFORM:-}" in
  ios | android | metro)
    companion_apply_farmslot_slot_context "${PLATFORM}"
    ;;
  *)
    if [[ -n "${FARMSLOT_SLOT_ID:-}" && "${1:-}" == "run" ]]; then
      echo "ERROR: slot-scoped recipe runs require PLATFORM=ios, android, or metro." >&2
      exit 1
    fi
    ;;
esac
export FARMSLOT_RECIPE_APP_ID="${FARMSLOT_RECIPE_APP_ID:-${BUNDLE_ID}}"
# Recipe close must release its simulator runner before another workspace opens it.
# The provider reaps only after all sessions and in-flight requests have closed.
export AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS=100
# Leave time for the provider's runner teardown before its idle daemon exits.
export AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS=10000

RECIPE_BIN="${COMPANION_ADAPTER_RN_BIN:-farmslot-adapter-rn}"
# Only a real iOS simulator run takes the device lease: not a dry run, Android or Metro.
needs_lease=0
if [[ "${1:-}" == "run" && -n "${IOS_SIMULATOR:-}" && "${PLATFORM:-}" != "android" && "${PLATFORM:-}" != "metro" ]]; then
  needs_lease=1
  for arg in "$@"; do
    [[ "${arg}" == "--dry-run" || "${arg}" == --dry-run=* ]] && needs_lease=0
  done
fi
if [[ "${needs_lease}" == 0 ]]; then
  exec "${RECIPE_BIN}" "$@"
fi

# A simulator run releases its agent-device daemon and XCTest runner even when interrupted,
# and first recovers a lease a killed earlier run left behind.
LEASE="${SCRIPT_DIR}/recipe-device-lease.mjs"
node "${LEASE}" begin "$$" >&2
"${RECIPE_BIN}" "$@" &
recipe_pid=$!
trap 'kill -TERM "${recipe_pid}" 2>/dev/null || true' INT TERM
# A trapped signal ends `wait` early: keep waiting until the recipe has really exited.
status=0
wait "${recipe_pid}" || status=$?
while kill -0 "${recipe_pid}" 2>/dev/null; do
  status=0
  wait "${recipe_pid}" || status=$?
done
trap - INT TERM
node "${LEASE}" release >&2
exit "${status}"
