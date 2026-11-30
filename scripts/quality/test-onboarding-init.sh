#!/usr/bin/env bash
# test-onboarding-init.sh — E2E for install.sh-free onboarding in a throwaway FARMSLOT_HOME.
#
#   1. clean `farmslot init --non-interactive` with a pack that declares requires
#   2. `farmslot project add <pack> --adopt <checkout>` into a second home with no state.json
#   3. re-add keeps operator-filled files; `farmslot doctor --json` reports the same readiness
#   4. interactive `farmslot init` in a real TTY (expect): pack prompt, adopt prompt, summary
#   5. a home whose pool dir already holds this host's pool reuses it; uninstall refuses the home
#
# Runs this checkout's CLI with --no-services/--no-setup: no launchd job, no tmux, no gateway.
# FARMSLOT_HOME, pool and projects dirs all live under the scratch dir; the operator's
# ~/.farmslot* homes and the checkout's pool/ and projects/ are never written.
#
# Usage: test-onboarding-init.sh [scratch-dir]   (a given dir is kept for inspection)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [ $# -gt 0 ]; then
  SCRATCH="$1"
  rm -rf "$SCRATCH"
  mkdir -p "$SCRATCH"
else
  SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/fs-onboarding-init-XXXXXX")"
  trap 'rm -rf "$SCRATCH"' EXIT
fi
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
unset FARMSLOT_WORKSPACE FARMSLOT_HOME FARMSLOT_POOL_DIR FARMSLOT_PROJECTS_DIR FARMSLOT_DATA

step() { printf '\n\033[1m=== %s ===\033[0m\n' "$1"; }
pass() { printf 'PASS %s\n' "$1"; }
die() {
  printf '\033[0;31mFAIL: %s\033[0m\n' "$1"
  exit 1
}
farmslot() { (cd "$ROOT/apps/command-center" && yarn farmslot "$@"); }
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

step "fixture: product repo, teammate checkout, pack with requires"
REPO="$SCRATCH/product.git"
git init -q -b main "$SCRATCH/product-src"
git -C "$SCRATCH/product-src" -c user.email=t@example.com -c user.name=T commit -q --allow-empty -m init
git clone -q --bare "$SCRATCH/product-src" "$REPO"
git clone -q "$REPO" "$SCRATCH/teammate/product"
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
set +e
farmslot init --non-interactive --no-services --no-setup --port 7999 --pack "$PACK" --json \
  >"$SCRATCH/init.json"
init_status=$?
set -e
echo "init exit $init_status"
check "$SCRATCH/init.json" 'j.packs.length===1 && j.packs[0].failures.length===0 && j.packs[0].slots.join()==="'"$(hostname | cut -d. -f1 | tr 'A-Z' 'a-z')"'-onb-1,'"$(hostname | cut -d. -f1 | tr 'A-Z' 'a-z')"'-onb-2"' \
  "init registered the pack and both slots"
check "$SCRATCH/init.json" 'j.services.detail==="skipped (--no-services)" && j.url==="http://localhost:7999"' \
  "init skipped services and printed the Command Center URL"
check "$SCRATCH/init.json" 'j.prerequisites.some(c=>c.name==="git"&&c.status==="green") && j.prerequisites.some(c=>c.name==="node"&&c.status==="green")' \
  "init verified node and git"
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
set +e
farmslot project add "$PACK" --adopt "$SCRATCH/teammate/product" --no-setup --json >"$SCRATCH/adopt.json"
echo "project add exit $?"
set -e
check "$SCRATCH/adopt.json" 'j.failures.length===0 && j.action==="add"' "project add --adopt completed without install.sh state"
[ -f "$FARMSLOT_HOME/state.json" ] || die "project add did not initialize state.json"
pool_file="$(ls "$FARMSLOT_POOL_DIR"/*.json)"
check "$pool_file" 'j.slots.find(s=>s.id.endsWith("-onb-1")).repo==="'"$SCRATCH"'/teammate/product"' \
  "slot 1 is the adopted teammate checkout"
slot2="$(node -e 'const j=require(process.argv[1]);console.log(j.slots.find(s=>s.id.endsWith("-onb-2")).repo)' "$pool_file")"
[ -d "$slot2/.git" ] || die "slot 2 was not cloned"
[ ! -s "$slot2/.git/objects/info/alternates" ] || die "slot 2 clone still borrows objects (missing --dissociate)"
pass "slot 2 cloned from the adopted checkout as an independent repo"

step "3. re-add never clobbers operator files; doctor --json shares readiness"
printf 'TOKEN=real-secret\n' >"$FARMSLOT_PROJECTS_DIR/onboard-farm/fixtures/.env"
farmslot project add "$PACK" --adopt "$SCRATCH/teammate/product" --no-setup --json >"$SCRATCH/readd.json" || true
grep -qx 'TOKEN=real-secret' "$FARMSLOT_PROJECTS_DIR/onboard-farm/fixtures/.env" ||
  die "re-add overwrote the operator-filled fixtures/.env"
pass "re-add kept the operator-filled fixtures/.env"
export ONBOARD_SKILLS_DIR="$SCRATCH/skills"
farmslot doctor --json >"$SCRATCH/doctor.json" || true
check "$SCRATCH/doctor.json" '(()=>{const r=j.data.readiness; const p=r.projects.find(p=>p.project==="onboard-farm"); return r.projectsDir==="'"$FARMSLOT_PROJECTS_DIR"'" && p.status==="green" && j.data.sections.some(s=>s.title==="Readiness"&&s.checks.some(c=>c.name==="onboard-farm: env ONBOARD_SKILLS_DIR"&&c.ok&&!c.warn))})()' \
  "doctor --json readiness turns green once the env var is exported"

step "4. interactive farmslot init (real TTY via expect)"
command -v expect >/dev/null || die "expect is required for the interactive stage"
use_home tty
cat >"$SCRATCH/init.exp" <<EXP
set timeout 120
set stty_init "rows 40 columns 160"
log_file -noappend $SCRATCH/interactive.log
spawn bash -c "cd '$ROOT/apps/command-center' && yarn farmslot init --no-services --no-setup --port 7998"
expect "Project pack to add"
send "$PACK\r"
expect "Adopt an existing checkout"
send "y"
expect "Existing checkout directory"
send "$SCRATCH/teammate/product\r"
expect "Project pack to add"
send "\r"
expect "Command Center: http://localhost:7998"
expect eof
EXP
expect "$SCRATCH/init.exp" >/dev/null || die "interactive init did not reach the Command Center summary"
grep -q 'Command Center: http://localhost:7998' "$SCRATCH/interactive.log" || die "no Command Center URL in the interactive log"
pass "interactive init prompted for the pack and adoption and printed the Command Center URL"
check "$(ls "$FARMSLOT_POOL_DIR"/*.json)" 'j.slots.find(s=>s.id.endsWith("-onb-1")).repo==="'"$SCRATCH"'/teammate/product"' \
  "interactive init adopted the teammate checkout as slot 1"

step "5. existing host pool is reused; uninstall refuses a FARMSLOT_HOME workspace"
use_home reuse
mkdir -p "$FARMSLOT_HOME" "$FARMSLOT_POOL_DIR"
host="$(hostname | cut -d. -f1 | tr 'A-Z' 'a-z')"
printf '{"machine":"%s","host":"localhost","ssh_user":"me","slots":[]}\n' "$host" >"$FARMSLOT_POOL_DIR/$host.json"
farmslot project add "$PACK" --no-setup --json >"$SCRATCH/reuse.json" || true
check "$FARMSLOT_HOME/state.json" 'j.pool_file==="'"$FARMSLOT_POOL_DIR/$host.json"'" && j.machine==="'"$host"'"' \
  "project add reused the host pool the gateway reads"
[ "$(ls "$FARMSLOT_POOL_DIR")" = "$host.json" ] || die "a second machine pool was created: $(ls "$FARMSLOT_POOL_DIR")"
check "$FARMSLOT_POOL_DIR/$host.json" 'j.slots.filter(s=>s.id.startsWith("'"$host"'-onb-")).length===2' \
  "slots registered into the existing host pool"
set +e
farmslot uninstall --dry-run --yes >"$SCRATCH/uninstall.log" 2>&1
uninstall_status=$?
set -e
[ "$uninstall_status" -ne 0 ] && grep -q 'FARMSLOT_HOME workspace using the checkout' "$SCRATCH/uninstall.log" ||
  die "uninstall did not refuse the FARMSLOT_HOME workspace: $(cat "$SCRATCH/uninstall.log")"
[ -f "$ROOT/package.json" ] || die "checkout was touched"
pass "uninstall refused the FARMSLOT_HOME workspace and left the checkout"

printf '\n\033[0;32mPASS onboarding init + adopt (%s)\033[0m\n' "$SCRATCH"
