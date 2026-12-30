#!/usr/bin/env bash
# deploy-node-path.test.sh — Verify deploy-node.sh includes $HOME/.local/bin
# and $HOME/.npm-global/bin in the rendered launchd PATH (deduplicated,
# preserving order) for both local and remote deploys, with or without native
# ownership enabled.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY_SCRIPT="$REPO_ROOT/scripts/deploy-node.sh"
NODE_BIN="$(command -v node)"
NODE_DIR="$(dirname "$NODE_BIN")"

fail() {
  echo "[deploy-node-path] FAIL: $1" >&2
  exit 1
}

TMP_BASE="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "${TMP_BASE%/}/deploy-node-path-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

assert_path_entries() {
  local label="$1"
  local actual_path="$2"
  local expected_home="$3"
  local expected_node_dir="$4"
  local expected_remote_dir="$5"
  python3 - "$label" "$actual_path" "$expected_home" "$expected_node_dir" "$expected_remote_dir" <<'PY'
import sys

label, path_value, home, node_dir, remote_dir = sys.argv[1:6]
entries = path_value.split(":")
if "" in entries:
    raise SystemExit(f"{label}: empty PATH segment in {path_value!r}")
if len(entries) != len(set(entries)):
    raise SystemExit(f"{label}: duplicate PATH entries in {path_value!r}")

local_bin = f"{home}/.local/bin"
npm_bin = f"{home}/.npm-global/bin"
required = [local_bin, npm_bin, f"{remote_dir}/node_modules/.bin", node_dir, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/usr/sbin", "/bin"]
for entry in required:
    if entry not in entries:
        raise SystemExit(f"{label}: missing {entry!r} in {entries!r}")

# User CLI bins come first in order, followed by existing Darwin entries.
if entries.index(local_bin) != 0 or entries.index(npm_bin) != 1:
    raise SystemExit(f"{label}: expected user CLI bins first in {entries!r}")
if entries.index("/opt/homebrew/bin") >= entries.index("/usr/local/bin"):
    raise SystemExit(f"{label}: existing Darwin PATH order disturbed in {entries!r}")
PY
}

# 1. Local dry-run (macOS / Darwin): verifies NODE_SERVICE_PATH without touching host state.
if [[ "$(uname -s)" == "Darwin" ]]; then
  LOCAL_HOME="$WORK/local-home"
  mkdir -p "$LOCAL_HOME"
  dry_out="$(
    HOME="$LOCAL_HOME" \
    PATH="$NODE_DIR:$PATH" \
    FARMSLOT_HOME="$WORK/src-home" \
    FARMSLOT_POOL_DIR="$WORK/src-pool" \
    FARMSLOT_PROJECTS_DIR="$WORK/src-projects" \
    FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID="" \
    bash "$DEPLOY_SCRIPT" "$(hostname -s)" --dry-run
  )"
  local_dry_path="$(printf '%s\n' "$dry_out" | awk -F= '/^NODE_SERVICE_PATH=/{sub(/^NODE_SERVICE_PATH=/, ""); print; exit}')"
  eval "local_dry_path=$local_dry_path"
  assert_path_entries "local dry-run" "$local_dry_path" "$LOCAL_HOME" "$NODE_DIR" "$LOCAL_HOME/farmslot-node"
fi

# 2. Local & remote launchd plist render via isolated stub checkout.
#    Copies only the minimal script + workspace metadata needed by deploy-node.sh,
#    stubs ssh/rsync/yarn/launchctl/plutil, and inspects the rendered plist XML.
STUB_REPO="$WORK/repo"
mkdir -p \
  "$STUB_REPO/scripts/lib" \
  "$STUB_REPO/services/node/dist" \
  "$STUB_REPO/packages/protocol/src/node" \
  "$STUB_REPO/packages/protocol/dist/node" \
  "$STUB_REPO/bin"

cp "$REPO_ROOT/scripts/deploy-node.sh" "$STUB_REPO/scripts/deploy-node.sh"
cp "$REPO_ROOT/scripts/deploy-node-drain.sh" "$STUB_REPO/scripts/deploy-node-drain.sh"
cp "$REPO_ROOT/scripts/build-dist-atomic.mjs" "$STUB_REPO/scripts/build-dist-atomic.mjs"
cp "$REPO_ROOT/scripts/finish-dist-build.mjs" "$STUB_REPO/scripts/finish-dist-build.mjs"
cp "$REPO_ROOT/scripts/build-meta.mjs" "$STUB_REPO/scripts/build-meta.mjs"
cp "$REPO_ROOT/scripts/lib/deploy-paths.mts" "$STUB_REPO/scripts/lib/deploy-paths.mts"
cp "$REPO_ROOT/scripts/lib/node-token.sh" "$STUB_REPO/scripts/lib/node-token.sh"
cp "$REPO_ROOT/scripts/lib/node-gateway-url.sh" "$STUB_REPO/scripts/lib/node-gateway-url.sh"
cp "$REPO_ROOT/scripts/lib/drain-gateway-url.sh" "$STUB_REPO/scripts/lib/drain-gateway-url.sh"
cp "$REPO_ROOT/scripts/lib/node-member-machine.sh" "$STUB_REPO/scripts/lib/node-member-machine.sh"
cp "$REPO_ROOT/scripts/lib/systemd-unit-env.sh" "$STUB_REPO/scripts/lib/systemd-unit-env.sh"
cp "$REPO_ROOT/scripts/lib/launchd-reload.sh" "$STUB_REPO/scripts/lib/launchd-reload.sh"
cat > "$STUB_REPO/scripts/lib/node-cli-refresh.sh" <<'EOF'
# stubbed for plist PATH verification
EOF
cp "$REPO_ROOT/packages/protocol/src/node/farm-paths.ts" "$STUB_REPO/packages/protocol/src/node/"
cp "$REPO_ROOT/packages/protocol/src/node/farm-paths-storage.ts" "$STUB_REPO/packages/protocol/src/node/"
cp "$REPO_ROOT/packages/protocol/src/node/farmslot-home.ts" "$STUB_REPO/packages/protocol/src/node/"
cat > "$STUB_REPO/services/node/package.json" <<'EOF'
{"name":"@farmslot/node","private":true,"dependencies":{"@farmslot/protocol":"workspace:*"}}
EOF
cat > "$STUB_REPO/packages/protocol/package.json" <<'EOF'
{"name":"@farmslot/protocol","private":true,"main":"src/index.ts","dependencies":{}}
EOF
# The node's compiled build, as its dist build leaves it (the stub yarn builds nothing).
echo 'export {};' > "$STUB_REPO/services/node/dist/index.js"
echo 'process.exit(0);' > "$STUB_REPO/services/node/dist/check-node-token.js"
mkdir -p "$STUB_REPO/node_modules"
ln -s "$REPO_ROOT/node_modules/tsx" "$STUB_REPO/node_modules/tsx"
printf 'fixture-token' > "$WORK/node-token"

cat > "$STUB_REPO/bin/rsync" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$STUB_REPO/bin/rsync"

cat > "$STUB_REPO/bin/yarn" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$STUB_REPO/bin/yarn"

cat > "$STUB_REPO/bin/launchctl" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  bootout)
    rm -f "${LAUNCHCTL_STATE_FILE}"
    exit 0
    ;;
  bootstrap)
    touch "${LAUNCHCTL_STATE_FILE}"
    exit 0
    ;;
  print)
    if [[ -f "${LAUNCHCTL_STATE_FILE}" ]]; then
      echo "state = running"
      echo "pid = 4242"
      exit 0
    fi
    exit 1
    ;;
esac
exit 0
EOF
chmod +x "$STUB_REPO/bin/launchctl"

# 2a. Local deploy plist rendering (on macOS, exercises IS_LOCAL=true + Darwin plist write).
if [[ "$(uname -s)" == "Darwin" ]]; then
  LOCAL_DEPLOY_HOME="$WORK/local-deploy-home"
  FAKE_LOCAL_NODE="$LOCAL_DEPLOY_HOME/.local/bin/node"
  mkdir -p \
    "$LOCAL_DEPLOY_HOME/.local/bin" \
    "$LOCAL_DEPLOY_HOME/farmslot-node/node_modules/@farmslot/capture-helper/native" \
    "$LOCAL_DEPLOY_HOME/farmslot-node/dist" \
    "$WORK/pool" \
    "$WORK/projects/demo"
  # Deliberately place node inside $HOME/.local/bin to exercise deduplication too.
  cat > "$FAKE_LOCAL_NODE" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "\$@"
EOF
  chmod +x "$FAKE_LOCAL_NODE"
  cat > "$LOCAL_DEPLOY_HOME/farmslot-node/node_modules/@farmslot/capture-helper/native/capture-helper" <<'EOF'
#!/usr/bin/env bash
echo '{"ok":true}'
EOF
  chmod +x "$LOCAL_DEPLOY_HOME/farmslot-node/node_modules/@farmslot/capture-helper/native/capture-helper"
  # rsync is stubbed: stand in for the synced compiled token check the local deploy runs.
  cat > "$LOCAL_DEPLOY_HOME/farmslot-node/dist/check-node-token.js" <<'EOF'
process.exit(0);
EOF

  HOME="$LOCAL_DEPLOY_HOME" \
  PATH="$STUB_REPO/bin:$NODE_DIR:$PATH" \
  LAUNCHCTL_STATE_FILE="$WORK/launchctl-loaded" \
  FARMSLOT_DEPLOY_STOP_CHECKS=1 \
  FARMSLOT_DEPLOY_REGISTRATION_CHECKS=1 \
  FARMSLOT_HOME="$WORK/src-home" \
  FARMSLOT_POOL_DIR="$WORK/pool" \
  FARMSLOT_PROJECTS_DIR="$WORK/projects" \
  FARMSLOT_NODE_PATH="$FAKE_LOCAL_NODE" \
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID="" \
  bash "$STUB_REPO/scripts/deploy-node.sh" "$(hostname -s)" 127.0.0.1 --no-node-token </dev/null >/dev/null 2>&1

  LOCAL_PLIST="$LOCAL_DEPLOY_HOME/Library/LaunchAgents/com.farmslot.node.plist"
  [ -f "$LOCAL_PLIST" ] || fail "local deploy did not write $LOCAL_PLIST"
  local_plist_path="$(python3 -c 'import plistlib,sys; print(plistlib.load(open(sys.argv[1],"rb"))["EnvironmentVariables"]["PATH"])' "$LOCAL_PLIST")"
  assert_path_entries "local plist (dedup with NODE_DIR==~/.local/bin)" "$local_plist_path" "$LOCAL_DEPLOY_HOME" "$LOCAL_DEPLOY_HOME/.local/bin" "$LOCAL_DEPLOY_HOME/farmslot-node"

  # 2a-ii. Redeploy migrates a retained symlink pointing into legacy @siteed/capture-helper.
  LEGACY_LINK_DIR="$LOCAL_DEPLOY_HOME/farmslot-node/node_modules/@siteed/capture-helper/native"
  mkdir -p "$LEGACY_LINK_DIR"
  cat > "$LEGACY_LINK_DIR/capture-helper" <<'EOF'
#!/usr/bin/env bash
echo '{"ok":true}'
EOF
  chmod +x "$LEGACY_LINK_DIR/capture-helper"
  ln -sf "$LEGACY_LINK_DIR/capture-helper" "$LOCAL_DEPLOY_HOME/.local/bin/legacy-capture-link"
  /usr/bin/plutil -replace EnvironmentVariables.CAPTURE_HELPER_PATH -string "$LOCAL_DEPLOY_HOME/.local/bin/legacy-capture-link" "$LOCAL_PLIST"
  # The plist carries the node token: a redeploy closes a mode someone opened and prints no token.
  chmod 644 "$LOCAL_PLIST"
  HOME="$LOCAL_DEPLOY_HOME" \
  PATH="$STUB_REPO/bin:$NODE_DIR:$PATH" \
  LAUNCHCTL_STATE_FILE="$WORK/launchctl-loaded" \
  FARMSLOT_DEPLOY_STOP_CHECKS=1 \
  FARMSLOT_DEPLOY_REGISTRATION_CHECKS=1 \
  FARMSLOT_HOME="$WORK/src-home" \
  FARMSLOT_POOL_DIR="$WORK/pool" \
  FARMSLOT_PROJECTS_DIR="$WORK/projects" \
  FARMSLOT_NODE_PATH="$FAKE_LOCAL_NODE" \
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID="" \
  bash "$STUB_REPO/scripts/deploy-node.sh" "$(hostname -s)" 127.0.0.1 --node-token-file "$WORK/node-token" </dev/null >"$WORK/local-redeploy.log" 2>&1
  [ "$(stat -f %Lp "$LOCAL_PLIST")" = 600 ] || fail "local plist mode is $(stat -f %Lp "$LOCAL_PLIST"), expected 600"
  grep -q '<string>fixture-token</string>' "$LOCAL_PLIST" || fail "local plist does not carry the node token"
  if grep -q fixture-token "$WORK/local-redeploy.log"; then fail "the deploy printed the node token"; fi
  migrated_helper="$(python3 -c 'import plistlib,sys; print(plistlib.load(open(sys.argv[1],"rb"))["EnvironmentVariables"]["CAPTURE_HELPER_PATH"])' "$LOCAL_PLIST")"
  expected_helper="$LOCAL_DEPLOY_HOME/farmslot-node/node_modules/@farmslot/capture-helper/native/capture-helper"
  [ "$migrated_helper" = "$expected_helper" ] || fail "legacy symlink did not migrate: got '$migrated_helper', expected '$expected_helper'"
fi

# 2b. Remote Darwin deploy plist rendering (exercises IS_LOCAL=false via stubbed ssh,
#     both non-native and native).
REMOTE_PLIST_OUT="$WORK/remote-service.plist"
cat > "$STUB_REPO/bin/ssh" <<'EOF'
#!/usr/bin/env python3
import os, sys

args = sys.argv[1:]
while args and args[0] == "-o":
    args = args[2:]
command = " ".join(args[1:])
stdin_data = sys.stdin.read()

if command == "uname -s":
    print("Darwin")
elif command == "echo $HOME":
    print("/Users/remote-macwork")
elif command == "id -u":
    print("501")
elif "SHELL:-/bin/sh" in command:
    print("/bin/zsh")
elif "which yarn" in command:
    print("no")
elif "Library/LaunchAgents/" in command and "mktemp" in command:
    with open(os.environ["REMOTE_PLIST_OUT"], "w", encoding="utf-8") as fh:
        fh.write(stdin_data)
elif command.startswith("test -d ") or command.startswith("test -f "):
    sys.exit(1)
elif "launchctl print" in command:
    print("state = running\npid = 4242")
EOF
chmod +x "$STUB_REPO/bin/ssh"

for native_owner in "" "fixture-owner"; do
  rm -f "$REMOTE_PLIST_OUT"
  HOME="$WORK/caller-home" \
  PATH="$STUB_REPO/bin:$NODE_DIR:$PATH" \
  REMOTE_PLIST_OUT="$REMOTE_PLIST_OUT" \
  FARMSLOT_HOME="$WORK/src-home" \
  FARMSLOT_POOL_DIR="$WORK/pool" \
  FARMSLOT_PROJECTS_DIR="$WORK/projects" \
  FARMSLOT_NODE_PATH="/opt/homebrew/bin/node" \
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID="$native_owner" \
  bash "$STUB_REPO/scripts/deploy-node.sh" macwork-fixture 127.0.0.1 --node-token-file "$WORK/node-token" </dev/null >/dev/null

  [ -f "$REMOTE_PLIST_OUT" ] || fail "remote deploy (native=${native_owner:-off}) did not render plist"
  remote_plist_path="$(python3 -c 'import plistlib,sys; print(plistlib.load(open(sys.argv[1],"rb"))["EnvironmentVariables"]["PATH"])' "$REMOTE_PLIST_OUT")"
  assert_path_entries "remote plist (native=${native_owner:-off})" "$remote_plist_path" "/Users/remote-macwork" "/opt/homebrew/bin" "/Users/remote-macwork/farmslot-node"
done

# 3. Remote Linux systemd unit quotes PATH safely when $HOME contains spaces.
REMOTE_UNIT_OUT="$WORK/remote-service.unit"
cat > "$STUB_REPO/bin/ssh" <<'EOF'
#!/usr/bin/env python3
import os, sys

args = sys.argv[1:]
while args and args[0] == "-o":
    args = args[2:]
command = " ".join(args[1:])
stdin_data = sys.stdin.read()

if command == "uname -s":
    print("Linux")
elif command == "echo $HOME":
    print("/home/alice smith")
elif command == "id -u":
    print("1000")
elif "which yarn" in command:
    print("no")
elif ".config/systemd/user/" in command and "mktemp" in command:
    with open(os.environ["REMOTE_UNIT_OUT"], "w", encoding="utf-8") as fh:
        fh.write(stdin_data)
elif command.startswith("test -d ") or command.startswith("test -f "):
    sys.exit(1)
elif "systemctl --user" in command:
    print("ActiveState=active")
EOF
chmod +x "$STUB_REPO/bin/ssh"

HOME="$WORK/caller-home" \
PATH="$STUB_REPO/bin:$NODE_DIR:$PATH" \
REMOTE_UNIT_OUT="$REMOTE_UNIT_OUT" \
FARMSLOT_HOME="$WORK/src-home" \
FARMSLOT_POOL_DIR="$WORK/pool" \
FARMSLOT_PROJECTS_DIR="$WORK/projects" \
FARMSLOT_NODE_PATH="/usr/local/bin/node" \
FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID="" \
bash "$STUB_REPO/scripts/deploy-node.sh" linux-fixture 127.0.0.1 --node-token-file "$WORK/node-token" </dev/null >/dev/null

[ -f "$REMOTE_UNIT_OUT" ] || fail "remote Linux deploy did not render systemd unit"
python3 - "$REMOTE_UNIT_OUT" <<'PY'
import sys

unit = open(sys.argv[1], encoding="utf-8").read()
lines = [line for line in unit.splitlines() if line.startswith('Environment="PATH=')]
if len(lines) != 1 or not lines[0].endswith('"'):
    raise SystemExit(f"expected single quoted Environment=\"PATH=...\" line, got: {lines!r}")
path_value = lines[0][len('Environment="PATH='):-1]
entries = path_value.split(":")
if len(entries) != len(set(entries)):
    raise SystemExit(f"duplicate entries in systemd PATH: {entries!r}")
for expected in ["/home/alice smith/.local/bin", "/home/alice smith/.npm-global/bin", "/usr/local/bin", "/usr/bin", "/bin"]:
    if expected not in entries:
        raise SystemExit(f"missing {expected!r} in systemd PATH: {entries!r}")
PY

echo "[deploy-node-path] PASS"
