#!/usr/bin/env bash
# sync-fixtures --node-support-dir: template and directory fixtures render the
# gateway-selected node-support bundle as {{node_support_dir}}, direct callers
# fall back to farmslot_dir, and values that would break sed or quoting are refused.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cp -R "$REPO_ROOT/scripts" "$TMP/scripts"
export FARMSLOT_CLI="$REPO_ROOT/packages/cli/bin/farmslot.mjs"
export FARMSLOT_POOL_DIR="$TMP/pool"
export FARMSLOT_PROJECTS_DIR="$TMP/projects"
# A layout-2 FARMSLOT_HOME from a worker pane would override the pool and projects above.
export FARMSLOT_HOME="$TMP/home"
mkdir -p "$TMP/pool" "$TMP/projects/support-test-farm/fixtures/tree" "$TMP/repo"
git init -q "$TMP/repo"

DEV_SERVER_PORT=$((1024 + BASHPID % 30000))
METRO_PORT=$((DEV_SERVER_PORT + 30000))
cat > "$TMP/pool/local.json" <<EOF
{"machine":"shelltest","project":"support-test-farm","platform":"cli","os":"darwin","host":"localhost","ssh_user":"x",
 "slots":[{"id":"ns-1","project":"support-test-farm","repo":"$TMP/repo","session":"ns1","enabled":true,"mode":"dispatch",
 "resources":{"dev-server":{"port":$DEV_SERVER_PORT,"metro_port":$METRO_PORT}}}]}
EOF
cat > "$TMP/projects/support-test-farm/project.json" <<'EOF'
{"name":"support-test-farm",
 "fixtures":{
   "templates":[{"src":"ci-parity","dst":"temp/ci-parity"}],
   "directories":[{"src":"tree","dst":"temp/tree"}]
 }}
EOF
printf 'root={{node_support_dir}}/projects/support-test-farm\n' > "$TMP/projects/support-test-farm/fixtures/ci-parity"
printf 'ROOT={{NODE_SUPPORT_DIR}}\n' > "$TMP/projects/support-test-farm/fixtures/tree/run.sh"
printf 'lower={{farmslot_dir}} upper={{FARMSLOT_DIR}}\n' > "$TMP/projects/support-test-farm/fixtures/tree/farm-path.sh"

sync() { bash "$TMP/scripts/sync-fixtures.sh" --slot ns-1 "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# 1. The gateway-selected bundle reaches template and directory fixtures.
BUNDLE="/home/node/farmslot-node/support/$(printf 'a%.0s' {1..64})"
sync --node-support-dir "$BUNDLE" >/dev/null
[ "$(cat "$TMP/repo/temp/ci-parity")" = "root=$BUNDLE/projects/support-test-farm" ] \
  || fail "template fixture: $(cat "$TMP/repo/temp/ci-parity")"
[ "$(cat "$TMP/repo/temp/tree/run.sh")" = "ROOT=$BUNDLE" ] \
  || fail "directory fixture: $(cat "$TMP/repo/temp/tree/run.sh")"

# 2. Without the flag a direct caller renders farmslot_dir: the CLI checkout
#    for a local slot (the sandbox's copied scripts for directory fixtures).
sync >/dev/null
[ "$(cat "$TMP/repo/temp/ci-parity")" = "root=$REPO_ROOT/projects/support-test-farm" ] \
  || fail "default template fixture: $(cat "$TMP/repo/temp/ci-parity")"
[ "$(cat "$TMP/repo/temp/tree/run.sh")" = "ROOT=$TMP" ] \
  || fail "default directory fixture: $(cat "$TMP/repo/temp/tree/run.sh")"

[ "$(cat "$TMP/repo/temp/tree/farm-path.sh")" = "lower=$TMP upper=$TMP" ] || fail 'directory workspace aliases differ'

# 3. The single-file render (internal render-fixture-template) renders the same
#    default as a direct sync.
"$FARMSLOT_CLI" internal render-fixture-template ns-1 "$TMP/projects/support-test-farm/fixtures/ci-parity" \
  | cmp -s - "$TMP/repo/temp/ci-parity" || fail "render-fixture-template differs from the synced default"

# 4. Relative, quoted, sed-delimiter and multi-line values are refused before any write.
NEWLINE_DIR="$(printf '/ok\n/evil')"
for hostile in 'relative/dir' '/a|b' "/a'b" '/a"b' '/a b' '/a$b' "$NEWLINE_DIR"; do
  rm -f "$TMP/repo/temp/ci-parity"
  set +e
  out=$(sync --node-support-dir "$hostile" 2>&1)
  rc=$?
  set -e
  [ "$rc" -ne 0 ] || fail "node support dir '$hostile' was accepted"
  printf '%s' "$out" | grep -q "invalid --node-support-dir" || fail "no error for '$hostile': $out"
  [ ! -e "$TMP/repo/temp/ci-parity" ] || fail "fixture written despite rejected '$hostile'"
done

# 5. Per-slot vars expand in directory fixtures, and explicit template overrides win over directory copies.
python3 - "$TMP/pool/local.json" "$TMP/projects/support-test-farm/project.json" <<'PYOVR'
import json, sys
pool_p, proj_p = sys.argv[1], sys.argv[2]
pool = json.load(open(pool_p))
pool['slots'][0]['vars'] = {'wallet_label': 'hl-dir-slot'}
pool['slots'][0]['fixture_overrides'] = {'temp/tree/override-me.json': 'override-winner.json'}
with open(pool_p, 'w') as f: json.dump(pool, f)
proj = json.load(open(proj_p))
proj['fixtures']['templates'].append({'src': 'default-override.json', 'dst': 'temp/tree/override-me.json'})
with open(proj_p, 'w') as f: json.dump(proj, f)
PYOVR
printf '{"wallet":"{{wallet_label}}"}\n' > "$TMP/projects/support-test-farm/fixtures/tree/wallet.json"
printf '{"from":"directory"}\n' > "$TMP/projects/support-test-farm/fixtures/tree/override-me.json"
printf '{"from":"default"}\n' > "$TMP/projects/support-test-farm/fixtures/default-override.json"
printf '{"from":"override","wallet":"{{wallet_label}}"}\n' > "$TMP/projects/support-test-farm/fixtures/override-winner.json"
chmod 600 "$TMP/projects/support-test-farm/fixtures/override-winner.json"
sync >/dev/null
[ "$(cat "$TMP/repo/temp/tree/wallet.json")" = '{"wallet":"hl-dir-slot"}' ] \
  || fail "directory slot var not rendered: $(cat "$TMP/repo/temp/tree/wallet.json")"
[ "$(cat "$TMP/repo/temp/tree/override-me.json")" = '{"from":"override","wallet":"hl-dir-slot"}' ] \
  || fail "directory copy overwrote slot override: $(cat "$TMP/repo/temp/tree/override-me.json")"
python3 -I -c 'import os,sys; m=os.stat(sys.argv[1]).st_mode & 0o777; assert m == 0o600, f"expected 0600 got {oct(m)}"' "$TMP/repo/temp/tree/override-me.json" \
  || fail "private 0600 override permissions were not preserved"

# 6. Template-only packs (zero directories) must succeed cleanly on macOS Bash 3.2 under set -u.
python3 - "$TMP/projects/support-test-farm/project.json" <<'PYTPLONLY'
import json, sys
p = sys.argv[1]
j = json.load(open(p))
j['fixtures'].pop('directories', None)
with open(p, 'w') as f: json.dump(j, f)
PYTPLONLY
/bin/bash "$TMP/scripts/sync-fixtures.sh" --slot ns-1 >/dev/null \
  || fail "template-only sync failed on /bin/bash"

# Remote directory roots use the same real pool-aware expansion as hook/template fixtures.
python3 - "$TMP/pool/local.json" <<'PYREMOTE'
import json,sys
p=sys.argv[1]
j=json.load(open(p)); j['host']='remote.invalid'; j['env']={'FARMSLOT_WORKSPACE':'~/selected-node-dev'}
with open(p,'w') as f: json.dump(j,f)
PYREMOTE
REMOTE_ROOT=$(FARMSLOT_WORKSPACE=/wrong-gateway-root "$FARMSLOT_CLI" internal expand-template ns-1 '{{farmslot_dir}}')
[ "$REMOTE_ROOT" = '~/selected-node-dev' ] || fail "remote pool workspace: $REMOTE_ROOT"

echo "sync-fixtures --node-support-dir: all cases passed"
