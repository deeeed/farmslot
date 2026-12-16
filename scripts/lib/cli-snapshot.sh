#!/usr/bin/env bash
# cli-snapshot.sh: source this, then run farmslot_cli_snapshot <checkout> <farmslot-home>.
#
# Task pinning refuses a CLI that runs from a mutable development workspace
# (TASK_INSTALL_UNSUPPORTED), so a standalone install also needs the immutable
# CLI snapshot that deploy-node.sh gives nodes (scripts/lib/node-cli-refresh.sh):
# the committed HEAD is archived into <home>/code/cli/<sha>, only @farmslot/cli
# and its workspace dependencies are installed, DEPLOYED-REVISION.json is written
# and the staging directory is renamed into place, so a link never points at a
# half-built snapshot. <home>/code/bin/farmslot and farmslot-agent then point at
# it; the gateway resolves that instance bin before any user bin. Older snapshots
# are kept, and the previous link target is printed for rollback.
farmslot_cli_snapshot() (
  set -euo pipefail
  local checkout="$1" home="$2" sha root snapshot partial="" sha256 link target previous
  sha=$(git -C "$checkout" rev-parse --verify HEAD)
  if [ -n "$(git -C "$checkout" status --porcelain -- packages)" ]; then
    echo "WARNING: uncommitted changes under packages/ are not in the CLI snapshot of $sha" >&2
  fi
  root="$home/code/cli"
  snapshot="$root/$sha"
  trap '[ -z "$partial" ] || rm -rf "$partial" "$partial.tar"' EXIT
  if [ ! -f "$snapshot/DEPLOYED-REVISION.json" ]; then
    mkdir -p "$root"
    partial=$(mktemp -d "$snapshot.partial.XXXXXX")
    git -C "$checkout" archive --format=tar "$sha" > "$partial.tar"
    sha256=$(shasum -a 256 "$partial.tar" | cut -d' ' -f1)
    tar -xf "$partial.tar" -C "$partial"
    rm -f "$partial.tar"
    if [ ! -f "$partial/yarn.lock" ]; then
      echo "ERROR: $sha has no yarn.lock; refusing an unpinned CLI install" >&2
      exit 1
    fi
    # Yarn 4 `workspaces focus` ignores immutable mode, so compare the lockfile it leaves.
    cp "$partial/yarn.lock" "$partial/.yarn.lock.deployed"
    (cd "$partial" && YARN_ENABLE_IMMUTABLE_INSTALLS=1 yarn workspaces focus @farmslot/cli)
    if ! cmp -s "$partial/yarn.lock" "$partial/.yarn.lock.deployed"; then
      echo "ERROR: installing the CLI snapshot changed yarn.lock; commit the yarn.lock yarn install produces" >&2
      exit 1
    fi
    rm -f "$partial/.yarn.lock.deployed"
    # Retained task tooling loads dist/ through package exports; recipe-cli builds its dependencies.
    (cd "$partial" && yarn workspace @farmslot/recipe-cli build)
    if [ -f "$partial/packages/cli/bin/build-prebuilt.mjs" ]; then
      (cd "$partial" && node packages/cli/bin/build-prebuilt.mjs "$sha")
    fi
    printf '{\n  "sha": "%s",\n  "sha256": "%s"\n}\n' "$sha" "$sha256" > "$partial/DEPLOYED-REVISION.json"
    # Without the marker, a directory here is an install that never finished.
    rm -rf "$snapshot"
    mv "$partial" "$snapshot"
    partial=""
  fi
  mkdir -p "$home/code/bin"
  for link in farmslot farmslot-agent; do
    if [ "$link" = farmslot ]; then
      target="$snapshot/packages/cli/bin/farmslot.mjs"
    else
      target="$snapshot/packages/agent-runtime/bin/farmslot-agent.mjs"
    fi
    link="$home/code/bin/$link"
    previous=$(readlink "$link" 2> /dev/null || true)
    [ "$previous" != "$target" ] || continue
    ln -s "$target" "$link.tmp.$$"
    mv -f "$link.tmp.$$" "$link"
    echo "  $link -> $target${previous:+ (was $previous)}"
  done
)
