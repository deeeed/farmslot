#!/usr/bin/env bash
# deploy-node-drain-url.test.sh: the gateway URL a deploy drains through. A remote node's loopback
# URL becomes that machine's host name; every other URL stays as the node dials it.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$REPO_ROOT/scripts/lib/drain-gateway-url.sh"

expect() {
  local want="$1" got
  shift
  got="$(drain_gateway_url "$@")"
  if [[ "$got" != "$want" ]]; then
    echo "[deploy-node-drain-url] FAIL: $* gave $got, want $want" >&2
    exit 1
  fi
}

# A remote target: loopback names the target.
expect ws://box1.local:7777 ws://127.0.0.1:7777 false box1.local
expect ws://box1.local:7777 ws://localhost:7777 false box1.local
expect ws://box1.local:7777 'ws://[::1]:7777' false box1.local
expect wss://box1.local:8443 wss://127.0.0.1:8443 false box1.local
expect ws://box1.local ws://localhost false box1.local
# This machine: its own loopback is right.
expect ws://127.0.0.1:7777 ws://127.0.0.1:7777 true box1.local
expect 'ws://[::1]:7777' 'ws://[::1]:7777' true box1.local
# Any other host is left alone, one that only starts like loopback included.
expect ws://hub.local:7777 ws://hub.local:7777 false box1.local
expect ws://192.168.50.11:7777 ws://192.168.50.11:7777 false box1.local
expect wss://localhost.example.org:443 wss://localhost.example.org:443 false box1.local
expect ws://127.0.0.1.example.org:7777 ws://127.0.0.1.example.org:7777 false box1.local

# The deploy itself drains through it: a dry run prints the URL.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/deploy-node-drain-url-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
drained_via() {
  HOME="$WORK/home" FARMSLOT_HOME="$WORK/farm" FARMSLOT_POOL_DIR="$WORK/pool" \
    FARMSLOT_PROJECTS_DIR="$WORK/projects" \
    bash "$REPO_ROOT/scripts/deploy-node.sh" "$1" "$2" --drain --dry-run |
    sed -n 's/^drain node .* via \([^ ]*\) timeout=.*/\1/p'
}
mkdir -p "$WORK/home"
remote="$(drained_via drain-url-fixture 127.0.0.1)"
[[ "$remote" =~ ^ws://drain-url-fixture\.local:[0-9]+$ ]] || {
  echo "[deploy-node-drain-url] FAIL: remote deploy drains via '$remote'" >&2
  exit 1
}
local_url="$(drained_via "$(hostname -s)" 127.0.0.1)"
[[ "$local_url" =~ ^ws://127\.0\.0\.1:[0-9]+$ ]] || {
  echo "[deploy-node-drain-url] FAIL: local deploy drains via '$local_url'" >&2
  exit 1
}
echo "[deploy-node-drain-url] PASS"
