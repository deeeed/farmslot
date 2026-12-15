#!/usr/bin/env bash
# deploy-node-drain.sh: source it. deploy-node's pre-restart node drain.
#
# Callers set DRAIN_CLI_ENTRY (the farmslot CLI bin), DRAIN_GATEWAY_URL (the gateway the
# deployed node registers with) and NODE_MACHINE_NAME. Both the drain and its cancel go to
# DRAIN_GATEWAY_URL only: prod and dev nodes on one host share a machine name, so the CLI's
# active profile or FARMSLOT_URL could name the other instance.
#
# drain_node_before_restart <timeout sec>
#   Waits until nothing runs on the node. A failure or timeout exits the deploy (the CLI
#   cancels its own drain then). From here on an exit cancels the drain unless the caller set
#   DRAIN_HELD=false after verifying the restarted service, whose new process clears it.
#
# prepare_service_replacement <drain true|false> <timeout sec>
#   Drains when asked, then removes the legacy farmslot-agent service and dir. A failed drain
#   exits first, so the old service is never stopped for a deploy that will not replace it.
#   Uses deploy-node's run, REMOTE_HOME and REMOTE_OS.
DRAIN_HELD=false
# One hold id for this deploy's drain, so its cleanup never cancels a hold another operator opened.
DRAIN_HOLD_ID=""

drain_cli() { node "$DRAIN_CLI_ENTRY" --url "$DRAIN_GATEWAY_URL" "$@"; }

# No `local` here: bash 5.3 runs this EXIT trap without a function scope after an errexit inside
# a local deploy's `run` (eval), where `local` itself fails and the cancel never ran.
undrain_unless_restarted() {
  DRAIN_EXIT_STATUS=$?
  if [[ "$DRAIN_HELD" == true ]]; then
    echo "[deploy] cancelling the drain on $NODE_MACHINE_NAME: the restarted service was not verified" >&2
    drain_cli node drain "$NODE_MACHINE_NAME" --cancel --hold-id "$DRAIN_HOLD_ID" >&2 ||
      echo "[deploy] WARN: drain cancel failed; it expires on its own (TTL)" >&2
  fi
  return "$DRAIN_EXIT_STATUS"
}

drain_node_before_restart() {
  trap undrain_unless_restarted EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  DRAIN_HOLD_ID="$(
    { uuidgen 2>/dev/null || node -e 'console.log(require("node:crypto").randomUUID())'; } |
      tr '[:upper:]' '[:lower:]'
  )"
  echo "[deploy] draining node $NODE_MACHINE_NAME via $DRAIN_GATEWAY_URL (timeout ${1}s)..."
  drain_cli node drain "$NODE_MACHINE_NAME" --drain-timeout "$1" --reason "deploy-node.sh" \
    --hold-id "$DRAIN_HOLD_ID"
  DRAIN_HELD=true
}

remove_legacy_agent_service() {
  local old_dir="$REMOTE_HOME/farmslot-agent"
  run "test -d $old_dir 2>/dev/null" || return 0
  echo "[deploy] migrating: removing old farmslot-agent service..."
  if [[ "$REMOTE_OS" == "Darwin" ]]; then
    local old_plist="Library/LaunchAgents/com.farmslot.agent.plist"
    run "launchctl unload ~/$old_plist 2>/dev/null || true"
    run "rm -f ~/$old_plist"
  elif [[ "$REMOTE_OS" == "Linux" ]]; then
    run "systemctl --user stop farmslot-agent 2>/dev/null || true"
    run "systemctl --user disable farmslot-agent 2>/dev/null || true"
    run "rm -f ~/.config/systemd/user/farmslot-agent.service"
    run "systemctl --user daemon-reload 2>/dev/null || true"
  fi
  run "rm -rf $old_dir"
  echo "[deploy] migration complete."
}

prepare_service_replacement() {
  if [[ "$1" == true ]]; then drain_node_before_restart "$2"; fi
  remove_legacy_agent_service
}
