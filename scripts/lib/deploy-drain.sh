#!/usr/bin/env bash
# deploy-drain.sh: source it. deploy-node's pre-restart node drain.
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
DRAIN_HELD=false

drain_cli() { node "$DRAIN_CLI_ENTRY" --url "$DRAIN_GATEWAY_URL" "$@"; }

undrain_unless_restarted() {
  local status=$?
  if [[ "$DRAIN_HELD" == true ]]; then
    echo "[deploy] cancelling the drain on $NODE_MACHINE_NAME: the restarted service was not verified" >&2
    drain_cli node drain "$NODE_MACHINE_NAME" --cancel >&2 ||
      echo "[deploy] WARN: drain cancel failed; it expires on its own (TTL)" >&2
  fi
  return "$status"
}

drain_node_before_restart() {
  trap undrain_unless_restarted EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  echo "[deploy] draining node $NODE_MACHINE_NAME via $DRAIN_GATEWAY_URL (timeout ${1}s)..."
  drain_cli node drain "$NODE_MACHINE_NAME" --drain-timeout "$1" --reason "deploy-node.sh"
  DRAIN_HELD=true
}
