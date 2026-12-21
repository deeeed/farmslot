# Sourced by deploy-node.sh, never run on its own. The gateway host an installed node
# already dials, so an update without [gateway-ip] keeps it: a node set up with a
# Tailscale MagicDNS name keeps that name instead of becoming <deploying-host>.local,
# which no worker gateway profile matches. Needs the deploy's `run`, REMOTE_OS,
# REMOTE_HOME, PLIST_NAME, UNIT_NAME and GATEWAY_PORT.

# The GATEWAY_URL the target's existing service definition carries, if any: the
# launchd plist on macOS, the systemd unit elsewhere (last assignment wins).
service_definition_gateway_url() {
  if [[ "$REMOTE_OS" == Darwin ]]; then
    local plist key
    plist=$(printf '%q' "$REMOTE_HOME/Library/LaunchAgents/${PLIST_NAME}.plist")
    key=EnvironmentVariables.GATEWAY_URL
    if run "test -f $plist" && run "/usr/bin/plutil -extract $key raw -o /dev/null $plist" 2>/dev/null; then
      run "/usr/bin/plutil -extract $key raw -o - $plist"
    fi
  else
    local unit
    unit=$(printf '%q' "$REMOTE_HOME/.config/systemd/user/${UNIT_NAME}.service")
    # deploy-node writes Environment=GATEWAY_URL=ws://<host>:<port> unquoted; accept a quoted one too.
    run "if test -f $unit; then sed -n -e 's/^Environment=GATEWAY_URL=//p' -e 's/^Environment=\"GATEWAY_URL=\\(.*\\)\"\$/\\1/p' $unit | tail -1; fi"
  fi
}

# The host of the installed ws://<host>:<port> gateway URL when <port> is this
# instance's gateway port; empty when there is none or it has another shape, which
# then takes the default address. Fails only when the definition cannot be read.
installed_gateway_host() {
  local url
  url=$(service_definition_gateway_url) || return 1
  [[ -n "$url" ]] || return 0
  node -e '
    const [raw, port] = process.argv.slice(1);
    if (!URL.canParse(raw)) process.exit(0);
    const url = new URL(raw);
    const plain = url.protocol === "ws:" && url.port === port && url.pathname === "/" &&
      !url.search && !url.hash && !url.username && !url.password;
    if (plain) process.stdout.write(url.hostname);
    else console.error(`[deploy] the installed node service dials no ws:// gateway on port ${port}; using the default gateway address`);
  ' "$url" "$GATEWAY_PORT"
}
