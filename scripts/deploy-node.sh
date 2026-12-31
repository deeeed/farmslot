#!/usr/bin/env bash
# deploy-node.sh — Deploy/update farmslot node to any fleet machine
# Usage: bash scripts/deploy-node.sh <machine> [gateway-ip] [--home dir | --instance dev|prod] [--dry-run] [--node-token-file path | --no-node-token] [--refresh-cli|--cli-only|--packs-only] [--sync-packs] [--allow-stale-packs] [--drain [--drain-timeout sec]] [--capture-helper-path path]
#
# Supports:
#   macOS local  (runner-local) — launchd LaunchAgent
#   macOS remote (mini)    — launchd LaunchAgent
#   Linux remote (runner-a, runner-b) — systemd user service
#
# Same command for install and update. Rsyncs code and restarts the service,
# then installs the same git revision as the machine's `farmslot` CLI (the one
# slot workers run) and verifies it reaches the gateway from a worker shell.
# When nothing listens on the instance's gateway port, the gateway check only
# warns: the CLI checks still fail the deploy.
# A local deploy leaves the CLI as is unless --refresh-cli is passed: there it
# is the operator's own CLI. --cli-only refreshes the CLI and nothing else: no
# sync, no node token and no service restart, for a machine whose node runs
# elsewhere (the dev stack's own node on the gateway machine). --packs-only syncs
# only the pool configs and pack files (project.json, setup/, scripts/, templates,
# checklists): no node bundle, deps, node token, CLI or service restart, so it is
# safe while the node has live runs. An ordinary deploy syncs projects/* only when this
# host is the gateway the node dials (or with --sync-packs): a laptop deploy to a remote
# node must not overwrite its packs with stale local copies. Whenever packs sync, every
# git pack repo under projects/ must be clean and not behind its upstream
# (--allow-stale-packs overrides). --drain runs `farmslot node drain` against the gateway
# this node registers with (its port selects the prod or dev instance) right before the
# service is replaced, after sync and dependency install, so no new run step or exec starts
# and in-flight ones finish; a drain failure or timeout (--drain-timeout, default 300s) stops
# the deploy before the service is touched, and an exit before the restarted service is
# verified cancels the drain. Running tmux workers and Chat hosts are never stopped by the drain.
# CLI_LOCK_WAIT_SECONDS (default 600) bounds the wait
# for another deploy's CLI refresh on the same machine, and
# CLI_VERIFY_TIMEOUT_SECONDS (default 120) the CLI body; each tmux client is
# separately bounded to at most five seconds.
#
# Instances: a machine can run a prod node and a dev node side by side —
# distinct install dir, service name, gateway URL, and IPC state. Default
# instance is "prod" (identical to the original single-instance behavior).
# Select the other with --instance dev or FARMSLOT_NODE_INSTANCE=dev.
# --home selects a target instance marker; layout 2 installs under <home>/code/node.
# --dry-run renders a local temporary target without building, syncing or starting services.
# --capture-helper-path selects an existing helper executable on the target (macOS).
# CAPTURE_HELPER_PATH in this shell does the same for a local deploy only: it names a path
# on this machine, so a remote deploy ignores it.
# An existing launchd capture-helper override is retained when neither is given.
# Set FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID to opt this node into native sessions
# for that gateway principal. Runner installation and login remain node-owned.
# An explicit caller value (including empty) controls enrollment;
# ordinary updates retain the target instance's installed native owner.
#
# A home that `farmslot node join` prepared (member-node/enrollment.json) is a member's own
# machine: its name, gateway address, owner and credential come from there, and nothing of this
# checkout's pool/ or projects/ is synced to it. --remove-service stops and removes the service of
# the selected home, and leaves its files; `farmslot node leave` runs it.
#
# One-time prerequisites:
#   macOS: node installed + Screen Recording permission for `node` binary
#   Linux: node installed + loginctl enable-linger (for user services without login)

set -euo pipefail

# An SSH probe must never drain a piped caller's remaining commands. Payloads
# (archives, service definitions and token checks) redirect stdin explicitly.
exec </dev/null
echo "[deploy] starting deploy-node.sh" >&2

INSTANCE="${FARMSLOT_NODE_INSTANCE:-prod}"
# The caller's own GATEWAY_PORT override, for the commands a failed verify suggests.
CALLER_GATEWAY_PORT="${GATEWAY_PORT:-}"
DEPLOY_HOME=""
DRY_RUN=false
NODE_TOKEN_FILE=""
# An explicit opt-out for a solo-mode gateway, which admits a node without a token.
NO_NODE_TOKEN=false
NODE_TOKEN_FROM_FILE=false
REFRESH_CLI=false
CLI_ONLY=false
PACKS_ONLY=false
SYNC_PACKS=false
ALLOW_STALE_PACKS=false
DRAIN=false
REMOVE_SERVICE=false
DRAIN_TIMEOUT=300
CAPTURE_HELPER_OVERRIDE=""
ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)
      DEPLOY_HOME="${2:?--home requires a directory}"
      shift 2
      ;;
    --home=*)
      DEPLOY_HOME="${1#*=}"
      [[ -n "$DEPLOY_HOME" ]] || { echo '[deploy] ERROR: --home requires a directory' >&2; exit 1; }
      shift
      ;;
    --dry-run) DRY_RUN=true; shift ;;
    --instance)
      INSTANCE="${2:?--instance requires a value (dev|prod)}"
      shift 2
      ;;
    --instance=*)
      INSTANCE="${1#--instance=}"
      shift
      ;;
    --refresh-cli)
      REFRESH_CLI=true
      shift
      ;;
    --cli-only)
      CLI_ONLY=true
      REFRESH_CLI=true
      shift
      ;;
    --no-node-token)
      NO_NODE_TOKEN=true
      shift
      ;;
    --packs-only)
      PACKS_ONLY=true
      shift
      ;;
    --sync-packs)
      SYNC_PACKS=true
      shift
      ;;
    --allow-stale-packs)
      ALLOW_STALE_PACKS=true
      shift
      ;;
    --drain)
      DRAIN=true
      shift
      ;;
    --remove-service)
      REMOVE_SERVICE=true
      shift
      ;;
    --drain-timeout)
      DRAIN_TIMEOUT="${2:?--drain-timeout requires seconds}"
      shift 2
      ;;
    --drain-timeout=*)
      DRAIN_TIMEOUT="${1#*=}"
      shift
      ;;
    --capture-helper-path)
      CAPTURE_HELPER_OVERRIDE="${2:?--capture-helper-path requires a path}"
      shift 2
      ;;
    --capture-helper-path=*)
      CAPTURE_HELPER_OVERRIDE="${1#*=}"
      [[ -n "$CAPTURE_HELPER_OVERRIDE" ]] || { echo '[deploy] ERROR: --capture-helper-path requires a path' >&2; exit 1; }
      shift
      ;;
    --node-token-file)
      NODE_TOKEN_FILE="${2:?--node-token-file requires a path}"
      shift 2
      ;;
    --node-token-file=*)
      NODE_TOKEN_FILE="${1#*=}"
      if [[ -z "$NODE_TOKEN_FILE" ]]; then
        echo "[deploy] ERROR: --node-token-file requires a path" >&2
        exit 1
      fi
      shift
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done
set -- "${ARGS[@]}"

if [[ "$PACKS_ONLY" == true && "$REFRESH_CLI" == true ]]; then
  echo '[deploy] ERROR: --packs-only cannot be combined with --cli-only or --refresh-cli' >&2
  exit 1
fi
if [[ "$SYNC_PACKS" == true && "$CLI_ONLY" == true ]]; then
  echo '[deploy] ERROR: --sync-packs cannot be combined with --cli-only, which syncs nothing' >&2
  exit 1
fi
if [[ "$NO_NODE_TOKEN" == true && ( -n "$NODE_TOKEN_FILE" || -n "${FARMSLOT_NODE_TOKEN:-}" ) ]]; then
  echo '[deploy] ERROR: --no-node-token contradicts --node-token-file or a FARMSLOT_NODE_TOKEN in the environment' >&2
  exit 1
fi
if [[ "$DRAIN" == true && ( "$PACKS_ONLY" == true || "$CLI_ONLY" == true ) ]]; then
  echo '[deploy] ERROR: --drain applies to a node service restart; --packs-only and --cli-only restart nothing' >&2
  exit 1
fi
if [[ ! "$DRAIN_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  echo "[deploy] ERROR: --drain-timeout must be a positive whole number of seconds (got '$DRAIN_TIMEOUT')" >&2
  exit 1
fi
if [[ -n "$CAPTURE_HELPER_OVERRIDE" && "$CAPTURE_HELPER_OVERRIDE" != /* ]]; then
  echo '[deploy] ERROR: --capture-helper-path must be an absolute path on the target' >&2
  exit 1
fi
if [[ -n "$CAPTURE_HELPER_OVERRIDE" && ( "$PACKS_ONLY" == true || "$CLI_ONLY" == true ) ]]; then
  echo '[deploy] ERROR: --capture-helper-path applies to the node service; --packs-only and --cli-only do not install it' >&2
  exit 1
fi
if [[ "$PACKS_ONLY" == true && -n "$NODE_TOKEN_FILE" ]]; then
  echo '[deploy] ERROR: --packs-only needs no node token; drop --node-token-file' >&2
  exit 1
fi

MACHINE="${1:?Usage: deploy-node.sh <machine> [gateway-ip] [--home dir | --instance dev|prod] [--dry-run] [--node-token-file path | --no-node-token] [--refresh-cli|--cli-only|--packs-only] [--sync-packs] [--allow-stale-packs] [--drain [--drain-timeout sec]] [--capture-helper-path path]}"
GATEWAY_IP="${2:-}"

# --instance is the legacy deployment alias. An explicit --home selects the target marker.
if [[ "$INSTANCE" != prod && "$INSTANCE" != dev ]]; then
  echo "[deploy] ERROR: --instance must be 'dev' or 'prod' (got '$INSTANCE')" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_SRC="$REPO_ROOT/services/node"
PACKAGES_DIR="$REPO_ROOT/packages"

# Only an explicit caller can replace enrollment; otherwise retain the target owner.
NATIVE_OWNER_EXPLICIT="${FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID+x}"

if [[ -n "$NODE_TOKEN_FILE" ]]; then
  if [[ ! -r "$NODE_TOKEN_FILE" ]]; then
    echo "[deploy] ERROR: node token file is not readable: $NODE_TOKEN_FILE" >&2
    exit 1
  fi
  if [[ "$(awk 'END { print NR }' "$NODE_TOKEN_FILE")" -gt 1 ]]; then
    echo "[deploy] ERROR: node token file must contain exactly one line: $NODE_TOKEN_FILE" >&2
    exit 1
  fi
  FARMSLOT_NODE_TOKEN="$(tr -d '\r\n' < "$NODE_TOKEN_FILE")"
  if [[ -z "$FARMSLOT_NODE_TOKEN" ]]; then
    echo "[deploy] ERROR: node token file is empty: $NODE_TOKEN_FILE" >&2
    exit 1
  fi
  if [[ "$FARMSLOT_NODE_TOKEN" =~ [[:space:]] ]]; then
    echo "[deploy] ERROR: node token file contains whitespace: $NODE_TOKEN_FILE" >&2
    exit 1
  fi
  NODE_TOKEN_FROM_FILE=true
fi

# --- Resolve @farmslot/* workspace packages the node depends on (transitive) ---
# services/node's declared deps today are @farmslot/protocol + @farmslot/capabilities,
# but a hardcoded bundling list bit us before: a new @farmslot workspace package
# (capabilities) went unbundled and the deployed node crashed with
# ERR_MODULE_NOT_FOUND on startup. Walk the workspace graph from services/node's
# package.json instead, so any future @farmslot/* dependency — direct or
# transitive — is picked up automatically.
resolve_farmslot_deps() (
  # A directory, because BSD mktemp randomizes only trailing Xs: with the suffix on the template,
  # two deploys on one Mac shared a single file name. The function is a subshell, so its own EXIT
  # trap removes the directory on every way out.
  dir="$(mktemp -d "${TMPDIR:-/tmp}/deploy-node-resolve-XXXXXX")" || exit 1
  trap 'rm -rf "$dir"' EXIT
  resolver="$dir/resolve.mjs"
  cat > "$resolver" <<'RESOLVER'
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , repoRoot, builder] = process.argv;
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
// The same name -> package map the dist builds use.
const { workspacePackages } = await import(pathToFileURL(builder).href);
const workspaces = workspacePackages(repoRoot);

const nodePkg = readJson(path.join(repoRoot, 'services/node/package.json'));
const queue = Object.keys(nodePkg.dependencies ?? {}).filter((name) =>
  name.startsWith('@farmslot/'),
);
const seen = new Set();
while (queue.length > 0) {
  const name = queue.shift();
  if (seen.has(name)) continue;
  const workspace = workspaces.get(name);
  if (!workspace) throw new Error(`deploy-node: unresolved workspace package ${name}`);
  seen.add(name);
  for (const dep of Object.keys(workspace.pkg.dependencies ?? {})) {
    if (dep.startsWith('@farmslot/') && !seen.has(dep)) queue.push(dep);
  }
}

// A package "ships from dist/" if it declares a build script AND its main/exports
// point into dist/ (e.g. protocol). Source-only packages (e.g. capabilities, whose
// main/exports point straight at src/*.ts) never need a build. dist/ is gitignored
// and can be missing (fresh checkout) or STALE (edited source, no rebuild) even
// though the workspace resolves fine locally via tsx path aliasing — both ship
// broken, so every dist-shipping package builds on every deploy.
for (const name of seen) {
  const { dir, pkg } = workspaces.get(name);
  const hasBuildScript = Boolean(pkg.scripts?.build);
  const mainIsDist = typeof pkg.main === 'string' && pkg.main.startsWith('dist/');
  const exportsIsDist = pkg.exports ? JSON.stringify(pkg.exports).includes('"dist/') : false;
  // Always rebuild dist-shipping packages: an EXISTING dist can be stale
  // (built before a source edit — e.g. a protocol version bump), and shipping
  // it produces exactly the node/gateway version mismatch this script exists
  // to prevent. Builds are incremental, so the always-build cost is seconds.
  const needsBuild = hasBuildScript && (mainIsDist || exportsIsDist);
  process.stdout.write(`${name}\t${path.basename(dir)}\t${needsBuild ? '1' : '0'}\n`);
}
RESOLVER
  node "$resolver" "$REPO_ROOT" "$SCRIPT_DIR/build-dist-atomic.mjs"
)

build_node_dependencies() {
  FARMSLOT_DEPS="$(resolve_farmslot_deps)"
  echo "[deploy] workspace packages to bundle: $(echo "$FARMSLOT_DEPS" | cut -f1 | tr '\n' ' ')"

  # --- Build every @farmslot/* dep that ships from dist/ ---
  # A missing dist/ crashes the node at startup (ERR_MODULE_NOT_FOUND); a STALE
  # dist/ is worse — it deploys cleanly and then mismatches the gateway at
  # runtime (e.g. a protocol version bump built nowhere). Builds are incremental,
  # so always building is cheap; fail loudly if one cannot build. Each dist/ is
  # switched into place atomically (scripts/build-dist-atomic.mjs), so whatever
  # imports these packages from this checkout never sees a missing dist/
  # mid-build. The node itself runs from services/node/dist, built the same way.
  # --cli-only deploys no node bundle: it builds only the protocol dist the CLI
  # stage reads, and only when that is missing.
  BUILD_PACKAGES=()
  BUILD_DIRS=()
  while IFS=$'\t' read -r pkg_name pkg_dir needs_build; do
    [[ -z "$pkg_name" || "$needs_build" != "1" ]] && continue
    if [[ "$CLI_ONLY" == true ]]; then
      [[ "$pkg_name" == @farmslot/protocol && ! -f "$PACKAGES_DIR/$pkg_dir/dist/node/slot-by-repo.js" ]] || continue
    fi
    BUILD_PACKAGES+=("$pkg_name")
    BUILD_DIRS+=("$pkg_dir")
  done <<< "$FARMSLOT_DEPS"
  [[ "$CLI_ONLY" == true ]] || BUILD_PACKAGES+=(@farmslot/node)
  if (( ${#BUILD_PACKAGES[@]} > 0 )); then
    echo "[deploy] building ${BUILD_PACKAGES[*]} (ships from dist/)..."
    if ! node "$SCRIPT_DIR/build-dist-atomic.mjs" "$REPO_ROOT" "${BUILD_PACKAGES[@]}" < /dev/null; then
      echo "[deploy] ERROR: failed to build ${BUILD_PACKAGES[*]} — refusing to deploy a missing or stale dist" >&2
      exit 1
    fi
    for pkg_dir in "${BUILD_DIRS[@]}"; do
      if [[ ! -d "$PACKAGES_DIR/$pkg_dir/dist" ]]; then
        echo "[deploy] ERROR: packages/$pkg_dir build reported success but dist/ is still missing — refusing to deploy" >&2
        exit 1
      fi
    done
    if [[ "$CLI_ONLY" != true && ! -f "$NODE_SRC/dist/index.js" ]]; then
      echo "[deploy] ERROR: services/node build reported success but dist/index.js is missing — refusing to deploy" >&2
      exit 1
    fi
  fi
}

# Pool configs needed by lib/slot-common.sh (load_slot_vars).
sync_pool_files() {
  echo "[deploy] syncing pool configs..."
  run "mkdir -p $(printf '%q' "$TARGET_POOL_DIR")"
  # Release checkouts stage the gateway pool through symlinks. Copy their contents,
  # never links that could resolve into a stale checkout on the execution node.
  rsync -aL "$FARMSLOT_POOL_DIR/" "${RSYNC_PREFIX}$TARGET_POOL_DIR/"
}

# Project dirs referenced by hooks via {{farmslot_dir}}/projects/<name>/
# Syncs project.json, task templates and hook helper dirs used through {{farmslot_dir}}.
sync_project_files() {
  echo "[deploy] syncing project configs and hook scripts..."
  for proj_dir in "$FARMSLOT_PROJECTS_DIR"/*/; do
    proj_name=$(basename "$proj_dir")
    # project.json
    [[ -f "$proj_dir/project.json" ]] && {
      run "mkdir -p $(printf '%q' "$TARGET_PROJECTS_DIR/$proj_name")"
      rsync -a "$proj_dir/project.json" "${RSYNC_PREFIX}$TARGET_PROJECTS_DIR/$proj_name/project.json"
    }
    # setup/ dir
    [[ -d "$proj_dir/setup" ]] && {
      run "mkdir -p $(printf '%q' "$TARGET_PROJECTS_DIR/$proj_name/setup")"
      rsync -a "$proj_dir/setup/" "${RSYNC_PREFIX}$TARGET_PROJECTS_DIR/$proj_name/setup/"
    }
    # scripts/ dir
    [[ -d "$proj_dir/scripts" ]] && {
      run "mkdir -p $(printf '%q' "$TARGET_PROJECTS_DIR/$proj_name/scripts")"
      rsync -a "$proj_dir/scripts/" "${RSYNC_PREFIX}$TARGET_PROJECTS_DIR/$proj_name/scripts/"
    }
    # Mirror both task-template layouts, including removals from the source.
    for template_dir in templates checklists; do
      [[ -d "$proj_dir/$template_dir" ]] || continue
      run "mkdir -p $(printf '%q' "$TARGET_PROJECTS_DIR/$proj_name/$template_dir")"
      rsync -a --delete "${proj_dir}${template_dir}/" "${RSYNC_PREFIX}$TARGET_PROJECTS_DIR/$proj_name/$template_dir/"
    done
    echo "  → $proj_name"
  done
}

# Pool configs and pack files (project.json, hook scripts, task templates) that
# hooks read on the node. --packs-only runs this alone: no restart, safe with live runs.
sync_pack_files() {
  # A member's machine keeps the one pool file it was given, and never the farm's own files.
  if [[ "$MEMBER_MACHINE" == true ]]; then return 0; fi
  sync_pool_files
  if [[ "$SYNC_PROJECTS" == true ]]; then
    sync_project_files
  else
    echo "[deploy] skipping projects/* sync: $NODE_GATEWAY_URL is not this host's gateway (pass --sync-packs to sync them)"
  fi
}

# This machine's own Tailscale MagicDNS name, empty without a running Tailscale.
own_tailscale_name() {
  local binary
  for binary in tailscale /opt/homebrew/bin/tailscale /usr/local/bin/tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
    command -v "$binary" > /dev/null 2>&1 || continue
    "$binary" status --json --peers=false 2> /dev/null | node -e '
      let input = "";
      process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
        let status = {};
        // No JSON means no running Tailscale: there is no name to report.
        try { status = JSON.parse(input); } catch {}
        const name = status.BackendState === "Running" ? status.Self?.DNSName : "";
        process.stdout.write(String(name ?? "").replace(/\.$/, ""));
      });
    ' || true
    return 0
  done
}

# True when the gateway URL the node dials names this host (its host names, interface addresses
# or own Tailscale name, or loopback on a local target): then the local projects/ is the gateway's
# own pack set. Loopback on a remote target names that node's own gateway. Neither the addresses a
# name resolves to nor /health prove it: a laptop can hold the gateway's private address, and
# through an SSH tunnel it reaches the gateway on its own loopback.
gateway_is_this_host() {
  node - "$NODE_GATEWAY_URL" "$TARGET_IS_LOCAL" "$(scutil --get LocalHostName 2>/dev/null || true)" "$(own_tailscale_name)" <<'GWHOST'
const os = require('node:os');
const [url, isLocal, localHostName, tailscaleName] = process.argv.slice(2);
let host;
try { host = new URL(url).hostname.replace(/^\[|\]$|\.$/g, '').toLowerCase(); } catch { process.exit(1); }
const fqdn = os.hostname().toLowerCase();
const loopback = host === 'localhost' || host === '::1' || host.startsWith('127.');
if (loopback) process.exit(isLocal === 'true' ? 0 : 1);
const names = new Set([fqdn, fqdn.split('.')[0], `${fqdn.split('.')[0]}.local`]);
if (localHostName) names.add(`${localHostName.toLowerCase()}.local`);
if (tailscaleName) names.add(tailscaleName.toLowerCase());
const addresses = Object.values(os.networkInterfaces()).flat()
  .filter((entry) => !entry.internal).map((entry) => entry.address.toLowerCase());
process.exit(names.has(host) || addresses.includes(host) ? 0 : 1);
GWHOST
}

# Refuse a dirty or behind-upstream git pack repo under projects/ before anything syncs.
check_pack_repos() {
  local stale=() proj_dir proj_name status branch remote upstream behind
  for proj_dir in "$FARMSLOT_PROJECTS_DIR"/*/; do
    [[ -e "$proj_dir.git" ]] || continue
    proj_name=$(basename "$proj_dir")
    if ! status=$(git -C "$proj_dir" status --porcelain --untracked-files=all 2>&1); then
      stale+=("$proj_name: git status failed: ${status%%$'\n'*}")
      continue
    fi
    if [[ -n "$status" ]]; then
      stale+=("$proj_name: uncommitted changes")
      continue
    fi
    branch=$(git -C "$proj_dir" symbolic-ref --quiet --short HEAD 2>/dev/null) || branch=""
    if [[ -z "$branch" ]] || ! remote=$(git -C "$proj_dir" config --get "branch.$branch.remote"); then
      echo "[deploy] WARN: pack repo $proj_name has no upstream; cannot check it is current" >&2
      continue
    fi
    if ! GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes -o ConnectTimeout=10' \
      git -C "$proj_dir" fetch --quiet "$remote" >/dev/null 2>&1; then
      stale+=("$proj_name: could not fetch $remote to check $branch is current")
    elif ! upstream=$(git -C "$proj_dir" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null); then
      stale+=("$proj_name: upstream of $branch does not resolve after fetching $remote")
    elif ! behind=$(git -C "$proj_dir" rev-list --count 'HEAD..@{u}' 2>/dev/null); then
      stale+=("$proj_name: cannot compare with $upstream")
    elif [[ "$behind" != 0 ]]; then
      stale+=("$proj_name: $behind commit(s) behind $upstream")
    fi
  done
  [[ ${#stale[@]} -gt 0 ]] || return 0
  printf '[deploy] stale pack repo %s\n' "${stale[@]}" >&2
  if [[ "$ALLOW_STALE_PACKS" == true ]]; then
    echo '[deploy] WARN: syncing stale pack repos because --allow-stale-packs was passed' >&2
    return 0
  fi
  echo '[deploy] ERROR: refusing to sync stale pack repos; commit/pull them, or pass --allow-stale-packs' >&2
  exit 1
}

# --- Detect local vs remote ---
LOCAL_HOSTNAME=$(hostname -s)
IS_LOCAL=false
# Whether the target is this machine, whatever --dry-run does with the commands below.
TARGET_IS_LOCAL=false
if [[ "$MACHINE" == "$LOCAL_HOSTNAME" ]]; then TARGET_IS_LOCAL=true; fi
if [[ "$MACHINE" == "$LOCAL_HOSTNAME" || "$DRY_RUN" == true ]]; then
  IS_LOCAL=true
  run() { eval "$@"; }
  RSYNC_PREFIX=""
else
  source "$SCRIPT_DIR/lib/node-member-machine.sh"
  refuse_registered_machine "$MACHINE"
  # ConnectTimeout: without it macOS ssh can fail outright on a host name whose
  # first address is a link-local IPv6 one instead of trying the next (F56).
  run() { ssh -o ConnectTimeout=10 "$MACHINE.local" "$@"; }
  RSYNC_PREFIX="$MACHINE.local:"
  export RSYNC_RSH="ssh -o ConnectTimeout=10"
fi

# A node token is bound to one machine: a remote target never takes the one in this
# shell's environment. Without --node-token-file an update keeps the token the target
# already uses (looked up below) and refuses a target that has none.
if [[ "$IS_LOCAL" != true && "$NODE_TOKEN_FROM_FILE" != true && -n "${FARMSLOT_NODE_TOKEN:-}" ]]; then
  echo "[deploy] ignoring FARMSLOT_NODE_TOKEN from this shell for remote $MACHINE; pass --node-token-file to replace its token" >&2
fi
if [[ "$IS_LOCAL" != true && "$NODE_TOKEN_FROM_FILE" != true ]]; then unset FARMSLOT_NODE_TOKEN; fi

# A helper path from this shell's environment names a file on this machine. Written into a
# remote service it would replace that machine's own helper without anyone asking for it.
if [[ -z "$CAPTURE_HELPER_OVERRIDE" && -n "${CAPTURE_HELPER_PATH:-}" ]]; then
  if [[ "$TARGET_IS_LOCAL" == true ]]; then
    CAPTURE_HELPER_OVERRIDE="$CAPTURE_HELPER_PATH"
    echo "[deploy] using CAPTURE_HELPER_PATH from this shell: $CAPTURE_HELPER_OVERRIDE" >&2
  else
    echo "[deploy] ignoring CAPTURE_HELPER_PATH from this shell for remote $MACHINE; pass --capture-helper-path to set its helper" >&2
  fi
fi

# --- Detect OS ---
# Never print the failing command or its arguments. They can contain credentials.
trap 'echo "[deploy] ERROR: target=${MACHINE:-unset} line=$LINENO status=$?" >&2' ERR
echo "[deploy] probing target=$MACHINE instance=$INSTANCE local=$IS_LOCAL" >&2
REMOTE_OS=$(run uname -s)
if [[ -n "$CAPTURE_HELPER_OVERRIDE" && "$REMOTE_OS" != Darwin ]]; then
  echo "[deploy] WARNING: capture-helper runs on macOS only; ignoring its path for $MACHINE ($REMOTE_OS)" >&2
fi

# --- Resolve paths ---
REMOTE_HOME=$(run 'echo $HOME')
if [[ -z "$DEPLOY_HOME" ]]; then
  if [[ "$INSTANCE" == dev ]]; then DEPLOY_HOME="$REMOTE_HOME/.farmslot-dev"; else DEPLOY_HOME="$REMOTE_HOME/.farmslot"; fi
fi
case "$DEPLOY_HOME" in
  '~') DEPLOY_HOME="$REMOTE_HOME" ;;
  '~/'*) DEPLOY_HOME="$REMOTE_HOME/${DEPLOY_HOME#'~/'}" ;;
esac
[[ "$DEPLOY_HOME" == /* ]] || { echo '[deploy] ERROR: --home must be absolute or start with ~/' >&2; exit 1; }
REMOTE_UID=$(run 'id -u')
trap - ERR

# MACHINE_NAME must stay the bare physical machine name, NOT suffixed by
# instance: the gateway's "local node" detection matches it against its own
# os.hostname(), and pool slot ownership keys off that same real machine
# name. Dev and prod nodes talk to separate gateways (different
# GATEWAY_PORT), so identical machine names across instances don't collide —
# each is still "local" to its own gateway. (A "-dev" suffix here previously
# made the dev node register as a remote node to its gateway and left its
# pool slots unmanaged — confirmed live.)
NODE_MACHINE_NAME="${MACHINE}"

# The IPC socket the node's screen-control server binds defaults (in
# services/node/src) to a path keyed only by uid, so two instances on the
# same box would collide on the same socket file without this.
marker_path=$(printf '%q' "$DEPLOY_HOME/config/instance.json")
TARGET_MARKER=$(run "if test -f $marker_path; then cat $marker_path; fi")
# Node resolves the preload from the working directory, even with an absolute script path.
DEPLOY_PATH_VALUES=$(
  cd "$REPO_ROOT" &&
    node --import tsx "$SCRIPT_DIR/lib/deploy-paths.mts" "$DEPLOY_HOME" "$REMOTE_HOME" "$REMOTE_UID" "${GATEWAY_PORT:-}" <<< "$TARGET_MARKER"
)
eval "$DEPLOY_PATH_VALUES"
export FARMSLOT_POOL_DIR="$SOURCE_POOL_DIR" FARMSLOT_PROJECTS_DIR="$SOURCE_PROJECTS_DIR" FARMSLOT_HOME="$SOURCE_HOME"

if [[ "$REMOVE_SERVICE" == true ]]; then
  source "$SCRIPT_DIR/lib/node-member-machine.sh"
  remove_node_service
  exit 0
fi
MEMBER_MACHINE=false
if [[ "$TARGET_IS_LOCAL" == true && -f "$TARGET_HOME/member-node/enrollment.json" ]]; then
  source "$SCRIPT_DIR/lib/node-member-machine.sh"
  use_member_enrollment "$TARGET_HOME/member-node"
fi

if [[ "$DRY_RUN" == true && -z "$GATEWAY_IP" ]]; then GATEWAY_IP=127.0.0.1; fi
# The URL the node dials, and so the GW_URL its workers get from the gateway. An update
# without [gateway-ip] keeps the one the installed node already dials.
NODE_GATEWAY_URL="${MEMBER_GATEWAY_URL:-}"
if [[ -z "$NODE_GATEWAY_URL" && -z "$GATEWAY_IP" && "$PACKS_ONLY" != true ]]; then
  source "$SCRIPT_DIR/lib/node-gateway-url.sh"
  if ! NODE_GATEWAY_URL=$(installed_gateway_url); then
    echo "[deploy] ERROR: kept no gateway URL for $MACHINE; see above" >&2
    exit 1
  fi
  if [[ -n "$NODE_GATEWAY_URL" ]]; then
    echo "[deploy] keeping the gateway URL the installed node service dials (pass [gateway-ip] to change it)"
  fi
fi
if [[ -z "$NODE_GATEWAY_URL" && -z "$GATEWAY_IP" ]]; then
  if [[ "$IS_LOCAL" == true ]]; then
    GATEWAY_IP="127.0.0.1"
  else
    # Use the gateway machine's mDNS hostname (e.g. runner.local) so the
    # baked URL survives DHCP lease changes. Override with GATEWAY_IP=<addr>.
    LOCAL_HOST=$(scutil --get LocalHostName 2>/dev/null || echo "")
    if [[ -n "$LOCAL_HOST" ]]; then
      GATEWAY_IP="${LOCAL_HOST}.local"
    else
      GATEWAY_IP=$(ipconfig getifaddr en0 2>/dev/null || echo "192.168.50.11")
    fi
  fi
fi
if [[ -z "$NODE_GATEWAY_URL" ]]; then NODE_GATEWAY_URL="ws://${GATEWAY_IP}:${GATEWAY_PORT}"; fi
# --drain talks to the gateway this node registers with, at the address the node dials, never
# the CLI's active profile or FARMSLOT_URL: prod and dev nodes share a machine name and differ
# only by gateway port, and a LAN-bound gateway may not listen on localhost at all.
# On a remote target, loopback in that URL is the target's own: from here it is $MACHINE.local.
source "$SCRIPT_DIR/lib/drain-gateway-url.sh"
DRAIN_GATEWAY_URL=$(drain_gateway_url "$NODE_GATEWAY_URL" "$TARGET_IS_LOCAL" "$MACHINE.local")
echo "[deploy] target=$MACHINE instance=$INSTANCE os=$REMOTE_OS gateway=$NODE_GATEWAY_URL dir=$REMOTE_DIR"

SYNC_PROJECTS=false
if [[ "$MEMBER_MACHINE" != true ]] && { [[ "$PACKS_ONLY" == true || "$SYNC_PACKS" == true ]] || gateway_is_this_host; }; then SYNC_PROJECTS=true; fi
if [[ "$SYNC_PROJECTS" == true && "$CLI_ONLY" != true && "$DRY_RUN" != true ]]; then check_pack_repos; fi

# Pack files only: the running node and its install are left as they are.
if [[ "$PACKS_ONLY" == true ]]; then
  if [[ "$DRY_RUN" == true ]]; then
    printf '%s\n' "$DEPLOY_PATH_VALUES"
    printf 'sync pool %q -> %q\nsync projects %q -> %q\n' "$FARMSLOT_POOL_DIR" "$TARGET_POOL_DIR" "$FARMSLOT_PROJECTS_DIR" "$TARGET_PROJECTS_DIR"
    exit 0
  fi
  sync_pack_files
  echo "[deploy] pack files synced; node service left running."
  exit 0
fi

NODE_DETECT='
source ~/.zshrc 2>/dev/null || true
source ~/.bashrc 2>/dev/null || true
if command -v asdf >/dev/null 2>&1; then
  candidate=$(asdf which node 2>/dev/null || true)
  if [[ -n "$candidate" && -x "$candidate" ]]; then echo "$candidate"; exit 0; fi
fi
candidate=$(command -v node 2>/dev/null || true)
if [[ -n "$candidate" && -x "$candidate" ]]; then echo "$candidate"; exit 0; fi
candidate=$(awk '"'"'/<key>ProgramArguments/{in_args=1; next} in_args && /<string>.*node<\/string>/{gsub(/^[[:space:]]*<string>|<\/string>[[:space:]]*$/, "", $0); print; exit}'"'"' "$HOME/Library/LaunchAgents/com.farmslot.node.plist" 2>/dev/null || true)
if [[ -n "$candidate" && -x "$candidate" ]]; then echo "$candidate"; exit 0; fi
candidate=$(find "$HOME/.asdf/installs/nodejs" -path "*/bin/node" -type f 2>/dev/null | awk -F/ '"'"'
function version_key(path,   version,n,i,parts,key) {
  version = $(NF - 2)
  n = split(version, parts, /[^0-9]+/)
  key = ""
  for (i = 1; i <= n; i += 1) {
    if (parts[i] != "") key = key sprintf("%09d.", parts[i])
  }
  return key "\t" path
}
{ print version_key($0) }
'"'"' | sort | tail -1 | cut -f2-)
if [[ -n "$candidate" && -x "$candidate" ]]; then echo "$candidate"; exit 0; fi
exit 1
'
if [[ "$DRY_RUN" == true ]]; then
  NODE_PATH="$(command -v node)"
elif [[ -n "${FARMSLOT_NODE_PATH:-}" ]]; then
  NODE_PATH="$FARMSLOT_NODE_PATH"
elif [[ "$IS_LOCAL" == true ]]; then
  NODE_PATH=$(zsh -c "$NODE_DETECT")
else
  NODE_PATH=$(run "$NODE_DETECT")
fi
if ! run "test -x '$NODE_PATH'"; then
  echo "[deploy] ERROR: node path is not executable on $MACHINE: $NODE_PATH" >&2
  exit 1
fi
NODE_DIR=$(dirname "$NODE_PATH")
echo "[deploy] node: $NODE_PATH"

if [[ "$DRY_RUN" != true ]]; then build_node_dependencies; fi

if [[ "$CLI_ONLY" == true && "$DRY_RUN" != true ]]; then

  source "$SCRIPT_DIR/lib/node-cli-refresh.sh"
  exit 0
fi

# FARMSLOT_ROOT adds an env-file search root to the node's credential lookup.
# The service runs with it unset whatever launchd/systemd (or, natively, the
# login shell) would hand down, and so does the token check below, which shares
# this invocation. Unset rather than set: the node's children inherit its env,
# and a FARMSLOT_ROOT there would repoint slot scripts and the CLI at the install dir.
# NODE_OPTIONS is unset the same way: a login profile's heap size or preload is meant for
# interactive node, not for the service or the runners it starts.
# The node runs its compiled build: plain node, no TypeScript loader.
NODE_RUN_ARGS=(/usr/bin/env -u FARMSLOT_ROOT -u NODE_OPTIONS "$NODE_PATH")
NODE_SERVICE_ARGS=("${NODE_RUN_ARGS[@]}" "$REMOTE_DIR/dist/index.js")
NODE_TOKEN_CHECK_ARGS=("${NODE_RUN_ARGS[@]}" "$REMOTE_DIR/dist/check-node-token.js")
NODE_SERVICE_PATH="$NODE_DIR:/usr/local/bin:/usr/bin:/bin"
if [[ "$REMOTE_OS" == "Darwin" ]]; then
  NODE_SERVICE_PATH="$REMOTE_DIR/node_modules/.bin:$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/usr/sbin:/bin"
fi
# Updates retain the target instance's native enrollment unless explicitly overridden.
# An explicit empty value still disables native execution. Read only this public field.
if [[ "$DRY_RUN" != true && "$NATIVE_OWNER_EXPLICIT" != x ]]; then
  if [[ "$REMOTE_OS" == Darwin ]]; then
    native_plist="$REMOTE_HOME/Library/LaunchAgents/${PLIST_NAME}.plist"
    native_plist_quoted=$(printf '%q' "$native_plist")
    if run "test -f $native_plist_quoted"; then
      run "/usr/bin/plutil -lint $native_plist_quoted" > /dev/null
      native_key=EnvironmentVariables.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID
      if run "/usr/bin/plutil -extract $native_key raw -o /dev/null $native_plist_quoted" 2>/dev/null; then
        FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=$(run "/usr/bin/plutil -extract $native_key raw -o - $native_plist_quoted")
      fi
    fi
  elif [[ "$REMOTE_OS" == Linux ]]; then
    source "$SCRIPT_DIR/lib/systemd-unit-env.sh"
    FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=$(systemd_unit_env_value "$REMOTE_HOME/.config/systemd/user/${UNIT_NAME}.service" FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID)
  fi
fi

if [[ -n "${FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID:-}" ]]; then
  # Native CLI configuration can depend on exports in the user's login shell.
  # Load those on the execution machine, without exporting credentials to the gateway.
  NATIVE_SHELL=$(run 'printf "%s" "${SHELL:-/bin/sh}"')
  if [[ "$NATIVE_SHELL" != /* ]]; then
    echo "[deploy] ERROR: native execution requires an absolute user shell path" >&2
    exit 1
  fi
  native_exec() { python3 -c 'import shlex,sys; print("exec " + shlex.join(sys.argv[1:]))' "$@"; }
  NODE_SERVICE_ARGS=("$NATIVE_SHELL" -lc "$(native_exec "${NODE_SERVICE_ARGS[@]}")")
  NODE_TOKEN_CHECK_ARGS=("$NATIVE_SHELL" -lc "$(native_exec "${NODE_TOKEN_CHECK_ARGS[@]}")")
fi
# Always expose user-installed CLIs (~/.local/bin, ~/.npm-global/bin) such as
# farmslot and mm-harness to the node service and its hooks, not only when
# native execution is enabled.
NODE_SERVICE_PATH="$REMOTE_HOME/.local/bin:$REMOTE_HOME/.npm-global/bin:$NODE_SERVICE_PATH"
NODE_SERVICE_PATH=$(python3 -c 'import sys; print(":".join(dict.fromkeys(entry for entry in sys.argv[1].split(":") if entry)))' "$NODE_SERVICE_PATH")

# Escapes stdin as Python's html.escape(quote=True) does, without a process per
# value. The backslashes keep `&` literal under bash 5.2's patsub_replacement.
xml_escape() {
  local value
  IFS= read -r -d '' value || true
  value=${value//&/\&amp;}
  value=${value//</\&lt;}
  value=${value//>/\&gt;}
  value=${value//\"/\&quot;}
  value=${value//\'/\&#x27;}
  printf '%s\n' "$value"
}

launchd_node_arguments() {
  local argument
  for argument in "${NODE_SERVICE_ARGS[@]}"; do
    printf '        <string>%s</string>\n' "$(printf '%s' "$argument" | xml_escape)"
  done
}

systemd_node_arguments() {
  python3 -c 'import sys; print(" ".join("\"" + arg.replace("\\", "\\\\").replace("\"", "\\\"").replace("%", "%%").replace("$", "$$") + "\"" for arg in sys.argv[1:]))' "${NODE_SERVICE_ARGS[@]}"
}

# An update keeps the node token the target already uses. Rewriting the service
# definition without it strands the node: launchd keeps the loaded job until it is
# next bootstrapped, then the node fails gateway authentication with token_missing
# (macwork, Nov 22 -> Nov 24). Checked in the node's own order: a .env in or above
# the install dir first, then the existing service definition. Never printed.
source "$SCRIPT_DIR/lib/node-token.sh"
source "$SCRIPT_DIR/lib/launchd-reload.sh"
NODE_ENV_TOKEN_FILE=""
if [[ "$DRY_RUN" != true && "$NO_NODE_TOKEN" == true ]]; then
  if ! NODE_ENV_TOKEN_FILE=$(node_env_token_file); then
    echo "[deploy] ERROR: a .env the node reads on $MACHINE cannot be read; fix or remove it first" >&2
    exit 1
  fi
  if [[ -n "$NODE_ENV_TOKEN_FILE" ]]; then
    echo "[deploy] ERROR: --no-node-token, but the node reads a token from $NODE_ENV_TOKEN_FILE; remove that line first" >&2
    exit 1
  fi
fi
if [[ "$DRY_RUN" != true && -z "${FARMSLOT_NODE_TOKEN:-}" && "$NO_NODE_TOKEN" != true ]]; then
  if ! NODE_ENV_TOKEN_FILE=$(node_env_token_file); then
    echo "[deploy] ERROR: a .env the node reads on $MACHINE cannot be read; fix or remove it first" >&2
    exit 1
  fi
  if [[ -n "$NODE_ENV_TOKEN_FILE" ]]; then
    echo "[deploy] the node reads its token from $NODE_ENV_TOKEN_FILE; the service definition carries none"
  else
    FARMSLOT_NODE_TOKEN=$(service_definition_node_token)
    # The node takes a blank token for none; a token file may not hold whitespace either.
    if [[ "$FARMSLOT_NODE_TOKEN" =~ [[:space:]] ]]; then
      echo "[deploy] ERROR: the node token the existing service definition on $MACHINE carries is blank or holds whitespace; pass --node-token-file" >&2
      exit 1
    fi
    if [[ -n "$FARMSLOT_NODE_TOKEN" ]]; then
      echo "[deploy] keeping the node token the existing service definition carries"
    fi
  fi
fi
if [[ "$DRY_RUN" != true && -z "${FARMSLOT_NODE_TOKEN:-}" && -z "$NODE_ENV_TOKEN_FILE" && "$NO_NODE_TOKEN" != true ]]; then
  if [[ "$IS_LOCAL" != true ]]; then
    echo "[deploy] ERROR: remote deployment requires --node-token-file with a credential bound to $MACHINE" >&2
    echo "[deploy] None was given, and the existing service definition and .env on $MACHINE carry none." >&2
  else
    echo "[deploy] ERROR: no node token for $MACHINE: none was given and the existing service definition carries none." >&2
  fi
  echo "[deploy] A node without one fails gateway authentication (token_missing). Pass --node-token-file <private file>" >&2
  echo "[deploy] (farmdev on macwork: ~/.farmslot-automation/<machine>-node-automation.secret), or --no-node-token for a solo-mode gateway." >&2
  echo "[deploy] To refresh only the CLI, use --cli-only: it never rewrites the service definition." >&2
  exit 1
fi

# The token the service gets as FARMSLOT_NODE_TOKEN (from the plist, or the systemd unit's
# EnvironmentFile), and that the shadowed-token check compares against.
DEPLOYED_NODE_TOKEN="${FARMSLOT_NODE_TOKEN:-}"

launchd_auth_env_xml() {
  if [[ -n "$DEPLOYED_NODE_TOKEN" ]]; then
    printf '        <key>FARMSLOT_NODE_TOKEN</key>
        <string>%s</string>
' "$(printf '%s' "$DEPLOYED_NODE_TOKEN" | xml_escape)"
  fi
}

systemd_auth_env_lines() {
  if [[ -n "$DEPLOYED_NODE_TOKEN" ]]; then
    # The whole value is the path: systemd takes no quotes here, and expands only %.
    printf 'EnvironmentFile=%s\n' "$(systemd_node_token_file | sed 's/%/%%/g')"
  fi
}

# Native ownership is opt-in for either instance. The dev instance also gets
# a separate home and screen-control socket; prod retains its existing defaults.
launchd_instance_env_xml() {
  if [[ -n "${FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID:-}" ]]; then
    printf '        <key>FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID</key>
        <string>%s</string>
' "$(printf '%s' "$FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID" | xml_escape)"
  fi
  printf '        <key>FARMSLOT_HOME</key>
        <string>%s</string>
        <key>SCREEN_CONTROL_SOCKET</key>
        <string>%s</string>
' "$(printf '%s' "$TARGET_HOME" | xml_escape)" "$(printf '%s' "$SCREEN_CONTROL_SOCKET_PATH" | xml_escape)"

}

launchd_env_xml() {
  launchd_auth_env_xml
  launchd_instance_env_xml
}

systemd_path_env_line() {
  printf 'Environment="PATH=%s"' "$(printf '%s' "$NODE_SERVICE_PATH" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g')"
}

systemd_instance_env_lines() {
  if [[ -n "${FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID:-}" ]]; then
    printf 'Environment="FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=%s"
' "$(printf '%s' "$FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g')"
  fi
  printf 'Environment="FARMSLOT_HOME=%s"\nEnvironment="SCREEN_CONTROL_SOCKET=%s"\n' \
    "$(printf '%s' "$TARGET_HOME" | sed 's/\\/\\\\/g; s/"/\\"/g')" "$SCREEN_CONTROL_SOCKET_PATH"

}

# Dry-run reads only the selected marker and prints the same resolved paths and
# service invocation used below. It never builds, syncs, opens credentials or starts services.
if [[ "$DRY_RUN" == true ]]; then
  printf '%s\n' "$DEPLOY_PATH_VALUES"
  if [[ "$MEMBER_MACHINE" == true ]]; then
    printf 'member machine %q via %q: pool and projects are not synced\n' "$NODE_MACHINE_NAME" "$NODE_GATEWAY_URL"
  else
    printf 'sync pool %q -> %q\n' "$FARMSLOT_POOL_DIR" "$TARGET_POOL_DIR"
  fi
  if [[ "$SYNC_PROJECTS" == true ]]; then
    printf 'sync projects %q -> %q\n' "$FARMSLOT_PROJECTS_DIR" "$TARGET_PROJECTS_DIR"
  else
    printf 'skip projects %q (gateway is not this host; --sync-packs syncs them)\n' "$FARMSLOT_PROJECTS_DIR"
  fi
  printf 'NODE_SERVICE_PATH=%q\n' "$NODE_SERVICE_PATH"
  launchd_node_arguments
  launchd_instance_env_xml
  systemd_instance_env_lines
  if [[ "$DRAIN" == true ]]; then
    printf 'drain node %q via %q timeout=%ss before the service restart\n' "$NODE_MACHINE_NAME" "$DRAIN_GATEWAY_URL" "$DRAIN_TIMEOUT"
  fi
  exit 0
fi

LOCAL_CAPTURE_HELPER=""
if [[ "$REMOTE_OS" == "Darwin" && "${FARMSLOT_DEPLOY_LOCAL_CAPTURE_HELPER:-}" == "1" ]]; then
  LOCAL_CAPTURE_HELPER="$PACKAGES_DIR/capture-helper/native/capture-helper"
  if [[ ! -x "$LOCAL_CAPTURE_HELPER" ]]; then
    echo "[deploy] ERROR: FARMSLOT_DEPLOY_LOCAL_CAPTURE_HELPER=1 requires a built binary at $LOCAL_CAPTURE_HELPER (run: yarn workspace @farmslot/capture-helper build:native)" >&2
    exit 1
  fi
  if command -v lipo >/dev/null 2>&1; then
    remote_arch="$(run 'uname -m')"
    local_archs="$(lipo -archs "$LOCAL_CAPTURE_HELPER" 2>/dev/null || true)"
    case " $local_archs " in
      *" $remote_arch "*) ;;
      *)
        echo "[deploy] ERROR: local capture-helper ($local_archs) does not support remote arch $remote_arch" >&2
        exit 1
        ;;
    esac
  fi
fi

# --- rsync the node build ---
# dist/.build-meta.json (the commit this build holds) ships with it: the node reports it to the gateway.
echo "[deploy] syncing node build $(sed -n 's/.*"gitSha":"\([0-9a-f]\{7\}\).*/\1/p' "$NODE_SRC/dist/.build-meta.json" 2>/dev/null)..."
run "mkdir -p $(printf '%q' "$REMOTE_DIR/dist")"
rsync -a --delete "$NODE_SRC/dist/" "${RSYNC_PREFIX}$REMOTE_DIR/dist/"

# Framework scripts used by preflight/setup hooks via {{farmslot_dir}}/scripts/
echo "[deploy] syncing framework scripts..."
run "mkdir -p $(printf '%q' "$REMOTE_DIR/scripts")"
rsync -a --exclude='deploy-node.sh' "$REPO_ROOT/scripts/" "${RSYNC_PREFIX}$REMOTE_DIR/scripts/"

sync_pack_files

# Inspect an existing Darwin service plist before dependency install so a
# corrupt plist fails before mutating node_modules, and any retained symlink
# pointing into the legacy bundled @siteed/capture-helper package can be
# resolved before yarn/npm prunes it.
CAPTURE_HELPER_REMOTE="$CAPTURE_HELPER_OVERRIDE"
if [[ "$REMOTE_OS" == "Darwin" && -z "$CAPTURE_HELPER_REMOTE" && -z "$LOCAL_CAPTURE_HELPER" ]]; then
  existing_plist="$REMOTE_HOME/Library/LaunchAgents/${PLIST_NAME}.plist"
  if run "test -f $(printf '%q' "$existing_plist")"; then
    if ! run "/usr/bin/plutil -lint $(printf '%q' "$existing_plist")" >/dev/null; then
      echo "[deploy] cannot read a valid service plist: $existing_plist" >&2
      exit 1
    fi
    # A valid existing plist may omit the optional helper override.
    # Migrate hosts previously using the legacy bundled @siteed/capture-helper
    # default (directly or via symlink) to the new bundled @farmslot/capture-helper
    # path while retaining any independent CAPTURE_HELPER_PATH override.
    if existing_helper=$(run "/usr/bin/plutil -extract EnvironmentVariables.CAPTURE_HELPER_PATH raw -o - $(printf '%q' "$existing_plist")" 2>/dev/null); then
      legacy_bundled_dir="$REMOTE_DIR/node_modules/@siteed/capture-helper"
      is_legacy_bundled=false
      if [[ "$existing_helper" == "$legacy_bundled_dir" || "$existing_helper" == "$legacy_bundled_dir/"* ]]; then
        is_legacy_bundled=true
      else
        resolved_legacy=$(run "python3 -c 'import os,sys; t,l=os.path.realpath(sys.argv[1]),os.path.realpath(sys.argv[2]); print(\"legacy\" if t==l or t.startswith(l+os.sep) else \"\")' $(printf '%q' "$existing_helper") $(printf '%q' "$legacy_bundled_dir")" 2>/dev/null || true)
        if [[ "$resolved_legacy" == "legacy" ]]; then
          is_legacy_bundled=true
        fi
      fi
      if [[ "$is_legacy_bundled" != true ]]; then
        CAPTURE_HELPER_REMOTE="$existing_helper"
      fi
    fi
  fi
fi

# --- Install deps (before protocol rsync — yarn wipes unmanaged packages) ---
# Bundled capture-helper floor: @farmslot/capture-helper@^2.2.0 replaces the
# legacy 0.4.x helper with ADR-081 v2 streaming (`--protocol-version 2`),
# persistent `serve` (`serve_ndjson_v1`) and output-root limits
# (`output_roots_v1`) while keeping the single-owner parallel broker
# (`parallel_sessions_v1`), WindowServer session guard, 10s SCK discovery
# timeout, and leak-proof disconnect cleanup.
# Raising the range makes repeated installs upgrade an older deployed lockfile.
echo "[deploy] writing standalone package.json..."
standalone_package_json="$(node - "$REPO_ROOT" "$REMOTE_OS" "$FARMSLOT_DEPS" <<'PKGJSON'
const fs = require('node:fs');
const path = require('node:path');
const [root, platform, workspaces] = process.argv.slice(2);
const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
// Preserve the existing node-level pins; add missing external modules from bundled workspaces.
const dependencies = {ws: '^8.18.0', tsx: '^4.19.0', '@noble/hashes': '1.4.0'};
for (const pkg of [read('services/node/package.json'),
  ...workspaces.trim().split('\n').map((line) => read(`packages/${line.split('\t')[1]}/package.json`))]) {
  for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
    if (name.startsWith('@farmslot/')) continue;
    dependencies[name] ??= version;
  }
}
if (platform === 'Darwin') dependencies['@farmslot/capture-helper'] = '^2.2.0';
console.log(JSON.stringify({name: '@farmslot/node-standalone', version: '0.1.0',
  private: true, type: 'module', dependencies}, null, 2));
PKGJSON
)"
run "cat > $(printf '%q' "$REMOTE_DIR/package.json")" <<< "$standalone_package_json"

# yarn_has_age_gate <version>: Yarn 4.10.0 added npmMinimalAgeGate, and an older Yarn refuses to
# install with a setting it does not know. A version this cannot parse counts as older: a missing
# gate setting can only delay a fresh package, an unknown one fails every install.
yarn_has_age_gate() {
  [[ "$1" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]] || return 1
  local major=$((10#${BASH_REMATCH[1]})) minor=$((10#${BASH_REMATCH[2]})) patch=$((10#${BASH_REMATCH[3]}))
  # 4.10.0-rc.1 comes before 4.10.0.
  [[ "$major.$minor.$patch" != 4.10.0 || -z "${BASH_REMATCH[4]}" ]] || return 1
  ((major > 4 || (major == 4 && minor >= 10)))
}

echo "[deploy] installing dependencies..."
# Use yarn if available (with node-modules linker), otherwise npm
HAS_YARN=$(run "PATH=$NODE_DIR:\$PATH which yarn 2>/dev/null && echo yes || echo no")
# The install's own exit status decides: a failed install never reaches the service restart.
if [[ "$HAS_YARN" == *"yes" ]]; then
  yarn_in_dir="cd $(printf '%q' "$REMOTE_DIR") && PATH=$NODE_DIR:\$PATH yarn"
  # Replace the last deploy's settings before asking for the version: its yarnPath could name
  # another Yarn than the one that installs. A version it cannot vouch for is handled below.
  run "printf 'nodeLinker: node-modules\\n' > $(printf '%q' "$REMOTE_DIR/.yarnrc.yml")"
  yarn_version=$(run "$yarn_in_dir --version 2>/dev/null" </dev/null) || yarn_version=""
  yarn_version=$(tail -1 <<< "$yarn_version" | tr -d '\r')
  if yarn_has_age_gate "$yarn_version"; then
    # Keeps Yarn from quarantining a just-published @farmslot/capture-helper.
    run "printf 'npmMinimalAgeGate: 0\\n' >> $(printf '%q' "$REMOTE_DIR/.yarnrc.yml")"
  else
    echo "[deploy] WARNING: Yarn ${yarn_version:-(unknown version)} on $MACHINE has no known npmMinimalAgeGate support (added in 4.10.0); .yarnrc.yml leaves it out" >&2
  fi
  install_cmd="PATH=$NODE_DIR:\$PATH yarn install"
else
  install_cmd="PATH=$NODE_DIR:\$PATH npm install"
fi
if ! run "cd $(printf '%q' "$REMOTE_DIR") && ( $install_cmd > .deploy-install.log 2>&1; rc=\$?; tail -5 .deploy-install.log; exit \$rc )"; then
  echo "[deploy] ERROR: dependency install failed on $MACHINE (log: $REMOTE_DIR/.deploy-install.log); node service left unchanged" >&2
  exit 1
fi
if [[ "$REMOTE_OS" == "Darwin" ]]; then
  # An install that skips the package's postinstall leaves the bundled binary at mode 0644. Resolvers
  # skip it, but a worker that is handed this path directly cannot run it.
  bundled_helper=$(printf '%q' "$REMOTE_DIR/node_modules/@farmslot/capture-helper/native/capture-helper")
  run "if [ -f $bundled_helper ] && [ ! -L $bundled_helper ] && [ ! -x $bundled_helper ]; then chmod 755 $bundled_helper && echo '[deploy] repaired capture-helper execute permission'; fi"
fi
if [[ "$REMOTE_OS" == "Darwin" && -n "$LOCAL_CAPTURE_HELPER" ]]; then
  echo "[deploy] syncing local monorepo capture-helper binary..."
  run "mkdir -p $(printf '%q' "$REMOTE_DIR/packages/capture-helper/native")"
  rsync -a "$LOCAL_CAPTURE_HELPER" "${RSYNC_PREFIX}$REMOTE_DIR/packages/capture-helper/native/capture-helper"
  if [[ -f "${LOCAL_CAPTURE_HELPER}.sha256" ]]; then
    rsync -a "${LOCAL_CAPTURE_HELPER}.sha256" "${RSYNC_PREFIX}$REMOTE_DIR/packages/capture-helper/native/capture-helper.sha256"
  fi
  CAPTURE_HELPER_REMOTE="${CAPTURE_HELPER_REMOTE:-$REMOTE_DIR/packages/capture-helper/native/capture-helper}"
fi
CAPTURE_HELPER_REMOTE="${CAPTURE_HELPER_REMOTE:-$REMOTE_DIR/node_modules/@farmslot/capture-helper/native/capture-helper}"
CAPTURE_HELPER_REMOTE_QUOTED=$(printf '%q' "$CAPTURE_HELPER_REMOTE")
if [[ "$REMOTE_OS" == "Darwin" ]]; then
  [[ "$CAPTURE_HELPER_REMOTE" == /* ]] || { echo '[deploy] capture-helper path must be absolute' >&2; exit 1; }
  run "test -x $CAPTURE_HELPER_REMOTE_QUOTED"
  if run "PATH=$NODE_DIR:\$PATH $NODE_PATH -e 'const { spawnSync } = require(\"node:child_process\"); const bin = process.argv[1]; const result = spawnSync(bin, [\"doctor\", \"--json\"], { encoding: \"utf8\", timeout: 15000, maxBuffer: 1024 * 1024 }); if (result.status !== 0) { process.stderr.write(result.stderr || result.stdout || (result.error && result.error.message) || \"capture-helper doctor failed\"); process.exit(1); }' $CAPTURE_HELPER_REMOTE_QUOTED"; then
    echo "[deploy] capture-helper doctor ok"
  else
    echo "[deploy] WARNING: capture-helper doctor failed on $MACHINE; grant Screen Recording permission or run: $CAPTURE_HELPER_REMOTE_QUOTED doctor --open-permissions" >&2
  fi
fi

# --- rsync @farmslot/* workspace packages AFTER yarn install (yarn wipes unmanaged node_modules) ---
echo "[deploy] syncing workspace packages..."
while IFS=$'\t' read -r pkg_name pkg_dir needs_build; do
  [[ -z "$pkg_name" ]] && continue
  PKG_SRC="$PACKAGES_DIR/$pkg_dir"
  PKG_DEST="$REMOTE_DIR/node_modules/$pkg_name"
  # </dev/null: run() may be ssh, which otherwise consumes the loop's stdin
  # (the remaining FARMSLOT_DEPS rows) and silently drops every package after
  # the first — the node then crashes with ERR_MODULE_NOT_FOUND at startup.
  run "mkdir -p $(printf '%q' "$PKG_DEST")" < /dev/null
  # Source-based packages (e.g. @farmslot/capabilities) ship no dist/; built
  # packages (e.g. @farmslot/protocol) ship both — sync whichever exist.
  [[ -d "$PKG_SRC/src" ]] && rsync -a --delete "$PKG_SRC/src/" "${RSYNC_PREFIX}$PKG_DEST/src/"
  [[ -d "$PKG_SRC/dist" ]] && rsync -a --delete "$PKG_SRC/dist/" "${RSYNC_PREFIX}$PKG_DEST/dist/"
  # Ship what the package publishes beside dist/: agent-runtime's dist imports
  # its CJS helpers (dist/native/review-sandbox.js requires
  # ../../scripts/review-filesystem.cjs), so a dist-only copy crashes the node at
  # boot with MODULE_NOT_FOUND.
  [[ -d "$PKG_SRC/scripts" ]] && rsync -a --delete "$PKG_SRC/scripts/" "${RSYNC_PREFIX}$PKG_DEST/scripts/"
  [[ -d "$PKG_SRC/bin" ]] && rsync -a --delete "$PKG_SRC/bin/" "${RSYNC_PREFIX}$PKG_DEST/bin/"
  rsync -a "$PKG_SRC/package.json" "${RSYNC_PREFIX}$PKG_DEST/package.json"
  # Resolve published files from the package root, retaining their relative paths.
  published_files=$(python3 - "$PKG_SRC" <<'PY'
import glob, json, os, sys
os.chdir(sys.argv[1])
with open('package.json') as manifest:
    for pattern in json.load(manifest).get('files', []):
        for entry in glob.glob(pattern, recursive=True):
            print(entry)
PY
)
  if [[ -n "$published_files" ]]; then
    rsync -ar --files-from=- "$PKG_SRC/" "${RSYNC_PREFIX}$PKG_DEST/" <<< "$published_files"
  fi
  echo "  → $pkg_name"
done <<< "$FARMSLOT_DEPS"

# Task files rendered for remote slots call helper scripts under
# ~/farmslot-node/packages/agent-runtime/scripts/*. Keep that package tree in
# the remote agent dir for those task files; the node service imports its own
# copy under node_modules/@farmslot/agent-runtime (synced above).
echo "[deploy] syncing agent-runtime task helpers..."
run "mkdir -p $(printf '%q' "$REMOTE_DIR/packages/agent-runtime")"
rsync -a --delete \
  --exclude node_modules \
  --exclude dist \
  --exclude '.dist-*' \
  "$PACKAGES_DIR/agent-runtime/" \
  "${RSYNC_PREFIX}$REMOTE_DIR/packages/agent-runtime/"

# Native pi-farmslot-v1 sessions resolve @farmslot/pi-extension on the execution host.
echo "[deploy] syncing pi-extension package..."
run "mkdir -p $(printf '%q' "$REMOTE_DIR/packages/pi-extension")"
rsync -a --delete \
  --exclude node_modules \
  --exclude test \
  --exclude '.changes' \
  "$PACKAGES_DIR/pi-extension/" \
  "${RSYNC_PREFIX}$REMOTE_DIR/packages/pi-extension/"

# --- Refuse a deployed node token that an env file would shadow ---
# The node reads FARMSLOT_NODE_TOKEN from a .env in or above
# its install dir ahead of the token the service definition below carries, so a
# stale file kept nodes failing auth after a deploy that reported success. The
# synced node answers with the service's own invocation (FARMSLOT_ROOT unset
# included) and cwd, before the service is touched; the token goes over stdin.
if [[ -n "$DEPLOYED_NODE_TOKEN" ]]; then
  echo "[deploy] checking for an env file that shadows the node token..."
  if ! printf '%s' "$DEPLOYED_NODE_TOKEN" | run "cd $(printf '%q' "$REMOTE_DIR") && $(printf '%q ' "${NODE_TOKEN_CHECK_ARGS[@]}")"; then
    echo "[deploy] ERROR: node token check failed on $MACHINE; the service was not reloaded" >&2
    exit 1
  fi
fi

# --- Drain right before the service is replaced: sync, deps and checks above leave the running
# node admitting work. Fail closed; undrain on any exit before the restarted service is verified ---
DRAIN_CLI_ENTRY="$REPO_ROOT/packages/cli/bin/farmslot.mjs"
source "$SCRIPT_DIR/deploy-node-drain.sh"
# The legacy farmslot-agent service is removed only once the drain holds (deploy-node-drain.sh).
prepare_service_replacement "$DRAIN" "$DRAIN_TIMEOUT"

# --- Install service (platform-specific) ---

if [[ "$REMOTE_OS" == "Darwin" ]]; then
  PLIST_REL="Library/LaunchAgents/${PLIST_NAME}.plist"

  echo "[deploy] installing launchd service..."
  # A subshell: a local run evals here, and the temp file's EXIT trap would drop the undrain trap.
  run "(umask 077; mkdir -p ~/Library/LaunchAgents && private_tmp=\$(mktemp ~/$PLIST_REL.tmp.XXXXXX) && trap 'rm -f \"\$private_tmp\"' EXIT && cat > \"\$private_tmp\" && chmod 600 \"\$private_tmp\" && mv \"\$private_tmp\" ~/$PLIST_REL && trap - EXIT)" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${PLIST_NAME}</string>
    <key>ProgramArguments</key>
    <array>
$(launchd_node_arguments)
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>GATEWAY_URL</key>
        <string>$(printf '%s' "$NODE_GATEWAY_URL" | xml_escape)</string>
        <key>MACHINE_NAME</key>
        <string>${NODE_MACHINE_NAME}</string>
        <key>CAPTURE_HELPER_PATH</key>
        <string>$(printf '%s' "$CAPTURE_HELPER_REMOTE" | xml_escape)</string>
$(launchd_env_xml)
        <key>PATH</key>
        <string>$(printf '%s' "$NODE_SERVICE_PATH" | xml_escape)</string>
    </dict>
    <key>WorkingDirectory</key>
    <string>$(printf '%s' "$REMOTE_DIR" | xml_escape)</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>AbandonProcessGroup</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>5</integer>
    <key>StandardOutPath</key>
    <string>$(printf '%s' "$REMOTE_DIR/node.log" | xml_escape)</string>
    <key>StandardErrorPath</key>
    <string>$(printf '%s' "$REMOTE_DIR/node.log" | xml_escape)</string>
    <key>LimitLoadToSessionType</key>
    <string>Aqua</string>
</dict>
</plist>
PLIST
  run "chmod 600 ~/$PLIST_REL"

  echo "[deploy] reloading launchd service..."
  # Re-bootstrap the job, and stop a previous node that outlives bootout (lib/launchd-reload.sh).
  run "$(launchd_reload_script "$PLIST_NAME" "$PLIST_REL" "$REMOTE_DIR/node.log")"
  echo "[deploy] verifying..."
  run "launchctl print gui/\$(id -u)/$PLIST_NAME | grep -E 'state = running|pid ='"
  # A new node process clears its gateway-side drain when it registers.
  DRAIN_HELD=false
  echo ""
  echo "[deploy] done."
  echo "  Logs:   tail -f $REMOTE_DIR/node.log"
  echo "  Stop:   launchctl stop $PLIST_NAME"
  echo "  Start:  launchctl start $PLIST_NAME"
  echo ""
  echo "  NOTE: Screen Recording TCC permission required for capture-helper."
  echo "  If streaming fails with -3801, run:"
  echo "    $CAPTURE_HELPER_REMOTE doctor --open-permissions"

elif [[ "$REMOTE_OS" == "Linux" ]]; then
  UNIT_DIR=".config/systemd/user"

  echo "[deploy] installing systemd user service..."
  # Before the unit that names it: systemd refuses to start a service whose file is missing.
  if [[ -n "$DEPLOYED_NODE_TOKEN" ]]; then
    write_systemd_node_token_file "$DEPLOYED_NODE_TOKEN"
  fi
  # A subshell: a local run evals here, and the temp file's EXIT trap would drop the undrain trap.
  run "(umask 077; mkdir -p ~/$UNIT_DIR && private_tmp=\$(mktemp ~/$UNIT_DIR/${UNIT_NAME}.service.tmp.XXXXXX) && trap 'rm -f \"\$private_tmp\"' EXIT && cat > \"\$private_tmp\" && chmod 600 \"\$private_tmp\" && mv \"\$private_tmp\" ~/$UNIT_DIR/${UNIT_NAME}.service && trap - EXIT)" << UNIT
[Unit]
Description=Farmslot Node (${MACHINE}, ${INSTANCE})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${REMOTE_DIR}
Environment=GATEWAY_URL=${NODE_GATEWAY_URL}
Environment=MACHINE_NAME=${NODE_MACHINE_NAME}
$(systemd_path_env_line)
$(systemd_auth_env_lines)
$(systemd_instance_env_lines)
Environment=HOME=${REMOTE_HOME}
ExecStart=$(systemd_node_arguments)
KillMode=process
Restart=always
RestartSec=5
StandardOutput=append:${REMOTE_DIR}/node.log
StandardError=append:${REMOTE_DIR}/node.log

[Install]
WantedBy=default.target
UNIT
  run "chmod 600 ~/$UNIT_DIR/${UNIT_NAME}.service"
  # The new unit no longer names the file an earlier deploy wrote; do not leave its credential.
  if [[ "$NO_NODE_TOKEN" == true ]]; then run "rm -f $(printf '%q' "$(systemd_node_token_file)")"; fi

  echo "[deploy] reloading systemd service..."
  run "$(systemd_restart_script "$UNIT_NAME" "$REMOTE_DIR/node.log")"
  echo "[deploy] verifying..."
  run "systemctl --user is-active --quiet $UNIT_NAME && systemctl --user show $UNIT_NAME --property=ActiveState --property=SubState --property=MainPID"
  DRAIN_HELD=false
  echo ""
  echo "[deploy] done."
  echo "  Logs:   tail -f $REMOTE_DIR/node.log"
  echo "  Stop:   systemctl --user stop $UNIT_NAME"
  echo "  Start:  systemctl --user start $UNIT_NAME"

else
  echo "[deploy] ERROR: unsupported OS '$REMOTE_OS'"
  exit 1
fi

# The new node registered: name any other connected node whose build is behind the gateway's
# (nodes.list freshness). Non-fatal: an unreachable or older gateway prints nothing.
# It asks the gateway URL the drain resolved, which may be the only one that answers from here.
# Advisory only: a wedged CLI is killed after 8 s so it can never hold up the deploy.
warn_behind_nodes() {
  DRIFT_CLI_ENTRY="$DRAIN_CLI_ENTRY" DRIFT_GATEWAY_URL="${DRAIN_TARGET[1]}" \
    NODE_MACHINE_NAME="$NODE_MACHINE_NAME" node -e '
    const { spawnSync } = require("node:child_process");
    const env = { ...process.env, FARMSLOT_GATEWAY_RECONNECT_MS: "0" };
    const args = [process.env.DRIFT_CLI_ENTRY, "--url", process.env.DRIFT_GATEWAY_URL, "--timeout", "5000", "--json", "node", "status"];
    const probe = spawnSync(process.execPath, args, { env, encoding: "utf8", timeout: 8000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    let parsed;
    try { parsed = JSON.parse(probe.stdout); } catch { process.exit(0); }
    const nodes = (parsed && (parsed.data ?? parsed).nodes) || [];
    const behind = nodes
      .filter((node) => node.machine !== process.env.NODE_MACHINE_NAME && node.freshness === "behind")
      .map((node) => node.machine);
    if (behind.length)
      console.log(`[deploy] WARN: also behind the gateway build: ${behind.join(", ")} (bash scripts/deploy-node.sh <machine>)`);
  ' || true
}
warn_behind_nodes

# The node now runs from dist/; drop the TypeScript source an earlier deploy ran from.
run "rm -rf $(printf '%q' "$REMOTE_DIR/src") $(printf '%q' "$REMOTE_DIR/tsconfig.json")"

source "$SCRIPT_DIR/lib/node-cli-refresh.sh"

if [[ "$FARM_LAYOUT" == 2 ]]; then
  printf '  Update: bash scripts/deploy-node.sh %q --home %q\n' "$MACHINE" "$TARGET_HOME"
elif [[ "$INSTANCE" == "prod" ]]; then
  echo "  Update: bash scripts/deploy-node.sh $MACHINE"
else
  echo "  Update: bash scripts/deploy-node.sh $MACHINE --instance $INSTANCE"
fi
