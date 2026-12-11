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

# Identity of the launchers a checkout runs for its stack. A checkout whose
# launchers predate FARMSLOT_DEV_WATCH ignores it; a changed identity means the
# running stack may no longer match what this checkout would launch.
sandbox_launcher_fingerprint() {
  # Older checkouts lack some launchers; their absence is part of the identity.
  { cat "$1/apps/command-center/package.json" "$1"/scripts/dev-{gateway,node,ui}.sh 2>/dev/null || true; } |
    git hash-object --stdin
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

# A healthy stack is reusable when it was launched for the requested mode by the
# checkout's current launchers. Record: "<requested> <observed> <fingerprint>".
sandbox_stack_reusable() {
  local record="$1" mode="$2" fingerprint="$3" requested observed launched
  [[ -f "$record" ]] || return 1
  read -r requested observed launched <"$record" || return 1
  [[ "$requested" == "$mode" && "$launched" == "$fingerprint" ]]
}
