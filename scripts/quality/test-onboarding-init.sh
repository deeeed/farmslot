#!/usr/bin/env bash
# test-onboarding-init.sh — E2E for install.sh-free onboarding in a throwaway FARMSLOT_HOME.
#
#   1. clean `farmslot init --non-interactive` with a pack that declares requires
#   2. `farmslot project add <pack> --adopt <checkout>` into a home with no state.json; a dirty
#      checkout and a detached HEAD commit on no remote are refused untouched
#   3. re-add keeps operator-filled files; `farmslot doctor --json` reports the readiness
#   4. interactive `farmslot init` in a real TTY (expect): pack prompt, adopt prompt, summary
#   5. a home whose pool dir already holds this host's pool reuses it; uninstall refuses the home
#   6. a gateway on the same home serves gateway.doctor readiness rows matching the CLI report
#
# Runs this checkout's CLI with --no-services/--no-setup: no launchd job and no tmux. Stage 6
# starts a loopback gateway from source on the scratch home and stops it on exit. FARMSLOT_HOME,
# pool and projects dirs all live under the scratch dir; the operator's ~/.farmslot* homes and the
# checkout's pool/ and projects/ are never written. Every farmslot command must exit 0.
#
# Usage: test-onboarding-init.sh [parent-dir]
#   With a parent dir, the run uses a new private child of it (kept for inspection, its path
#   written to <parent-dir>/latest). Nothing that already exists is deleted.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
GATEWAY_PID=""
# Only a directory this run created is removed on exit, never one named by the caller's env.
OWN_SCRATCH=""
cleanup() {
  if [ -n "$GATEWAY_PID" ]; then
    kill "$GATEWAY_PID" 2>/dev/null || true # it may already have exited
    wait "$GATEWAY_PID" 2>/dev/null || true
  fi
  if [ -n "$OWN_SCRATCH" ]; then rm -rf "$OWN_SCRATCH"; fi
}
trap cleanup EXIT
if [ $# -gt 0 ]; then
  mkdir -p "$1"
  SCRATCH="$(mktemp -d "$(cd "$1" && pwd -P)/onboarding-XXXXXX")"
  # Replace the pointer itself: rm drops a link without touching its target, and noclobber
  # creates the file exclusively, so the write never follows a link into another file.
  rm -f "$1/latest"
  (
    set -C
    printf '%s\n' "$SCRATCH" >"$1/latest"
  )
else
  SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/fs-onboarding-init-XXXXXX")"
  OWN_SCRATCH="$SCRATCH"
fi
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
unset FARMSLOT_WORKSPACE FARMSLOT_HOME FARMSLOT_POOL_DIR FARMSLOT_PROJECTS_DIR FARMSLOT_DATA GW_URL
# A teammate install: this checkout's CLI first on PATH, and no gateway on the probed port.
mkdir -p "$SCRATCH/bin"
ln -s "$ROOT/packages/cli/bin/farmslot.mjs" "$SCRATCH/bin/farmslot"
export PATH="$SCRATCH/bin:$PATH"
export GATEWAY_PORT=7996
HOST="$(hostname | cut -d. -f1 | tr 'A-Z' 'a-z')"

step() { printf '\n\033[1m=== %s ===\033[0m\n' "$1"; }
pass() { printf 'PASS %s\n' "$1"; }
die() {
  printf '\033[0;31mFAIL: %s\033[0m\n' "$1"
  exit 1
}
farmslot() { (cd "$ROOT/apps/command-center" && yarn farmslot "$@"); }
# Run a farmslot command that must exit 0: ok <label> <output-file> <args...>
ok() {
  local label="$1" out="$2"
  shift 2
  farmslot "$@" >"$out" || die "$label exited $? (output: $out)"
  pass "$label exited 0"
}
# Run a JS assertion against a JSON file: check <file> <expression over `j`> <label>.
check() {
  node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!(0,eval)("(j)=>("+process.argv[2]+")")(j)){console.error(JSON.stringify(j,null,2).slice(0,4000));process.exit(1)}' \
    "$1" "$2" || die "$3"
  pass "$3"
}
# Point every farm path selector at one scratch home.
use_home() {
  export FARMSLOT_HOME="$SCRATCH/$1/home"
  export FARMSLOT_POOL_DIR="$SCRATCH/$1/pool"
  export FARMSLOT_PROJECTS_DIR="$SCRATCH/$1/projects"
  case "$FARMSLOT_HOME" in "$HOME"/.farmslot*) die "refusing operator home $FARMSLOT_HOME" ;; esac
}
teammate_clone() { git clone -q "$REPO" "$1"; }

step "fixture: product repo, teammate checkouts, pack with requires"
REPO="$SCRATCH/product.git"
git init -q -b main "$SCRATCH/product-src"
git -C "$SCRATCH/product-src" -c user.email=t@example.com -c user.name=T commit -q --allow-empty -m init
git clone -q --bare "$SCRATCH/product-src" "$REPO"
teammate_clone "$SCRATCH/teammate/product"
mkdir -p "$SCRATCH/skills"
PACK="$SCRATCH/pack"
mkdir -p "$PACK/projects/onboard-farm/setup" "$PACK/projects/onboard-farm/fixtures"
cat >"$PACK/pack.json" <<'JSON'
{ "name": "onboard-pack", "projects": [{ "dir": "projects/onboard-farm", "platform": "cli", "slots": 2, "short": "onb" }] }
JSON
cat >"$PACK/projects/onboard-farm/project.json" <<JSON
{
  "name": "onboard-farm",
  "repo_url": "$REPO",
  "default_branch": "main",
  "qa": { "default_profile": "smoke", "profiles": [{ "id": "smoke", "title": "Smoke", "template_id": "qa/default" }] },
  "requires": {
    "tools": [{ "command": "git", "minVersion": "2.0.0", "install": "brew install git" }],
    "env": [{ "name": "ONBOARD_SKILLS_DIR", "scope": "node", "detect": ["$SCRATCH/skills"] }],
    "files": [
      { "path": "fixtures/.env", "sample": "fixtures/.env.sample", "secret": true },
      { "path": "fixtures/settings.json", "sample": "fixtures/settings.sample.json" }
    ]
  }
}
JSON
printf '#!/usr/bin/env bash\n' >"$PACK/projects/onboard-farm/setup/cli.sh"
printf 'TOKEN=changeme\n' >"$PACK/projects/onboard-farm/fixtures/.env.sample"
printf '{"sample":true}\n' >"$PACK/projects/onboard-farm/fixtures/settings.sample.json"
printf 'fixtures/.env\nfixtures/settings.json\n' >"$PACK/.gitignore"
git -C "$PACK" init -q

step "1. clean farmslot init (non-interactive)"
use_home init
ok "init --non-interactive" "$SCRATCH/init.json" \
  init --non-interactive --no-services --no-setup --port 7999 --pack "$PACK" --json
check "$SCRATCH/init.json" 'j.ok && j.packs.length===1 && j.packs[0].failures.length===0 && j.packs[0].slots.join()==="'"$HOST"'-onb-1,'"$HOST"'-onb-2"' \
  "init registered the pack and both slots"
check "$SCRATCH/init.json" 'j.services.detail==="skipped (--no-services)" && j.url==="http://localhost:7999"' \
  "init skipped services and printed the Command Center URL"
check "$SCRATCH/init.json" 'j.prerequisites.some(c=>c.name==="git"&&c.status==="green") && j.prerequisites.some(c=>c.name==="node"&&c.status==="green") && j.prerequisites.every(c=>!["claude","codex","pi"].includes(c.name) || c.detail==="on PATH (sign-in not checked)" || c.detail==="not found on PATH")' \
  "init verified node and git and reports agent CLIs by presence only"
check "$SCRATCH/init.json" '(()=>{const p=j.readiness.projects.find(p=>p.project==="onboard-farm"); const s=Object.fromEntries(p.checks.map(c=>[c.name,c])); return s.git.status==="green" && s.ONBOARD_SKILLS_DIR.status==="yellow" && s.ONBOARD_SKILLS_DIR.fix==="export ONBOARD_SKILLS_DIR='"$SCRATCH"'/skills" && s["fixtures/.env"].status==="green" && s["fixtures/settings.json"].status==="green"})()' \
  "init readiness: tool green, env detected with export fix, sample files scaffolded"
[ -f "$FARMSLOT_HOME/state.json" ] || die "init did not write $FARMSLOT_HOME/state.json"
[ "$(stat -f '%Lp' "$FARMSLOT_PROJECTS_DIR/onboard-farm/fixtures/.env" 2>/dev/null || stat -c '%a' "$FARMSLOT_PROJECTS_DIR/onboard-farm/fixtures/.env")" = "600" ] ||
  die "secret file was not scaffolded 0600"
pass "init wrote state.json in FARMSLOT_HOME and scaffolded the secret 0600"

step "2. project add --adopt into a home without state.json"
use_home adopt
mkdir -p "$FARMSLOT_HOME"
[ ! -e "$FARMSLOT_HOME/state.json" ] || die "adopt home already has state.json"
printf 'wip\n' >"$SCRATCH/teammate/product/notes.txt"
if farmslot project add "$PACK" --adopt "$SCRATCH/teammate/product" --no-setup >"$SCRATCH/refused.log" 2>&1; then
  die "project add adopted a checkout with uncommitted work"
fi
grep -q 'uncommitted or untracked path(s), e.g. notes.txt' "$SCRATCH/refused.log" ||
  die "dirty adoption refused for another reason: $(tail -3 "$SCRATCH/refused.log")"
[ "$(git -C "$SCRATCH/teammate/product" status --porcelain)" = "?? notes.txt" ] ||
  die "the refused checkout was modified"
rm "$SCRATCH/teammate/product/notes.txt"
pass "project add refused a checkout with uncommitted work and left it untouched"
# A commit reachable only from a detached HEAD is on no branch, and a slot reset would drop it.
TEAMMATE="$SCRATCH/teammate/product"
git -C "$TEAMMATE" checkout -q --detach
git -C "$TEAMMATE" -c user.email=t@example.com -c user.name=T commit -q --allow-empty -m wip
DETACHED="$(git -C "$TEAMMATE" rev-parse HEAD)"
if farmslot project add "$PACK" --adopt "$TEAMMATE" --no-setup >"$SCRATCH/refused-detached.log" 2>&1; then
  die "project add adopted a detached HEAD commit that is on no remote"
fi
grep -q 'the commit checked out at HEAD is on no remote' "$SCRATCH/refused-detached.log" ||
  die "detached adoption refused for another reason: $(tail -3 "$SCRATCH/refused-detached.log")"
[ "$(git -C "$TEAMMATE" rev-parse HEAD)" = "$DETACHED" ] || die "the refused detached checkout moved"
git -C "$TEAMMATE" checkout -q main
pass "project add refused a detached HEAD commit on no remote and left it checked out"
ok "project add --adopt" "$SCRATCH/adopt.json" \
  project add "$PACK" --adopt "$SCRATCH/teammate/product" --no-setup --json
check "$SCRATCH/adopt.json" 'j.failures.length===0 && j.action==="add" && j.doctor.ok' \
  "project add --adopt completed without install.sh state"
[ -f "$FARMSLOT_HOME/state.json" ] || die "project add did not initialize state.json"
pool_file="$(ls "$FARMSLOT_POOL_DIR"/*.json)"
check "$pool_file" 'j.slots.find(s=>s.id.endsWith("-onb-1")).repo==="'"$SCRATCH"'/teammate/product"' \
  "slot 1 is the adopted teammate checkout"
slot2="$(node -e 'const j=require(process.argv[1]);console.log(j.slots.find(s=>s.id.endsWith("-onb-2")).repo)' "$pool_file")"
[ -d "$slot2/.git" ] || die "slot 2 was not cloned"
[ ! -s "$slot2/.git/objects/info/alternates" ] || die "slot 2 clone still borrows objects (missing --dissociate)"
pass "slot 2 cloned from the adopted checkout as an independent repo"

step "3. re-add never clobbers operator files; doctor --json reports readiness"
printf 'TOKEN=real-secret\n' >"$FARMSLOT_PROJECTS_DIR/onboard-farm/fixtures/.env"
ok "re-add" "$SCRATCH/readd.json" \
  project add "$PACK" --adopt "$SCRATCH/teammate/product" --no-setup --json
grep -qx 'TOKEN=real-secret' "$FARMSLOT_PROJECTS_DIR/onboard-farm/fixtures/.env" ||
  die "re-add overwrote the operator-filled fixtures/.env"
pass "re-add kept the operator-filled fixtures/.env"
ok "doctor --json" "$SCRATCH/doctor.json" doctor --json
check "$SCRATCH/doctor.json" '(()=>{const r=j.data.readiness; const p=r.projects.find(p=>p.project==="onboard-farm"); return r.projectsDir==="'"$FARMSLOT_PROJECTS_DIR"'" && p.checks.map(c=>c.kind+":"+c.name+":"+c.status).join()==="tool:git:green,env:ONBOARD_SKILLS_DIR:yellow,file:fixtures/.env:green,file:fixtures/settings.json:green" && j.data.sections.some(s=>s.title==="Readiness"&&s.checks.some(c=>c.name==="onboard-farm: env ONBOARD_SKILLS_DIR"&&c.ok&&c.warn&&c.hint==="export ONBOARD_SKILLS_DIR='"$SCRATCH"'/skills"))})()' \
  "doctor --json reports graded readiness with the export fix"
ONBOARD_SKILLS_DIR="$SCRATCH/skills" ok "doctor --json with the env set" "$SCRATCH/doctor-env.json" doctor --json
check "$SCRATCH/doctor-env.json" 'j.data.readiness.projects.find(p=>p.project==="onboard-farm").status==="green"' \
  "doctor --json readiness turns green once the env var is exported"

step "4. interactive farmslot init (real TTY via expect)"
command -v expect >/dev/null || die "expect is required for the interactive stage"
use_home tty
teammate_clone "$SCRATCH/teammate/product-tty"
cat >"$SCRATCH/init.exp" <<EXP
set timeout 120
set stty_init "rows 40 columns 160"
log_file -noappend $SCRATCH/interactive.log
spawn bash -c "cd '$ROOT/apps/command-center' && yarn farmslot init --no-services --no-setup --port 7998; echo INIT_EXIT=\\\$?"
expect "Project pack to add"
send "$PACK\r"
expect "Adopt an existing checkout"
send "y"
expect "Existing checkout directory"
send "$SCRATCH/teammate/product-tty\r"
expect "Project pack to add"
send "\r"
expect "Command Center: http://localhost:7998"
expect eof
EXP
expect "$SCRATCH/init.exp" >/dev/null || die "interactive init did not reach the Command Center summary"
grep -q 'Command Center: http://localhost:7998' "$SCRATCH/interactive.log" || die "no Command Center URL in the interactive log"
grep -q 'INIT_EXIT=0' "$SCRATCH/interactive.log" || die "interactive init did not exit 0"
pass "interactive init prompted for the pack and adoption, printed the Command Center URL and exited 0"
check "$(ls "$FARMSLOT_POOL_DIR"/*.json)" 'j.slots.find(s=>s.id.endsWith("-onb-1")).repo==="'"$SCRATCH"'/teammate/product-tty"' \
  "interactive init adopted the teammate checkout as slot 1"

step "5. existing host pool is reused; uninstall refuses a FARMSLOT_HOME workspace"
use_home reuse
mkdir -p "$FARMSLOT_HOME" "$FARMSLOT_POOL_DIR"
printf '{"machine":"%s","host":"localhost","ssh_user":"me","slots":[]}\n' "$HOST" >"$FARMSLOT_POOL_DIR/$HOST.json"
ok "project add into an existing host pool" "$SCRATCH/reuse.json" project add "$PACK" --no-setup --json
check "$FARMSLOT_HOME/state.json" 'j.pool_file==="'"$FARMSLOT_POOL_DIR/$HOST.json"'" && j.machine==="'"$HOST"'"' \
  "project add reused the host pool the gateway reads"
[ "$(ls "$FARMSLOT_POOL_DIR")" = "$HOST.json" ] || die "a second machine pool was created: $(ls "$FARMSLOT_POOL_DIR")"
check "$FARMSLOT_POOL_DIR/$HOST.json" 'j.slots.filter(s=>s.id.startsWith("'"$HOST"'-onb-")).length===2' \
  "slots registered into the existing host pool"
if farmslot uninstall --dry-run --yes >"$SCRATCH/uninstall.log" 2>&1; then
  die "uninstall did not refuse the FARMSLOT_HOME workspace"
fi
grep -q 'FARMSLOT_HOME workspace using the checkout' "$SCRATCH/uninstall.log" ||
  die "uninstall refused for another reason: $(cat "$SCRATCH/uninstall.log")"
[ -f "$ROOT/package.json" ] || die "checkout was touched"
pass "uninstall refused the FARMSLOT_HOME workspace and left the checkout"

step "6. gateway.doctor readiness on the same home matches the CLI report"
use_home adopt
GATEWAY_LOG="$SCRATCH/gateway.log"
(cd "$ROOT" && GATEWAY_PORT=7995 GATEWAY_HOST=127.0.0.1 FARMSLOT_DISABLE_ORCHESTRATION=1 \
  TSX_TSCONFIG_PATH="$ROOT/services/gateway/tsconfig.json" \
  exec node --import tsx services/gateway/src/index.ts) >"$GATEWAY_LOG" 2>&1 &
GATEWAY_PID=$!
for _ in $(seq 1 120); do
  curl -sf http://127.0.0.1:7995/health >/dev/null && break
  kill -0 "$GATEWAY_PID" 2>/dev/null || die "gateway exited: $(tail -5 "$GATEWAY_LOG")"
  sleep 0.5
done
curl -sf http://127.0.0.1:7995/health >/dev/null || die "gateway did not serve /health"
(cd "$ROOT" && FARMSLOT_GATEWAY=ws://127.0.0.1:7995 node apps/command-center/scripts/cdp.mjs gateway gateway.doctor '{"sectionId":"readiness"}') \
  >"$SCRATCH/gateway-readiness.json" || die "gateway.doctor failed"
node -e '
const gw = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).sections[0].checks;
const cli = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")).data.readiness.projects.find((p) => p.project === "onboard-farm").checks;
const rows = (checks) => checks.map((c) => c.id.replace(/^readiness:/, "")).join();
if (rows(gw) !== rows(cli)) { console.error("rows differ", rows(gw), rows(cli)); process.exit(1); }
for (const c of cli) {
  const g = gw.find((row) => row.id === "readiness:" + c.id);
  // The node-scoped variable is unknown to the gateway: it reads only its own environment.
  const want = c.kind === "env" ? "yellow" : c.status;
  if (!g.detail.startsWith("[" + want + "]")) { console.error("status differs", c, g); process.exit(1); }
  if (c.kind === "env" && !/unknown: the node environment is not readable here/.test(g.detail)) { console.error("node scope not unknown", g); process.exit(1); }
}
console.log("gateway-readiness " + gw.map((g) => g.label + "=" + g.detail.slice(1, g.detail.indexOf("]"))).join("; "));
' "$SCRATCH/gateway-readiness.json" "$SCRATCH/doctor.json" || die "gateway readiness rows do not match the CLI report"
pass "gateway.doctor readiness rows match farmslot doctor --json for the same pack (node env unknown to the gateway)"

printf '\n\033[0;32mPASS onboarding init + adopt (%s)\033[0m\n' "$SCRATCH"
