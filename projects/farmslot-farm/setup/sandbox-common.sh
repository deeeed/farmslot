#!/usr/bin/env bash
# Shared lifecycle policy for Gateway/UI and Companion sandbox hooks.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../scripts/lib/stack-credentials.sh"

sandbox_primary_repo() {
  local repo="$1" project_json="$1/projects/farmslot-farm/project.json"
  [[ -f "$project_json" ]] || return 1
  node -e '
    const fs = require("node:fs");
    const { execFileSync } = require("node:child_process");
    const project = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const configured = String(project.primary_repo || "").trim();
    const primary = configured || execFileSync("git",
      ["-C", process.argv[2], "worktree", "list", "--porcelain", "-z"],
      { encoding: "utf8" }).split("\0")[0].slice("worktree ".length);
    process.stdout.write(primary);
  ' "$project_json" "$repo"
}

sandbox_is_primary_checkout() {
  local primary_repo
  primary_repo="$(sandbox_primary_repo "$1")" || return 1
  [[ "$(cd "$1" && pwd -P)" == "$(cd "$primary_repo" && pwd -P)" ]]
}

sandbox_runtime_dir() {
  printf '%s\n' "${FARMSLOT_RUNTIME_DIR:-$1/.sandbox/farmslot-farm/agent}"
}

# An authenticated sandbox keeps its own home: credential store activation never
# unlatches, so sharing one would leave the slot's solo sandbox requiring sign-in.
SANDBOX_AUTH_HOME_NAME=home-auth

# True when the last stack that became ready in <runtime dir> was authenticated.
sandbox_auth_recorded() {
  [[ -f "$1/isolated-home" && "$(cat "$1/isolated-home")" == */"$SANDBOX_AUTH_HOME_NAME" ]]
}

# sandbox_select_auth_profile <runtime dir> <gateway port>: point the recipe runner
# and the commands it starts at an authenticated sandbox's automation profile.
# They read the credential from that home; no caller handles it.
sandbox_select_auth_profile() {
  sandbox_auth_recorded "$1" || return 0
  export FARMSLOT_HOME="$(cat "$1/isolated-home")"
  export FARMSLOT_GATEWAY_PROFILE=proof
  export FARMSLOT_GATEWAY="ws://127.0.0.1:$2" GW_URL="ws://127.0.0.1:$2"
}

# Agent sandboxes run without file watchers; FARMSLOT_DEV_WATCH=1 opts into hot reload.
sandbox_dev_watch_mode() {
  if [[ "${FARMSLOT_DEV_WATCH:-0}" == 1 ]]; then echo watch; else echo no-watch; fi
}

# Identity of the source a checkout's stack serves: HEAD plus uncommitted tracked
# and untracked changes (launchers included). A no-watch stack keeps serving the
# code it started with, so any change here means the running stack is stale.
sandbox_source_fingerprint() {
  {
    git -C "$1" rev-parse HEAD 2>/dev/null || true
    git -C "$1" diff HEAD --binary 2>/dev/null || true
    (cd "$1" && git ls-files --others --exclude-standard -z 2>/dev/null |
      xargs -0 git hash-object -- 2>/dev/null) || true
    git -C "$1" ls-files --others --exclude-standard 2>/dev/null || true
  } | git hash-object --stdin
}

# Pids in the process tree rooted at <pid> (empty when <pid> is empty).
sandbox_process_tree() {
  [[ "$1" =~ ^[0-9]+$ ]] || return 0
  ps -axo pid=,ppid= | awk -v root="$1" '
    { pid[NR] = $1; parent[$1] = $2 }
    END {
      keep[root] = 1
      do { grew = 0; for (i in pid) { p = pid[i]; if (!(p in keep) && (parent[p] in keep)) { keep[p] = 1; grew = 1 } } } while (grew)
      for (p in keep) print p
    }'
}

# Start time of <pid>; a recycled pid does not share it. Pinned locale and zone
# so a worker shell and the node daemon print the same value for one process.
sandbox_pid_identity() {
  [[ "$1" =~ ^[0-9]+$ ]] || return 0
  LC_ALL=C TZ=UTC0 ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//' || true
}

# Classify listeners on <port>... as "owned <pid>" or "foreign <pid>". Only
# descendants of <stack_pid>, the verified stack root, are owned; without one,
# every listener is foreign and must never be signaled.
sandbox_port_listeners() {
  local stack_pid="$1" tree port pid
  local -a filters=()
  shift
  for port in "$@"; do
    if [[ "$port" =~ ^[1-9][0-9]*$ ]]; then filters+=(-iTCP:"$port"); fi
  done
  ((${#filters[@]})) || return 0
  tree="$(sandbox_process_tree "$stack_pid")"
  { lsof -nP "${filters[@]}" -sTCP:LISTEN -t 2>/dev/null || true; } | sort -u | while read -r pid; do
    [[ -n "$pid" ]] || continue
    if grep -qx "$pid" <<<"$tree"; then echo "owned $pid"; else echo "foreign $pid"; fi
  done
}

# Mode the stack under <pid> actually runs, from its processes' argv.
sandbox_observed_dev_mode() {
  ps -axo pid=,command= | awk '
    FILENAME == ARGV[1] { keep[$1] = 1; next }
    ($1 in keep) && /tsx\/dist\/cli\.mjs watch|vite\/bin\/vite\.js *$/ { mode = "watch" }
    END { print mode ? mode : "no-watch" }' <(sandbox_process_tree "$1") -
}

# A healthy stack is reusable when it was launched for the requested mode from
# the checkout's current source. Record: "<requested> <observed> <fingerprint>".
sandbox_stack_reusable() {
  local record="$1" mode="$2" fingerprint="$3" requested observed launched
  [[ -f "$record" ]] || return 1
  read -r requested observed launched <"$record" || return 1
  [[ "$requested" == "$mode" && "$launched" == "$fingerprint" ]]
}
