# Sourced by deploy-node.sh, never run on its own. The gateway URL an installed node
# already dials, so an update without [gateway-ip] keeps it: a node set up with a
# Tailscale MagicDNS name keeps that name instead of becoming <deploying-host>.local,
# which no worker gateway profile matches. Needs the deploy's `run`, REMOTE_OS,
# REMOTE_HOME, PLIST_NAME, UNIT_NAME and GATEWAY_PORT.
source "$(dirname "${BASH_SOURCE[0]}")/systemd-unit-env.sh"

# The GATEWAY_URL the target's existing service definition carries, if any: the
# launchd plist on macOS, the systemd unit's effective assignment elsewhere.
service_definition_gateway_url() {
  if [[ "$REMOTE_OS" == Darwin ]]; then
    local plist key
    plist=$(printf '%q' "$REMOTE_HOME/Library/LaunchAgents/${PLIST_NAME}.plist")
    key=EnvironmentVariables.GATEWAY_URL
    if run "test -f $plist" && run "/usr/bin/plutil -extract $key raw -o /dev/null $plist" 2>/dev/null; then
      run "/usr/bin/plutil -extract $key raw -o - $plist"
    fi
  else
    systemd_unit_env_value "$REMOTE_HOME/.config/systemd/user/${UNIT_NAME}.service" GATEWAY_URL
  fi
}

# The installed gateway URL, unchanged, when it is a plain ws:// or wss:// origin on
# this instance's gateway port; empty when there is none. Fails, saying why, on one this
# deploy cannot keep: switching it silently could hand the node's token to another
# endpoint. The value travels in the environment, never as argv a runtime could parse.
installed_gateway_url() {
  local url
  url=$(service_definition_gateway_url) || return 1
  [[ -n "$url" ]] || return 0
  INSTALLED_GATEWAY_URL="$url" INSTANCE_GATEWAY_PORT="$GATEWAY_PORT" node -e '
    const raw = process.env.INSTALLED_GATEWAY_URL;
    const port = process.env.INSTANCE_GATEWAY_PORT;
    const refuse = (why) => {
      console.error(`[deploy] ERROR: the installed node service dials a gateway URL this deploy cannot keep: ${why}`);
      console.error("[deploy] Pass [gateway-ip] to replace it.");
      process.exit(1);
    };
    if (!URL.canParse(raw)) refuse("it is not a URL");
    const url = new URL(raw);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") refuse(`scheme ${url.protocol} is not ws: or wss:`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      refuse("it carries credentials, a path, a query or a fragment");
    const effective = url.port || (url.protocol === "wss:" ? "443" : "80");
    if (effective !== port) refuse(`${url.protocol}//${url.hostname}:${effective} is not on this instance gateway port ${port}`);
    process.stdout.write(raw);
  '
}
