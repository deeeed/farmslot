#!/bin/bash
# sync-fixtures.sh — Apply project fixtures to a slot.
# Reads fixture mappings from projects/<name>/project.json.
#
# Usage:
#   sync-fixtures.sh --slot <id>    # apply fixtures from projects/<project>/fixtures/ to slot repo
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

SLOT_ID=""
NODE_SUPPORT_DIR=""

# Shell-side mirror of DOMAIN_NAME_RE / isValidDomainName in @farmslot/protocol
# (packages/protocol/src/contracts/runs.ts) — the single contract for domain
# names. The value lands in sed replacement text and in fixture paths, so
# anything outside this allowlist (path separators, sed metacharacters,
# quotes, spaces) must be rejected here, not sanitized downstream.
DOMAIN_NAME_RE='^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$'
# Held in a variable: a literal ~ in a [[ =~ ]] pattern is tilde-expanded.
NODE_SUPPORT_DIR_RE='^(/|~/)[A-Za-z0-9._/~+@:-]*$'

while [[ $# -gt 0 ]]; do
  case "$1" in
    --slot)      SLOT_ID="$2"; shift 2 ;;
    --flow-type) export FLOW_TYPE="$2"; shift 2 ;;
    --app)       export APP="$2"; shift 2 ;;
    --domain)
      # bash [[ =~ ]] anchors ^/$ to the WHOLE string — grep (even -x) is
      # line-based, so a newline-embedded value like $'blue\nEVIL' would pass
      # on its first line and smuggle the rest into sed/paths.
      if ! [[ "$2" =~ $DOMAIN_NAME_RE ]]; then
        echo "FAIL: invalid --domain '$2' — must be a lowercase slug (a-z, 0-9, '._-', no leading/trailing punctuation)" >&2
        exit 1
      fi
      export DOMAIN="$2"; shift 2 ;;
    --node-support-dir)
      # Substituted into sed replacement text and fixture bodies: an absolute or
      # ~/ path without the sed delimiter, quotes or control characters.
      if ! [[ "$2" =~ $NODE_SUPPORT_DIR_RE ]]; then
        echo "FAIL: invalid --node-support-dir '$2' — must be an absolute or ~/ path" >&2
        exit 1
      fi
      NODE_SUPPORT_DIR="$2"; shift 2 ;;
    *)           echo "Unknown arg: $1"; exit 1 ;;
  esac
done

# --- Apply fixtures to a slot ---
if [ -n "${SLOT_ID}" ]; then
  echo "=== Applying fixtures to slot ${SLOT_ID} ==="

  source "${SCRIPT_DIR}/lib/slot-common.sh"
  load_slot_vars "$SLOT_ID"
  check_slot_enabled || exit 0
  load_project_config || { echo "FAIL: no project config for ${PROJECT_NAME}"; exit 1; }

  # Custom slots default to custom flow type for fixture composition
  if [ "$(get_slot_mode)" = "custom" ]; then
    export FLOW_TYPE="${FLOW_TYPE:-custom}"
  fi

  LOCAL_HOSTNAME=$(hostname)

  # Detect if slot is on this machine
  is_local_slot=false
  is_local "$HOST" "$MACHINE" && is_local_slot=true

  # farmslot_dir: local = repo root, remote = agent deployment dir (matches gateway REMOTE_FARMSLOT_DIR)
  if [ "$is_local_slot" = true ]; then
    FARMSLOT_DIR="${PROJECT_DIR}"
  else
    FARMSLOT_DIR="$(expand_slot_template '{{farmslot_dir}}')" || exit 1
  fi

  echo "  host:     ${SSH_TARGET} $([ "$is_local_slot" = true ] && echo '(local)')"
  echo "  repo:     ${REMOTE_REPO}"
  echo "  project:  ${PROJECT_NAME}"

  # Reuse a single SSH connection across every ssh/scp/rsync for remote slots.
  # Without this, each per-file copy spawns a fresh TCP+TLS handshake to the
  # node (~2-3s cold on WAN); the prepare-fixture step has ~40 SSH round trips
  # and used to tip past the gateway's fixtures timeout. ControlPersist keeps
  # the master around for follow-up phases (deps, preflight) that re-enter this
  # script with the same target.
  SSH_MUX_OPTS=()
  SSH_MUX_E=""
  if [ "$is_local_slot" != true ]; then
    # ControlPath must stay under the Unix-socket path limit (104 bytes on
    # macOS/Darwin, 108 on Linux). Default $TMPDIR on macOS is
    # /var/folders/<2>/<24>/T/ — over 40 chars before we add cm-%C (another
    # 40-char SHA), which overflows and makes every ssh fail with exit 255.
    # Stay under /tmp/ to keep total path short.
    SSH_CTL_DIR="$(mktemp -d /tmp/fs-ssh.XXXXXX)"
    SSH_CTL_PATH="${SSH_CTL_DIR}/cm-%C"
    trap 'rm -rf "${SSH_CTL_DIR}"' EXIT
    SSH_MUX_OPTS=("${SSH_CONNECT_OPTS[@]}" -o ControlMaster=auto -o "ControlPath=${SSH_CTL_PATH}" -o ControlPersist=60)
    SSH_MUX_E="${RSYNC_SSH} -o ControlMaster=auto -o ControlPath=${SSH_CTL_PATH} -o ControlPersist=60"
  fi

  sh_quote() {
    printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
  }

  # Helper: copy file to slot (preserves exec bit on *.sh, preserves restrictive 0600
  # permissions on private overrides, and refuses symlinks escaping REMOTE_REPO).
  copy_to_slot() {
    local src="$1" dst="$2"
    local is_private=0
    if python3 -I -c 'import os,sys; sys.exit(0 if (os.stat(sys.argv[1]).st_mode & 0o077) == 0 else 1)' "$src"; then
      is_private=1
    fi
    if [ "$is_local_slot" = true ]; then
      python3 -I -c '
import os, sys
repo = os.path.realpath(sys.argv[1])
dst = sys.argv[2]
parent = os.path.dirname(dst)
cur = parent
while cur and not os.path.exists(cur):
    nxt = os.path.dirname(cur)
    if nxt == cur:
        break
    cur = nxt
real_cur = os.path.realpath(cur)
if real_cur != repo and not real_cur.startswith(repo + os.sep):
    print(f"[FAIL] Fixture destination parent escapes checkout {repo}: {dst}", file=sys.stderr)
    sys.exit(1)
if os.path.islink(dst):
    real_dst = os.path.realpath(dst)
    if real_dst != repo and not real_dst.startswith(repo + os.sep):
        print(f"[FAIL] Fixture destination symlink escapes checkout {repo}: {dst}", file=sys.stderr)
        sys.exit(1)
' "$REMOTE_REPO" "$dst"
      mkdir -p "$(dirname "$dst")"
      if [ "$is_private" -eq 1 ]; then
        rm -f "$dst"
        if [[ "$dst" == *.sh ]]; then
          install -m 700 "$src" "$dst"
        else
          install -m 600 "$src" "$dst"
        fi
      else
        cp "$src" "$dst"
        if [[ "$dst" == *.sh ]]; then chmod +x "$dst"; fi
      fi
    else
      local q_dir q_dst
      q_dir="$(sh_quote "$(dirname "$dst")")"
      q_dst="$(sh_quote "$dst")"
      # Don't redirect ssh stderr — swallowing it has hidden 255-class failures
      # (e.g. ControlPath > 104 bytes) for hours of debugging. Let real errors
      # land in the prepare log.
      ssh -n "${SSH_MUX_OPTS[@]}" -o BatchMode=yes "${SSH_TARGET}" "mkdir -p ${q_dir}"
      if [ "$is_private" -eq 1 ]; then
        ssh -n "${SSH_MUX_OPTS[@]}" -o BatchMode=yes "${SSH_TARGET}" "rm -f ${q_dst} && umask 077 && : > ${q_dst}"
      fi
      scp -q "${SSH_MUX_OPTS[@]}" "$src" "${SSH_TARGET}:${dst}"
      if [ "$is_private" -eq 1 ]; then
        if [[ "$dst" == *.sh ]]; then
          ssh -n "${SSH_MUX_OPTS[@]}" -o BatchMode=yes "${SSH_TARGET}" "chmod 700 ${q_dst}"
        else
          ssh -n "${SSH_MUX_OPTS[@]}" -o BatchMode=yes "${SSH_TARGET}" "chmod 600 ${q_dst}"
        fi
      elif [[ "$dst" == *.sh ]]; then
        ssh -n "${SSH_MUX_OPTS[@]}" -o BatchMode=yes "${SSH_TARGET}" "chmod +x ${q_dst}"
      fi
    fi
  }

  # Helper: when a fixture dst is a tracked-upstream file, mark it
  # `skip-worktree` so the forced fixture patch doesn't show up in `git status`
  # during the worker session, and emit a `[WARN] forced fixture patch` line
  # so the project author sees what happened. Forced patches are intentional
  # (e.g. layering CLAUDE.md on top of upstream) but used to brick the next
  # prepare because the flag persisted across runs and broke
  # `git reset --hard <ref>` ("Entry not uptodate. Cannot merge.").
  # That part is now handled at the prepare side: slot.prepare clears every
  # skip-worktree / assume-unchanged flag before its reset chain (see PR #26).
  #
  # SSH path uses a TRACKED/UNTRACKED sentinel and checks the ssh exit code
  # separately so an infra failure (ssh / cd / git missing) is never silently
  # treated as "not tracked".
  mark_forced_patch_if_tracked() {
    local dst="$1"
    if [ "$is_local_slot" = true ]; then
      if git -C "$REMOTE_REPO" ls-files --error-unmatch "$dst" >/dev/null 2>&1; then
        if ! git -C "$REMOTE_REPO" update-index --skip-worktree "$dst"; then
          echo "[FAIL] Could not set skip-worktree on '${dst}' in ${REMOTE_REPO}." >&2
          exit 1
        fi
        echo "  [WARN] forced fixture patch onto tracked upstream file '${dst}' — visible to worker, reset by next prepare." >&2
      fi
    else
      local result q_repo q_dst
      q_repo="$(sh_quote "$REMOTE_REPO")"
      q_dst="$(sh_quote "$dst")"
      if ! result=$(ssh -n "${SSH_MUX_OPTS[@]}" -o BatchMode=yes "${SSH_TARGET}" "cd ${q_repo} && (git ls-files --error-unmatch -- ${q_dst} >/dev/null 2>&1 && echo TRACKED || echo UNTRACKED)" 2>&1); then
        echo "[FAIL] SSH check for fixture dst '${dst}' failed on ${SSH_TARGET}: ${result}" >&2
        exit 1
      fi
      # UNTRACKED must come first — it is a superstring of TRACKED, so the
      # reverse order would treat every untracked file as tracked and run
      # update-index --skip-worktree against paths git doesn't know (exit 128).
      case "$result" in
        *UNTRACKED*) ;;
        *TRACKED*)
          local mark
          if ! mark=$(ssh -n "${SSH_MUX_OPTS[@]}" -o BatchMode=yes "${SSH_TARGET}" "cd ${q_repo} && git update-index --skip-worktree -- ${q_dst}" 2>&1); then
            echo "[FAIL] Could not set skip-worktree on '${dst}' in ${REMOTE_REPO} on ${SSH_TARGET}: ${mark}" >&2
            exit 1
          fi
          echo "  [WARN] forced fixture patch onto tracked upstream file '${dst}' on ${SSH_TARGET} — visible to worker, reset by next prepare." >&2
          ;;
        *)
          echo "[FAIL] Unexpected SSH response checking fixture dst '${dst}' on ${SSH_TARGET}: ${result}" >&2
          exit 1
          ;;
      esac
    fi
  }

  # Render every template/compose fixture in a single pass. The variant/include
  # selection + render loop lives in @farmslot/slot-config (computeFixturePlan),
  # shared with the gateway — one node start instead of one per template/include
  # (~0.3s each, ~40 on the largest packs). The plan renders each destination
  # into a stage file and lists "<dst>\t<staged-file>" in the manifest; the
  # remote copy + skip-worktree marking below stay shell edges. The plan streams
  # [PLAN]/[SKIP]/[WARN] lines; [OK] is printed here, after each copy lands, so a
  # failed scp/update-index never leaves a log claiming a file was installed.
  # The gateway's slot check, reopen, and preflight read the instance-scoped record to judge
  # fixtures in the context this sync installed them in. One sync per slot at a time per farm
  # instance, so a record always describes the bytes of the sync that wrote it. The lock is a
  # symlink naming "<pid>|<lstart>" and updated under an fcntl.flock meta lock so stale locks
  # (including recycled PIDs) are reclaimed atomically with zero leaked FDs into ssh masters.
  IFS=$'\t' read -r FIXTURE_SYNC_DIR FIXTURE_SYNC_RECORD FIXTURE_SYNC_LOCK < <("$FARMSLOT_CLI" internal fixture-sync-paths "$SLOT_ID")
  FIXTURE_SYNC_GEN="$$-$(date +%s)-${RANDOM}"
  mkdir -p "$FIXTURE_SYNC_DIR"
  fixture_sync_lock_op() {
    python3 -I -c '
import errno, fcntl, os, subprocess, sys
op, lock_path, pid_str = sys.argv[1], sys.argv[2], sys.argv[3]
meta_path = lock_path + ".meta"
def proc_lstart(pid):
    try:
        res = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True, check=False)
        return res.stdout.strip() if res.returncode == 0 else ""
    except OSError:
        return ""
def alive(pid):
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError as e:
        return e.errno != errno.ESRCH
def holder_matches(holder):
    if not holder:
        return False
    pid_part, sep, recorded_start = holder.partition("|")
    if not pid_part.isdigit():
        return False
    pid = int(pid_part)
    if not alive(pid):
        return False
    if sep and recorded_start:
        return proc_lstart(pid) == recorded_start
    return True
fd = os.open(meta_path, os.O_CREAT | os.O_RDWR, 0o600)
try:
    fcntl.flock(fd, fcntl.LOCK_EX)
    my_start = proc_lstart(int(pid_str))
    my_token = f"{pid_str}|{my_start}" if my_start else pid_str
    if op == "acquire":
        try:
            holder = os.readlink(lock_path)
        except OSError:
            holder = ""
        if holder_matches(holder):
            print(holder.partition("|")[0])
            sys.exit(1)
        staged = f"{lock_path}.stage-{pid_str}"
        try:
            os.unlink(staged)
        except FileNotFoundError:
            pass
        os.symlink(my_token, staged)
        try:
            os.replace(staged, lock_path)
        except Exception:
            try:
                os.unlink(staged)
            except FileNotFoundError:
                pass
            raise
    elif op == "release":
        try:
            current = os.readlink(lock_path)
            if current == my_token or current == pid_str:
                os.unlink(lock_path)
        except FileNotFoundError:
            pass
finally:
    os.close(fd)
' "$1" "$FIXTURE_SYNC_LOCK" "$$"
  }
  # Validate the effective DOMAIN (whether passed via --domain or inherited from slot env)
  # using the same published DOMAIN_NAME_RE grammar before writing any fixtures or record.
  if [ -n "${DOMAIN:-}" ] && ! [[ "$DOMAIN" =~ $DOMAIN_NAME_RE ]]; then
    echo "[FAIL] Invalid domain '${DOMAIN}' — must be a lowercase slug (a-z, 0-9, '._-', no leading/trailing punctuation)" >&2
    exit 1
  fi
  STAGED_SYNC_DIRS=()
  STAGED_SYNC_DSTS=()
  STAGED_SYNC_LABELS=()
  release_fixture_sync_lock() {
    local d
    if [ "${#STAGED_SYNC_DIRS[@]}" -gt 0 ]; then
      for d in "${STAGED_SYNC_DIRS[@]}"; do
        [ -n "$d" ] && rm -rf "$d"
      done
    fi
    if [ -n "${FIXTURE_STAGE:-}" ]; then rm -rf "$FIXTURE_STAGE"; fi
    if [ -n "${FIXTURE_MANIFEST:-}" ]; then rm -f "$FIXTURE_MANIFEST"; fi
    fixture_sync_lock_op release 2>/dev/null || true
    if [ -n "${SSH_CTL_DIR:-}" ]; then rm -rf "$SSH_CTL_DIR"; fi
  }
  if ! holder="$(fixture_sync_lock_op acquire)"; then
    echo "[FAIL] Another fixture sync for slot ${SLOT_ID} is running (pid ${holder}). Next: rerun after it finishes." >&2
    exit 1
  fi
  trap release_fixture_sync_lock EXIT
  # Atomic replace, so a reader never sees a half-written record.
  write_fixture_sync_record() {
    python3 -I -c '
import json, os, sys
state, domain, gen, node_support, target = sys.argv[1:6]
payload = {"state": state, "domain": domain or None, "generation": gen}
if node_support:
    payload["nodeSupportDir"] = node_support
tmp = f"{target}.{os.getpid()}"
with open(tmp, "w", encoding="utf-8") as fh:
    fh.write(json.dumps(payload, separators=(",", ":")) + "\n")
os.replace(tmp, target)
' "$1" "${DOMAIN:-}" "$FIXTURE_SYNC_GEN" "${NODE_SUPPORT_DIR:-}" "$FIXTURE_SYNC_RECORD"
  }
  FIXTURE_STAGE=$(mktemp -d)
  FIXTURE_MANIFEST=$(mktemp)
  "$FARMSLOT_CLI" internal fixture-plan "$SLOT_ID" \
    ${FLOW_TYPE:+--flow-type "$FLOW_TYPE"} \
    ${APP:+--app "$APP"} \
    ${DOMAIN:+--domain "$DOMAIN"} \
    ${NODE_SUPPORT_DIR:+--node-support-dir "$NODE_SUPPORT_DIR"} \
    --stage "$FIXTURE_STAGE" --manifest "$FIXTURE_MANIFEST" || {
      fixture_status=$?
      exit "$fixture_status"
    }

  # Stage and render every directory fixture locally BEFORE publishing "applying" or
  # mutating any file in the slot checkout, so a staging/render error preserves the
  # previous applied record intact.
  DIR_COUNT=$(echo "$PROJECT_JSON" | python3 -c "import json,sys; print(len(json.load(sys.stdin).get('fixtures',{}).get('directories',[])))")
  if [ "$DIR_COUNT" -gt 0 ]; then
  for i in $(seq 0 $((DIR_COUNT - 1))); do
    DIR_SRC=$(echo "$PROJECT_JSON" | python3 -c "import json,sys; print(json.load(sys.stdin)['fixtures']['directories'][$i]['src'])")
    DIR_DST=$(echo "$PROJECT_JSON" | python3 -c "import json,sys; print(json.load(sys.stdin)['fixtures']['directories'][$i]['dst'])")
    DIR_DST=$(expand_slot_template "$DIR_DST")

    LOCAL_DIR="${PROJECT_FIXTURES_DIR}/${DIR_SRC}"
    if [ ! -d "$LOCAL_DIR" ]; then
      # The shared fixture planner admitted this required source before copies
      # began. If it disappeared meanwhile, refuse instead of claiming success.
      echo "  [FAIL] Required fixture directory ${DIR_SRC} disappeared after planning" >&2
      exit 1
    fi

    # Build exclude args
    EXCLUDE_ARGS=""
    EXCLUDE_COUNT=$(echo "$PROJECT_JSON" | python3 -c "import json,sys; print(len(json.load(sys.stdin)['fixtures']['directories'][$i].get('exclude',[])))")
    if [ "$EXCLUDE_COUNT" -gt 0 ]; then
    for exc_i in $(seq 0 $((EXCLUDE_COUNT - 1))); do
      EXC_PAT=$(echo "$PROJECT_JSON" | python3 -c "import json,sys; print(json.load(sys.stdin)['fixtures']['directories'][$i]['exclude'][$exc_i])")
      EXCLUDE_ARGS="${EXCLUDE_ARGS} --exclude='${EXC_PAT}'"
    done
    fi

    # Stage locally first, then render via the shared slot-config renderer so directory
    # fixtures expand per-slot vars, domain, and node_support_dir identically to templates.
    STAGED_DIR=$(mktemp -d)
    STAGED_SYNC_DIRS+=("$STAGED_DIR")
    STAGED_SYNC_DSTS+=("${REMOTE_REPO}/${DIR_DST}")
    STAGED_SYNC_LABELS+=("${DIR_DST}")
    eval rsync -a ${EXCLUDE_ARGS} "'${LOCAL_DIR}/'" "'${STAGED_DIR}/'"
    "$FARMSLOT_CLI" internal render-fixture-dir "$SLOT_ID" "$STAGED_DIR" \
      ${DOMAIN:+--domain "$DOMAIN"} \
      --farmslot-dir "$FARMSLOT_DIR" \
      --node-support-dir "${NODE_SUPPORT_DIR:-$FARMSLOT_DIR}"
  done
  fi

  # Local planning and staging all succeeded. From here copies mutate the slot checkout:
  # mark "applying" immediately before the first write until every copy lands.
  write_fixture_sync_record applying

  # Install directories BEFORE template/override files so an explicit template fixture or
  # slot fixture_override always takes final precedence and can never be clobbered by a
  # later directory rsync.
  if [ "${#STAGED_SYNC_DIRS[@]}" -gt 0 ]; then
  for i in $(seq 0 $((${#STAGED_SYNC_DIRS[@]} - 1))); do
    STAGED_DIR="${STAGED_SYNC_DIRS[$i]}"
    REMOTE_DST="${STAGED_SYNC_DSTS[$i]}"
    DIR_DST="${STAGED_SYNC_LABELS[$i]}"
    if [ "$is_local_slot" = true ]; then
      mkdir -p "$REMOTE_DST"
      rsync -a "$STAGED_DIR/" "$REMOTE_DST/"
    else
      ssh -n "${SSH_MUX_OPTS[@]}" -o BatchMode=yes "${SSH_TARGET}" "mkdir -p '${REMOTE_DST}'" 2>/dev/null
      rsync -az -e "${SSH_MUX_E:-ssh}" "$STAGED_DIR/" "${SSH_TARGET}:${REMOTE_DST}/"
    fi
    echo "  [OK] ${DIR_DST}/ (directory)"
  done
  fi

  # Apply planned templates and slot overrides last so explicit overrides always win.
  while IFS=$'\t' read -r TPL_DST STAGED_FILE; do
    [ -z "$TPL_DST" ] && continue
    copy_to_slot "$STAGED_FILE" "${REMOTE_REPO}/${TPL_DST}"
    mark_forced_patch_if_tracked "$TPL_DST"
    # set -e aborts before this on any copy/mark failure, so [OK] only prints
    # once the file is actually installed.
    echo "  [OK] ${TPL_DST}"
  done < "$FIXTURE_MANIFEST"

  write_fixture_sync_record applied

  echo ""
  echo "Slot ${SLOT_ID} fixtures synced to ${REMOTE_REPO}"
fi

if [ -z "${SLOT_ID}" ]; then
  echo "Usage:"
  echo "  sync-fixtures.sh --slot <id> --flow-type <type>  # apply fixtures to slot"
  echo ""
  echo "Options:"
  echo "  --slot <id>          Slot to sync fixtures for"
  echo "  --flow-type <type>   Flow type for compose variants (e.g. fix-bug, new-feature, review-pr, personal, default)"
  echo "  --app <path>         Project-specific app selector for template substitution"
  echo "  --domain <name>      Domain overlay name for compose variants + {{domain}} substitution"
  echo "  --node-support-dir <path>  Selected node-support bundle for {{node_support_dir}} (default: farmslot_dir)"
  exit 1
fi

exit 0
