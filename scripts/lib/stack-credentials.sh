#!/usr/bin/env bash
# A newly selected stack loads auth and bind policy from its own files.
# Credential keys match packages/agent-runtime/src/native/worker-launch.ts.
clear_inherited_gateway_credentials() {
  unset FARMSLOT_NODE_TOKEN FARMSLOT_GATEWAY_TOKEN FARMSLOT_GATEWAY_PASSWORD
  unset GATEWAY_HOST FARMSLOT_GATEWAY_AUTH_MODE
  # Proxy trust is a property of the exposed parent gateway, not of a fresh stack.
  unset FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS
  unset FARMSLOT_UI_HOST FARMSLOT_UI_ALLOWED_HOSTS
}

# The caller selects this sandbox home. FarmPaths resolves its remaining roots.
pin_sandbox_home() {
  if [ -n "${FARMSLOT_SANDBOX_HOME:-}" ]; then
    export FARMSLOT_HOME="$FARMSLOT_SANDBOX_HOME"
    # The guard owns option merging for shell launches and later Node reloads.
    local sandbox_node_options
    sandbox_node_options="$(NODE_OPTIONS= node "$FARMSLOT_SANDBOX_HOME_GUARD" "${NODE_OPTIONS:-}")" || return
    export NODE_OPTIONS="$sandbox_node_options"
  fi
}

# Sandbox services and their clients must never open the operator credential store.
# isolate_sandbox_home <runtime dir> [home name]
isolate_sandbox_home() {
  local home_name="${2:-home}"
  mkdir -p "$1/$home_name"
  export FARMSLOT_SANDBOX_HOME="$(cd "$1/$home_name" && pwd -P)"
  local home_guard guard_tmp
  home_guard="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sandbox-home.cjs"
  export FARMSLOT_SANDBOX_HOME_GUARD="$(cd "$1" && pwd -P)/sandbox-home.cjs"
  # Respawns use a runtime copy that survives checkout resets.
  guard_tmp="$(mktemp "$1/sandbox-home.XXXXXX")"
  cp "$home_guard" "$guard_tmp"
  mv -f "$guard_tmp" "$FARMSLOT_SANDBOX_HOME_GUARD"
  pin_sandbox_home
}

# A sandbox that serves a signed-in admin keeps its own runs, so a proof cannot change the
# operator's. The other names are every store and pool a caller's environment can point at the
# operator's farm (packages/protocol/src/node/farm-paths.ts); unset, they resolve to this
# sandbox's home or checkout.
isolate_sandbox_state() {
  unset FARMSLOT_POOL_DIR FARMSLOT_PROJECTS_DIR FARMSLOT_SOURCES_CONFIG FARMSLOT_WORKSPACE
  unset FARMSLOT_DIR FARMSLOT_NATIVE_STATE_DIR FARMSLOT_LOG_DIR FARMSLOT_EXTRA_LOG_DIRS
  unset FARMSLOT_RUN_ARCHIVE_ROOT CANARY_HOME FARMSLOT_ANALYTICS_DIR FARMSLOT_FEEDBACK_LEDGER
  unset FARMSLOT_INTELLIGENCE_AUDIT_DIR FARMSLOT_OBSERVABILITY_AGREEMENT_DIR
  unset FARMSLOT_BACKLOG_FILE FARMSLOT_BACKLOG_SPEC_DIR FARMSLOT_BACKLOG_REFINEMENT_PROMPT_DIR
  unset FARMSLOT_ROADMAP_DIR FARMSLOT_ROADMAP_REFINEMENT_PROMPT_DIR FARMSLOT_WORK_GRAPH_DIR
  unset FARMSLOT_COPILOT_DIR FARMSLOT_DISPATCH_QUEUE_FILE FARMSLOT_EVAL_SUITE_CAP_FILE
  unset FARMSLOT_RESOURCE_WATCH_STATE_FILE FARMSLOT_CAPABILITY_STORE_FILE
  unset FARMSLOT_EVAL_DATASET_STORE_DIR
  export FARMSLOT_RUNS_DIR="$FARMSLOT_HOME/runs"
}
