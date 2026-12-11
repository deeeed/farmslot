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

# Classify listeners on <port>... as "owned <pid>" or "foreign <pid>". A listener
# is owned when it descends from the recorded stack <pid> or runs from inside the
# slot <repo> (an orphan of an earlier stack); anything else is not ours to stop.
sandbox_port_listeners() {
  local stack_pid="$1" repo tree port pid cwd
  local -a filters=()
  repo="$(cd "$2" && pwd -P)"
  shift 2
  for port in "$@"; do
    if [[ "$port" =~ ^[1-9][0-9]*$ ]]; then filters+=(-iTCP:"$port"); fi
  done
  ((${#filters[@]})) || return 0
  tree="$(sandbox_process_tree "$stack_pid")"
  { lsof -nP "${filters[@]}" -sTCP:LISTEN -t 2>/dev/null || true; } | sort -u | while read -r pid; do
    [[ -n "$pid" ]] || continue
    cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)"
    if grep -qx "$pid" <<<"$tree" || [[ "$cwd" == "$repo" || "$cwd" == "$repo"/* ]]; then
      echo "owned $pid"
    else
      echo "foreign $pid"
    fi
  done
}

# Mode the stack under <pid> actually runs, from its processes' argv.
sandbox_observed_dev_mode() {
  ps -axo pid=,ppid=,command= | awk -v root="$1" '
    { pid[NR] = $1; parent[$1] = $2; $1 = $2 = ""; command[pid[NR]] = $0 }
    END {
      keep[root] = 1
      do { grew = 0; for (i in pid) { p = pid[i]; if (!(p in keep) && (parent[p] in keep)) { keep[p] = 1; grew = 1 } } } while (grew)
      mode = "no-watch"
      for (p in keep) if (command[p] ~ /tsx\/dist\/cli\.mjs watch|vite\/bin\/vite\.js *$/) mode = "watch"
      print mode
    }'
}

# A healthy stack is reusable when it was launched for the requested mode from
# the checkout's current source. Record: "<requested> <observed> <fingerprint>".
sandbox_stack_reusable() {
  local record="$1" mode="$2" fingerprint="$3" requested observed launched
  [[ -f "$record" ]] || return 1
  read -r requested observed launched <"$record" || return 1
  [[ "$requested" == "$mode" && "$launched" == "$fingerprint" ]]
}
