#!/usr/bin/env bash
# cli-snapshot.sh: source this, then run farmslot_cli_snapshot <checkout> <farmslot-home>.
#
# Task pinning refuses a CLI that runs from a mutable development workspace
# (TASK_INSTALL_UNSUPPORTED), so a standalone install (install.sh, farmslot update)
# also needs the immutable CLI snapshot deploy-node.sh gives nodes. It runs the
# node's own refresh body from node-cli-refresh.sh in its standalone layout: the
# same lock, Yarn guard, focused install, DEPLOYED-REVISION.json marker, staged
# rename and pruning, into <home>/code/cli/<sha>, linking only
# <home>/code/bin/farmslot and farmslot-agent. The user bin is left alone.
farmslot_cli_snapshot() (
  set -euo pipefail
  local checkout="$1" home="$2" sha refresh archive=/dev/null sha256="" node_bin
  refresh=$(awk "/^  CLI_REFRESH=\\\$\\(cat << 'REFRESH'\$/ { body = 1; next } /^REFRESH\$/ { body = 0 } body" \
    "$(dirname "${BASH_SOURCE[0]}")/node-cli-refresh.sh")
  if [ -z "$refresh" ]; then
    echo "ERROR: node-cli-refresh.sh has no refresh body" >&2
    exit 1
  fi
  sha=$(git -C "$checkout" rev-parse --verify HEAD)
  if [ -n "$(git -C "$checkout" status --porcelain -- packages)" ]; then
    echo "WARNING: uncommitted changes under packages/ are not in the CLI snapshot of $sha" >&2
  fi
  if [ ! -f "$home/code/cli/$sha/DEPLOYED-REVISION.json" ]; then
    archive=$(mktemp "${TMPDIR:-/tmp}/farmslot-cli-XXXXXX")
    trap 'rm -f "$archive"' EXIT
    git -C "$checkout" archive --format=tar "$sha" > "$archive"
    sha256=$(shasum -a 256 "$archive" | cut -d' ' -f1)
  fi
  node_bin=$(command -v node)
  bash -c "$refresh" _ "$home/code/cli" "$sha" "$sha256" "$(dirname "$node_bin")" \
    "${CLI_LOCK_WAIT_SECONDS:-600}" "$home" "$home/code/bin" standalone "$home/code/bin" < "$archive"
)
