#!/usr/bin/env bash
# deploy-node-drain.sh: source it. deploy-node's pre-restart node drain.
#
# Callers set DRAIN_CLI_ENTRY (the farmslot CLI bin), DRAIN_GATEWAY_URL (the gateway the
# deployed node registers with) and NODE_MACHINE_NAME. Both the drain and its cancel go to the
# gateway at DRAIN_GATEWAY_URL only: prod and dev nodes on one host share a machine name, so the
# CLI's active profile or FARMSLOT_URL could name the other instance. When no stored profile names
# DRAIN_GATEWAY_URL (the node dials macpro.local, this host logged in at 127.0.0.1 or a MagicDNS
# name), a logged-in profile on the same scheme, port and path whose host answers /health with
# the same gateway instance id is used instead, by its URL (lib/gateway-alias.cjs); the cancel
# reuses it. When DRAIN_GATEWAY_URL stands in for a remote node's loopback NODE_GATEWAY_URL and
# does not answer from here (no LAN bind) or is another gateway, that id is read on the node's own
# loopback through deploy-node's run, and a logged-in profile on any port may match it. Another
# gateway's address is never drained: without a match the deploy stops.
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
# The CLI's gateway selection for the drain and its cancel, set once by resolve_drain_target.
DRAIN_TARGET=(--url "$DRAIN_GATEWAY_URL")

drain_cli() { node "$DRAIN_CLI_ENTRY" "${DRAIN_TARGET[@]}" "$@"; }

# What the gateway a remote node dials on its own loopback answers to /health there; empty when
# the node does not dial loopback, or nothing answers 200 itself: a redirect would name the gateway
# it leads to. -q (first) keeps the node's ~/.curlrc from following one.
node_loopback_health() {
  local dialed="${NODE_GATEWAY_URL:-$DRAIN_GATEWAY_URL}" answer
  [[ "$dialed" != "$DRAIN_GATEWAY_URL" && "$dialed" =~ ^ws(s?)://([^/?#]+) ]] || return 0
  answer="$(
    run "curl -q -gsS --noproxy '*' --max-time 5 -w '%{http_code}' $(printf '%q' "http${BASH_REMATCH[1]}://${BASH_REMATCH[2]}/health")" \
      < /dev/null 2> /dev/null
  )" || return 0
  [[ "$answer" == *200 ]] || return 0
  printf '%s' "${answer%200}"
}

resolve_drain_target() {
  local kind name host identity url loopback_health
  loopback_health="$(node_loopback_health)"
  DRAIN_TARGET=(--url "$DRAIN_GATEWAY_URL")
  while IFS=$'\t' read -r kind name host identity url; do
    [[ "$kind" == exact ]] && return 0
    if [[ "$kind" == conflict ]]; then
      echo "[deploy] ERROR: not draining through $DRAIN_GATEWAY_URL: it is not the gateway $NODE_MACHINE_NAME registers with" >&2
      return 1
    fi
    if [[ "$kind" == alias && "$identity" == same ]]; then
      echo "[deploy] no usable profile names $DRAIN_GATEWAY_URL; using profile '$name' at $host, the same gateway (matching /health instance)"
      # The verified URL itself, not the profile name: the CLI takes the credential stored for
      # exactly that URL, so a profile edited mid-deploy can never move the drain or its cancel.
      DRAIN_TARGET=(--url "$url")
      return 0
    fi
  done < <(
    node "$DRAIN_CLI_ENTRY" --json gateway list < /dev/null 2> /dev/null |
      node "$(dirname "${BASH_SOURCE[0]}")/lib/gateway-alias.cjs" "$DRAIN_GATEWAY_URL" "$loopback_health"
  )
}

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
  resolve_drain_target
  echo "[deploy] draining node $NODE_MACHINE_NAME via ${DRAIN_TARGET[1]} (timeout ${1}s)..."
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
  # A member's node is a second one on that machine: the older install there is not its to migrate.
  if [[ "${MEMBER_MACHINE:-false}" != true ]]; then remove_legacy_agent_service; fi
}
