# Sourced by deploy-node.sh, never run on its own.
# drain_gateway_url <node gateway url> <target is this machine: true|false> <target ssh host>
#   The URL this machine uses to reach the gateway a node dials. Loopback in a remote node's URL
#   is that node's own host, so its host name replaces it; scheme, port and path stay.
drain_gateway_url() {
  local url="$1" target_is_local="$2" ssh_host="$3"
  if [[ "$target_is_local" != true &&
    "$url" =~ ^(wss?://)(localhost|127(\.[0-9]{1,3}){3}|\[::1\])((:[0-9]+)?(/.*)?)$ ]]; then
    url="${BASH_REMATCH[1]}${ssh_host}${BASH_REMATCH[4]}"
  fi
  printf '%s\n' "$url"
}
