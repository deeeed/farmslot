#!/usr/bin/env bash
# deploy-node.sh: a member's own machine (ADR-084), prepared by `farmslot node join`.

# Reads what the gateway assigned. A missing field stops the deploy: without a name the node would
# use its hostname, and without an owner it would open no chat.
use_member_enrollment() {
  local dir="$1" values
  values=$(node -e '
    const { readFileSync } = require("node:fs");
    const read = JSON.parse(readFileSync(process.argv[1], "utf8"));
    for (const key of ["machine", "gatewayUrl", "ownerPrincipalId"]) {
      if (typeof read[key] !== "string" || !/^\S+$/.test(read[key])) {
        console.error(`[deploy] ERROR: ${process.argv[1]} has no ${key}; run farmslot node join again`);
        process.exit(1);
      }
      console.log(read[key]);
    }
  ' "$dir/enrollment.json") || exit 1
  { read -r NODE_MACHINE_NAME; read -r MEMBER_GATEWAY_URL; read -r FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID; } <<< "$values"
  export FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID
  NATIVE_OWNER_EXPLICIT=x
  FARMSLOT_NODE_TOKEN="$(tr -d '\r\n' < "$dir/credential")"
  if [[ -z "$FARMSLOT_NODE_TOKEN" || "$FARMSLOT_NODE_TOKEN" =~ [[:space:]] ]]; then
    echo "[deploy] ERROR: $dir/credential holds no credential; run farmslot node join again" >&2
    exit 1
  fi
  NODE_TOKEN_FROM_FILE=true
  MEMBER_MACHINE=true
}

# A registered machine is reached only through its node connection, so nothing here may SSH to it.
refuse_registered_machine() {
  local pool_dir
  pool_dir=$(cd "$REPO_ROOT" && node --import tsx "$SCRIPT_DIR/lib/deploy-paths.mts" --source-pool) || exit 1
  if grep -Eqs '"registration"[[:space:]]*:' "$pool_dir/$1.json"; then
    echo "[deploy] ERROR: $1 is a member's own machine; its owner updates it there" >&2
    exit 1
  fi
}

# Stops the selected home's service and removes its definition and the credential it carries.
remove_node_service() {
  if [[ "$TARGET_IS_LOCAL" != true ]]; then
    echo '[deploy] ERROR: --remove-service works on this machine only' >&2
    exit 1
  fi
  if [[ ! -f "$TARGET_HOME/member-node/enrollment.json" ]]; then
    echo "[deploy] ERROR: $TARGET_HOME was not set up by farmslot node join; its service stays" >&2
    exit 1
  fi
  if [[ "$DRY_RUN" == true ]]; then
    echo "[deploy] would remove the node service of $TARGET_HOME"
    return 0
  fi
  if [[ "$REMOTE_OS" == Darwin ]]; then
    local plist="$REMOTE_HOME/Library/LaunchAgents/${PLIST_NAME}.plist"
    if launchctl print "gui/$REMOTE_UID/$PLIST_NAME" > /dev/null 2>&1; then
      launchctl bootout "gui/$REMOTE_UID/$PLIST_NAME"
    fi
    rm -f "$plist"
  else
    local unit="$REMOTE_HOME/.config/systemd/user/${UNIT_NAME}.service"
    if [[ -f "$unit" ]]; then
      systemctl --user disable --now "$UNIT_NAME"
      rm -f "$unit"
      systemctl --user daemon-reload
    fi
    rm -f "$TARGET_HOME/node-token.env"
  fi
  echo "[deploy] removed the node service of $TARGET_HOME"
}
