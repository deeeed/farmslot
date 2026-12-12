#!/usr/bin/env bash
# Per-worktree gateway + Command Center UI bootstrap for farmslot-farm sandboxes.
#
# Worktree slots own their dev stack (scripts/dev.sh) — not the global
# `farmslot up` pidfile. Each checkout uses .env.ports for GATEWAY_PORT /
# VITE_PORT isolation. The stack runs without file watchers (gateway/node via
# `start`, UI built and served by vite preview); `restart` picks up code edits.
# FARMSLOT_DEV_WATCH=1 opts into tsx watch + the Vite dev server.
#
# Usage (from slot prepare hooks):
#   bash projects/farmslot-farm/setup/sandbox-dev.sh start --gateway-port 8808
#   bash projects/farmslot-farm/setup/sandbox-dev.sh restart --gateway-port 8808
#   bash projects/farmslot-farm/setup/sandbox-dev.sh health --gateway-port 8808
#   bash projects/farmslot-farm/setup/sandbox-dev.sh stop --gateway-port 8808
#
# --auth serves an authenticated gateway from its own home, with a test-automation
# admin that recipes sign in as; --solo serves the default one without sign-in.
# Without either flag a command keeps the mode of the last stack that became ready.
set -euo pipefail

ACTION="${1:-}"
GATEWAY_PORT=""
VITE_PORT=""
AUTH_MODE=""

usage() {
  echo "usage: $0 <start|restart|health|stop|test-marker> --gateway-port <port> [--auth|--solo]" >&2
  exit 1
}

[[ -n "$ACTION" ]] || usage
shift

while [[ $# -gt 0 ]]; do
  case "$1" in
    --gateway-port)
      GATEWAY_PORT="${2:-}"
      shift 2
      ;;
    --auth|--solo)
      AUTH_MODE="${1#--}"
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage
      ;;
  esac
done

[[ "$GATEWAY_PORT" =~ ^[0-9]+$ ]] || usage

SLOT_GATEWAY_PORT="$GATEWAY_PORT"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# Use the helper beside this support bundle, even when the slot checkout is older.
source "$SCRIPT_DIR/sandbox-common.sh"
clear_inherited_gateway_credentials
REPO_ROOT="${FARMSLOT_SLOT_REPO:-$(cd "$SCRIPT_DIR/../../.." && pwd)}"
RUNTIME_DIR="$(sandbox_runtime_dir "$REPO_ROOT")"
PID_FILE="$RUNTIME_DIR/sandbox-dev.pid"
PID_IDENTITY_FILE="$RUNTIME_DIR/sandbox-dev.pid.identity"
LOG_FILE="$RUNTIME_DIR/sandbox-dev.log"
SHARED_RUNS_MARKER="$RUNTIME_DIR/shared-runs-dir"
SHARED_RUNS_MARKER_LOCK="$RUNTIME_DIR/shared-runs-dir.lock.d"
PORT_ENV="$REPO_ROOT/.env.ports"

mkdir -p "$RUNTIME_DIR"

acquire_shared_runs_marker_lock() {
  local i=0
  while ! mkdir "$SHARED_RUNS_MARKER_LOCK" 2>/dev/null; do
    sleep 0.05
    i=$((i + 1))
    if (( i > 200 )); then
      echo "[sandbox-dev] timed out waiting for shared-runs marker lock" >&2
      return 1
    fi
  done
}

release_shared_runs_marker_lock() {
  rmdir "$SHARED_RUNS_MARKER_LOCK" 2>/dev/null || true
}

read_shared_runs_marker() {
  if [[ ! -f "$SHARED_RUNS_MARKER" ]]; then
    return 1
  fi
  local value=""
  if ! acquire_shared_runs_marker_lock; then
    return 1
  fi
  IFS= read -r value <"$SHARED_RUNS_MARKER" || value=""
  release_shared_runs_marker_lock
  if [[ -z "$value" ]]; then
    return 1
  fi
  printf '%s' "$value"
}

write_shared_runs_marker() {
  local value="$1"
  local tmp="${SHARED_RUNS_MARKER}.tmp.$$"
  if ! acquire_shared_runs_marker_lock; then
    return 1
  fi
  printf '%s\n' "$value" >"$tmp"
  sync "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$SHARED_RUNS_MARKER"
  release_shared_runs_marker_lock
}

clear_shared_runs_marker() {
  if ! acquire_shared_runs_marker_lock; then
    rm -f "$SHARED_RUNS_MARKER"
    return 0
  fi
  rm -f "$SHARED_RUNS_MARKER"
  release_shared_runs_marker_lock
}

if [[ -f "$PORT_ENV" ]]; then
  # shellcheck disable=SC1090
  set -a
  source "$PORT_ENV"
  set +a
fi

# Canonical operator ports for the primary worktree (see docs/operations/worktree-operator-model.md).
OPERATOR_GATEWAY_PORT="${GATEWAY_PORT:-}"
OPERATOR_VITE_PORT="${VITE_PORT:-}"

PRIMARY_CHECKOUT=0
if sandbox_is_primary_checkout "$REPO_ROOT"; then
  PRIMARY_CHECKOUT=1
  # Main worktree: operator gateway + Command Center UI — never an isolated slot port.
  if [[ ! "$OPERATOR_GATEWAY_PORT" =~ ^[0-9]+$ || ! "$OPERATOR_VITE_PORT" =~ ^[0-9]+$ ]]; then
    echo "[sandbox-dev] primary worktree must set GATEWAY_PORT and VITE_PORT in .env.ports" >&2
    exit 1
  fi
  GATEWAY_PORT="$OPERATOR_GATEWAY_PORT"
  VITE_PORT="$OPERATOR_VITE_PORT"
else
  # Worktree sandboxes get isolated ports from their own .env.ports.
  GATEWAY_PORT="$SLOT_GATEWAY_PORT"
  VITE_PORT="${VITE_PORT:-}"
  if [[ -z "$VITE_PORT" || "$VITE_PORT" == "5174" ]]; then
    echo "[sandbox-dev] worktree sandbox must set VITE_PORT in .env.ports (cannot use operator UI :5174)" >&2
    exit 1
  fi
fi
ISOLATED_HOME_RECORD="$RUNTIME_DIR/isolated-home"
MODE_RECORD="$RUNTIME_DIR/sandbox-dev.mode"
DEV_MODE="$(sandbox_dev_watch_mode)"
# A restart keeps the running stack's mode unless the caller sets FARMSLOT_DEV_WATCH.
if [[ "$ACTION" == restart && -z "${FARMSLOT_DEV_WATCH+x}" && -f "$MODE_RECORD" ]]; then
  read -r recorded_mode _ <"$MODE_RECORD" || true
  if [[ "${recorded_mode:-}" == watch || "${recorded_mode:-}" == no-watch ]]; then DEV_MODE="$recorded_mode"; fi
fi
if [[ -z "$AUTH_MODE" ]] && sandbox_auth_recorded "$RUNTIME_DIR"; then AUTH_MODE=auth; fi
if [[ "$PRIMARY_CHECKOUT" != 1 ]]; then
  if [[ "$AUTH_MODE" == auth ]]; then
    isolate_sandbox_home "$RUNTIME_DIR" "$SANDBOX_AUTH_HOME_NAME"
    isolate_sandbox_state
  else
    isolate_sandbox_home "$RUNTIME_DIR"
  fi
elif [[ "$AUTH_MODE" == auth ]]; then
  echo "[sandbox-dev] --auth needs a worktree sandbox; the primary checkout serves the operator gateway" >&2
  exit 1
fi
# The isolated self-integration pool is keyed by farmslot-demo. Register this
# stack's co-launched node under the same identity so node-backed exec,
# attachments, file watches, and metrics exercise the sandbox instead of
# silently falling back to the physical host node.
export MACHINE_NAME="${MACHINE_NAME:-farmslot-demo}"

# This records the running stack's private home, not scripts or launch freshness.
sandbox_home_matches() {
  [[ -f "$ISOLATED_HOME_RECORD" && "$(cat "$ISOLATED_HOME_RECORD")" == "$FARMSLOT_HOME" ]]
}
export GATEWAY_PORT
export VITE_PORT

# Worktree sandboxes boot an isolated gateway, but operators still expect the
# canonical run history from the primary checkout. Share read/write .runs only
# when this checkout is not the primary_repo (explicit FARMSLOT_RUNS_DIR wins). An
# authenticated sandbox already has its own (isolate_sandbox_state).
resolve_primary_runs_dir() {
  if [[ "$PRIMARY_CHECKOUT" == 1 || -n "${FARMSLOT_RUNS_DIR:-}" ]]; then
    return 0
  fi
  local primary_repo
  primary_repo="$(sandbox_primary_repo "$REPO_ROOT")" || return 0
  local primary_runs="$primary_repo/.runs"
  if [[ -d "$primary_runs" ]]; then
    export FARMSLOT_RUNS_DIR="$primary_runs"
    echo "[sandbox-dev] sharing run history from ${FARMSLOT_RUNS_DIR}"
  fi
}

# Probes run without the lifecycle lock fd and with bounded time, so a stalled
# listener can neither hang a command nor keep the lock after its shell dies.
# The fd is closed on curl itself: bash 3.2 saves fd 9 for a function-level
# `9>&-` into an inheritable copy, which curl would keep.
gateway_health() {
  curl -sf --connect-timeout 2 --max-time 5 "http://127.0.0.1:${GATEWAY_PORT}/health" >/dev/null 2>&1 9>&-
}

ui_health() {
  curl -sf --connect-timeout 2 --max-time 5 "http://127.0.0.1:${VITE_PORT}/" >/dev/null 2>&1 9>&- \
    || curl -sf --connect-timeout 2 --max-time 5 -g "http://[::1]:${VITE_PORT}/" >/dev/null 2>&1 9>&-
}

# The recorded stack root, printed only while it is still the process this script
# launched (same start time). A root recorded without a start time predates
# identities and is never signaled: the operator drains it by hand.
verified_stack_pid() {
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ && -f "$PID_IDENTITY_FILE" ]] && kill -0 "$pid" 2>/dev/null || return 0
  [[ "$(sandbox_pid_identity "$pid")" == "$(cat "$PID_IDENTITY_FILE")" ]] && echo "$pid"
  return 0
}

# refuse_legacy_root <foreign listeners>: a live root recorded without a start
# time is never signaled. While the slot ports are still in use the shutdown is
# incomplete: fail and keep its record until the operator drains it.
refuse_legacy_root() {
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ && ! -f "$PID_IDENTITY_FILE" ]] && kill -0 "$pid" 2>/dev/null || return 0
  echo "[sandbox-dev] pid ${pid} was recorded without a start time; not signaling it." >&2
  if [[ -n "$1" ]] || gateway_health || ui_health; then
    echo "[sandbox-dev] :${GATEWAY_PORT}/:${VITE_PORT} still in use; stop this slot's old stack by hand, then retry." >&2
    return 1
  fi
}

slot_port_listeners() {
  sandbox_port_listeners "$(verified_stack_pid)" "$GATEWAY_PORT" "$VITE_PORT"
}

# Refuse to start over a slot port another process holds; never signal it.
refuse_foreign_listeners() {
  local foreign
  foreign="$(sed -n 's/^foreign //p' <<<"$1")"
  [[ -z "$foreign" ]] && return 0
  echo "[sandbox-dev] port conflict: :${GATEWAY_PORT}/:${VITE_PORT} held by a process this sandbox does not own or cannot verify (pid ${foreign//$'\n'/ }); not starting the ${DEV_MODE} stack. Stop it or free the port, then retry." >&2
  exit 1
}

# A healthy endpoint is this stack's only with a listener it positively owns;
# an empty discovery (no lsof, or a listener it cannot see) proves nothing.
port_owned() { sandbox_port_listeners "$(verified_stack_pid)" "$1" | grep -q '^owned '; }

refuse_unverified_endpoints() {
  local port
  # The substitution subshell drops fd 9 so a stalled probe cannot keep the lock.
  for port in $(exec 9>&-; gateway_health && echo "$GATEWAY_PORT"; ui_health && echo "$VITE_PORT"); do
    if ! port_owned "$port"; then
      echo "[sandbox-dev] :${port} answers but no listener on it could be verified as this sandbox's stack; not starting the ${DEV_MODE} stack. Check lsof, stop whatever serves :${port}, then retry." >&2
      exit 1
    fi
  done
}

# One start/restart/stop per slot at a time, so PID and identity records always
# describe the launch whose readiness was checked. The kernel lock lives on fd 9
# of this shell and is released when it exits, however it exits; the launched
# stack closes fd 9 so it never holds the lock.
LIFECYCLE_LOCK="$RUNTIME_DIR/lifecycle.lock"
acquire_lifecycle_lock() {
  exec 9>>"$LIFECYCLE_LOCK"
  python3 -I -c '
import fcntl, sys
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(75)' || {
    echo "[sandbox-dev] another start/restart/stop holds ${LIFECYCLE_LOCK}; retry when it finishes" >&2
    exit 1
  }
}

# stop_sandbox_dev [listeners]: stops the verified stack and the slot-port
# listeners that descend from it; other listeners are reported, never signaled.
stop_sandbox_dev() {
  local listeners owned foreign pid
  listeners="${1-$(slot_port_listeners)}"
  owned="$(sed -n 's/^owned //p' <<<"$listeners")"
  foreign="$(sed -n 's/^foreign //p' <<<"$listeners")"
  refuse_legacy_root "$foreign" || return 1
  if [[ -n "$foreign" ]]; then
    echo "[sandbox-dev] leaving pid ${foreign//$'\n'/ } on :${GATEWAY_PORT}/:${VITE_PORT}: not owned by this sandbox" >&2
  fi
  pid="$(verified_stack_pid)"
  # Signal listeners while the tree that proved their ownership is intact.
  if [[ -n "$owned" ]]; then
    # shellcheck disable=SC2086
    kill $owned 2>/dev/null || true
  fi
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 10); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
    done
    [[ "$(verified_stack_pid)" == "$pid" ]] && kill -9 "$pid" 2>/dev/null
  fi
  rm -f "$PID_FILE" "$PID_IDENTITY_FILE"
  rm -f "$MODE_RECORD"
  clear_shared_runs_marker
}

# Prints the native-session owner. Runs from the slot checkout, which has the installed
# packages a support bundle lacks, and only while the stack is stopped: it writes the
# credential store offline. It needs current dist/ packages, so it refreshes them here
# and the launch skips its own refresh.
provision_auth_identity() {
  local script="$REPO_ROOT/scripts/lib/sandbox-identity.mjs"
  if [[ ! -f "$script" ]]; then
    echo "[sandbox-dev] this checkout predates authenticated sandboxes (no scripts/lib/sandbox-identity.mjs); merge origin/main into it, then retry." >&2
    return 1
  fi
  (
    exec 9>&-
    cd "$REPO_ROOT"
    { [[ "${FARMSLOT_SKIP_DIST_BUILD:-0}" == 1 ]] \
      || node scripts/refresh-dev-dist.mjs "$REPO_ROOT" >>"$LOG_FILE" 2>&1; } \
      && node "$script" "$FARMSLOT_HOME" "ws://127.0.0.1:${GATEWAY_PORT}" "$MACHINE_NAME"
  ) || {
    echo "[sandbox-dev] could not provision the authenticated sandbox identity; see above and ${LOG_FILE}" >&2
    return 1
  }
}

# wait_for_owned <port> <health>: ready once <port> answers through listeners
# that all descend from the launch just recorded. Another process answering
# there is not this launch's readiness: refuse instead of recording it.
wait_for_owned() {
  local port="$1" health="$2" listeners foreign i
  for ((i = 0; i < 180; i++)); do
    if "$health"; then
      listeners="$(sandbox_port_listeners "$(verified_stack_pid)" "$port")"
      foreign="$(sed -n 's/^foreign //p' <<<"$listeners")"
      if [[ -n "$foreign" ]]; then
        echo "[sandbox-dev] :${port} answers from pid ${foreign//$'\n'/ }, not the stack just launched; not recording it ready. Stop it, then restart." >&2
        exit 1
      fi
      grep -q '^owned ' <<<"$listeners" && return 0
    fi
    sleep 0.5
  done
  return 1
}

case "$ACTION" in
  health)
    if [[ "$PRIMARY_CHECKOUT" == 1 ]]; then
      if gateway_health && ui_health; then
        echo "[sandbox-dev] primary checkout — operator gateway :${GATEWAY_PORT}, Command Center :${VITE_PORT}"
        exit 0
      fi
      if ! gateway_health; then
        echo "[sandbox-dev] primary checkout — operator gateway not healthy on :${GATEWAY_PORT}" >&2
      fi
      if ! ui_health; then
        echo "[sandbox-dev] primary checkout — Command Center not reachable on :${VITE_PORT}" >&2
      fi
      exit 1
    fi
    if gateway_health && ui_health && sandbox_home_matches; then
      echo "[sandbox-dev] gateway healthy on :${GATEWAY_PORT}, UI on :${VITE_PORT}"
      exit 0
    fi
    if ! sandbox_home_matches; then
      echo "[sandbox-dev] stack must restart with its isolated home" >&2
    fi
    if ! gateway_health; then
      echo "[sandbox-dev] gateway not healthy on :${GATEWAY_PORT}" >&2
    fi
    if ! ui_health; then
      echo "[sandbox-dev] Command Center not reachable on :${VITE_PORT}" >&2
    fi
    exit 1
    ;;
  stop)
    if [[ "$PRIMARY_CHECKOUT" == 1 ]]; then
      echo "[sandbox-dev] primary checkout — not stopping operator gateway on :${GATEWAY_PORT}"
      exit 0
    fi
    acquire_lifecycle_lock
    stop_sandbox_dev || exit 1
    echo "[sandbox-dev] stopped sandbox dev on :${GATEWAY_PORT}"
    ;;
  start|restart)
    if [[ "$PRIMARY_CHECKOUT" == 1 ]]; then
      if gateway_health && ui_health; then
        echo "[sandbox-dev] primary checkout — operator gateway :${GATEWAY_PORT}, Command Center :${VITE_PORT}"
        exit 0
      fi
      if ! gateway_health; then
        echo "[sandbox-dev] primary checkout — start operator stack: bash scripts/dev.sh (gateway :${GATEWAY_PORT}, UI :${VITE_PORT})" >&2
        exit 1
      fi
      echo "[sandbox-dev] primary checkout — gateway :${GATEWAY_PORT} up; start Command Center on :${VITE_PORT} (bash scripts/dev.sh)" >&2
      exit 1
    fi

    acquire_lifecycle_lock
    resolve_primary_runs_dir
    SOURCE_FINGERPRINT="$(sandbox_source_fingerprint "$REPO_ROOT")"
    # Reuse and restart both need every slot-port listener to be this stack's own.
    listeners="$(slot_port_listeners)"
    refuse_foreign_listeners "$listeners"
    refuse_unverified_endpoints

    if [[ "$ACTION" == restart ]]; then
      echo "[sandbox-dev] restarting gateway :${GATEWAY_PORT} ui :${VITE_PORT} (${DEV_MODE}) to pick up code changes"
    elif ! sandbox_stack_reusable "$MODE_RECORD" "$DEV_MODE" "$SOURCE_FINGERPRINT" && gateway_health; then
      echo "[sandbox-dev] restarting gateway on :${GATEWAY_PORT} to serve the checkout's current source in ${DEV_MODE} mode"
    elif gateway_health && ui_health && sandbox_home_matches; then
      if [[ -z "${FARMSLOT_RUNS_DIR:-}" ]]; then
        echo "[sandbox-dev] gateway and UI already healthy on :${GATEWAY_PORT}/:${VITE_PORT} — skipping start"
        exit 0
      fi
      active_shared_runs=""
      if active_shared_runs="$(read_shared_runs_marker)"; then
        :
      else
        active_shared_runs=""
      fi
      if [[ "$active_shared_runs" == "$FARMSLOT_RUNS_DIR" ]]; then
        echo "[sandbox-dev] gateway and UI already healthy on :${GATEWAY_PORT}/:${VITE_PORT} with shared run history from ${FARMSLOT_RUNS_DIR}"
        exit 0
      fi
      echo "[sandbox-dev] restarting gateway on :${GATEWAY_PORT} to apply shared run history"
    fi

    stop_sandbox_dev "$listeners" || exit 1
    if [[ "$AUTH_MODE" == auth ]]; then
      FARMSLOT_SANDBOX_NATIVE_OWNER="$(provision_auth_identity)" || exit 1
      export FARMSLOT_SANDBOX_NATIVE_OWNER FARMSLOT_SKIP_DIST_BUILD=1
    fi

    echo "[sandbox-dev] starting gateway :${GATEWAY_PORT} ui :${VITE_PORT} (${DEV_MODE})"
    : >"$LOG_FILE"
    (
      exec 9>&-
      cd "$REPO_ROOT"
      export GATEWAY_PORT="$GATEWAY_PORT"
      export VITE_PORT="$VITE_PORT"
      # This is a per-worktree validation/recipe stack, not the control plane. Without
      # --auth it shares the operator's run history (FARMSLOT_RUNS_DIR) for display,
      # so it must NOT orchestrate: run recovery here would re-drive the operator's
      # in-flight prepare and kill the operator's live prepare-* tmux window.
      export FARMSLOT_DISABLE_ORCHESTRATION=1
      export VITE_FARMSLOT_DEMO_BANNER="${VITE_FARMSLOT_DEMO_BANNER:-}"
      if [[ -n "${FARMSLOT_RUNS_DIR:-}" ]]; then
        export FARMSLOT_RUNS_DIR
      fi
      export FARMSLOT_SLOT_REPO="$REPO_ROOT"
      if [[ "$DEV_MODE" == watch ]]; then export FARMSLOT_DEV_WATCH=1; else export FARMSLOT_DEV_WATCH=0; fi
      exec bash "$SCRIPT_DIR/../../../scripts/dev.sh"
    ) >>"$LOG_FILE" 2>&1 &
    echo $! >"$PID_FILE"
    sandbox_pid_identity "$!" >"$PID_IDENTITY_FILE"

    # The final pass checks both endpoints together: the gateway may have died
    # or lost its port while the UI was still building.
    if wait_for_owned "$GATEWAY_PORT" gateway_health && wait_for_owned "$VITE_PORT" ui_health \
      && gateway_health && port_owned "$GATEWAY_PORT"; then
      (umask 077; printf '%s\n' "$FARMSLOT_HOME" >"$ISOLATED_HOME_RECORD")
      observed_mode="$(sandbox_observed_dev_mode "$(cat "$PID_FILE")")"
      printf '%s %s %s\n' "$DEV_MODE" "$observed_mode" "$SOURCE_FINGERPRINT" >"$MODE_RECORD"
      if [[ "$observed_mode" != "$DEV_MODE" ]]; then
        echo "[sandbox-dev] WARN: requested ${DEV_MODE}, but this checkout's launchers run ${observed_mode}"
      fi
      if [[ -n "${FARMSLOT_RUNS_DIR:-}" ]]; then
        write_shared_runs_marker "$FARMSLOT_RUNS_DIR"
      else
        clear_shared_runs_marker
      fi
      echo "[sandbox-dev] ready (${observed_mode}) — gateway http://127.0.0.1:${GATEWAY_PORT} ui http://127.0.0.1:${VITE_PORT}"
      echo "[sandbox-dev] log: ${LOG_FILE}"
      exit 0
    fi

    if ! gateway_health; then
      echo "[sandbox-dev] gateway did not become healthy — tail ${LOG_FILE}" >&2
    else
      echo "[sandbox-dev] Command Center did not become reachable on :${VITE_PORT} — tail ${LOG_FILE}" >&2
    fi
    tail -n 40 "$LOG_FILE" >&2 || true
    exit 1
    ;;
  test-marker)
    test_dir="$(mktemp -d "${TMPDIR:-/tmp}/sandbox-dev-marker.XXXXXX")"
    SHARED_RUNS_MARKER="$test_dir/shared-runs-dir"
    SHARED_RUNS_MARKER_LOCK="$test_dir/shared-runs-dir.lock.d"
    trap 'rm -rf "$test_dir"' EXIT

    write_shared_runs_marker "/tmp/primary/.runs"
    read_back="$(read_shared_runs_marker)" || {
      echo "read after write failed" >&2
      exit 1
    }
    [[ "$read_back" == "/tmp/primary/.runs" ]] || {
      echo "marker mismatch: got '$read_back'" >&2
      exit 1
    }

    tmp_seen=""
    (
      write_shared_runs_marker "/tmp/primary/.runs-concurrent"
    ) &
    wait_back="$!"
    if read_shared_runs_marker >/dev/null 2>&1; then
      tmp_seen=1
    fi
    wait "$wait_back"
    final="$(read_shared_runs_marker)"
    [[ "$final" == "/tmp/primary/.runs-concurrent" ]] || {
      echo "concurrent final mismatch: '$final'" >&2
      exit 1
    }

    clear_shared_runs_marker
    if read_shared_runs_marker >/dev/null 2>&1; then
      echo "marker still present after clear" >&2
      exit 1
    fi

    echo "sandbox-dev marker tests: ok"
    exit 0
    ;;
  *)
    usage
    ;;
esac
