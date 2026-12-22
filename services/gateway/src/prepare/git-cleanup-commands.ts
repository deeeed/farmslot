import { UNLOCK_STALE_INDEX_LOCK_COMMAND } from './stale-index-lock.js';

// Clear index flags left by fixture sync without using xargs, so tracked paths
// containing spaces are preserved and any per-path update failure propagates.
export const CLEAR_INDEX_FLAGS_COMMAND = `paths=$(git -c core.quotePath=false ls-files -v | awk '/^[hsmrckS] / { print substr($0, 3) }'); flag_status=0; if [ -n "$paths" ]; then printf '%s\\n' "$paths" | while IFS= read -r path; do [ -n "$path" ] || continue; git update-index --no-skip-worktree -- "$path" || exit $?; done || flag_status=$?; if [ "$flag_status" -eq 0 ]; then printf '%s\\n' "$paths" | while IFS= read -r path; do [ -n "$path" ] || continue; git update-index --no-assume-unchanged -- "$path" || exit $?; done || flag_status=$?; fi; fi; [ "$flag_status" -eq 0 ]`;

/** The stale-lock guard, then an index refresh that never fails the command. */
export const REFRESH_INDEX_AND_UNLOCK_COMMAND = `${UNLOCK_STALE_INDEX_LOCK_COMMAND}; git update-index --refresh -q || true`;

// `git fetch --prune` can leave per-ref lock files under refs/remotes/origin
// after an interrupted refresh. Clear only old, unowned locks; otherwise leave
// them for git to report so a live fetch is never disturbed.
export const REFRESH_REMOTE_REF_LOCKS_COMMAND = `now=$(date +%s); cleanup_git_lock() { lock="$1"; [ -f "$lock" ] || return 0; mtime=$(stat -f %m "$lock" 2>/dev/null) || mtime=$(stat -c %Y "$lock" 2>/dev/null || echo "$now"); if [ $((now - mtime)) -gt 30 ] && command -v lsof >/dev/null 2>&1 && ! lsof "$lock" >/dev/null 2>&1; then rm -f "$lock"; fi; }; remote_refs_dir=$(git rev-parse --git-path refs/remotes/origin 2>/dev/null || echo .git/refs/remotes/origin); if [ -d "$remote_refs_dir" ]; then find "$remote_refs_dir" -type f -name '*.lock' -print | while IFS= read -r lock; do cleanup_git_lock "$lock"; done; fi; packed_refs_lock=$(git rev-parse --git-path packed-refs.lock 2>/dev/null || echo .git/packed-refs.lock); cleanup_git_lock "$packed_refs_lock"`;

/** Prefix of the one-line notes the fetch maintenance commands print; see {@link gitMaintenanceNotes}. */
export const GIT_MAINTENANCE_NOTE = 'farmslot-git-maintenance:';

/** Prefix of expected-state lines that stay in the command output only. */
const GIT_MAINTENANCE_DEBUG = 'farmslot-git-maintenance-debug:';

// A killed fetch or repack leaves objects/pack/tmp_{pack,idx,rev}_* behind, and git prunes them
// only in a gc. Candidates are files untouched for an hour; lsof runs only when there are any.
// It fails closed: a candidate is removed only when lsof's own listing names the pack directory
// (held as the listing shell's cwd, which proves lsof ran and spells the path the same way), its
// status is 0 or 1, and no process holds that file. It never fails the command it precedes.
export const REMOVE_STALE_TMP_PACKS_COMMAND = `pack_dir=$(git rev-parse --git-path objects/pack 2>/dev/null) && pack_dir=$(cd "$pack_dir" 2>/dev/null && pwd -P) && stale_packs=$(find "$pack_dir" -maxdepth 1 -type f \\( -name 'tmp_pack_*' -o -name 'tmp_idx_*' -o -name 'tmp_rev_*' \\) -mmin +60 -print 2>/dev/null) && [ -n "$stale_packs" ] && if ! command -v lsof >/dev/null 2>&1; then echo "${GIT_MAINTENANCE_NOTE} kept stale tmp packs: lsof is not available"; else open_files=$(cd "$pack_dir" && lsof -Fn +d "$pack_dir" 2>/dev/null; echo "lsof-status=$?"); lsof_status=$(printf '%s\\n' "$open_files" | sed -n 's/^lsof-status=//p'); if { [ "$lsof_status" != 0 ] && [ "$lsof_status" != 1 ]; } || ! printf '%s\\n' "$open_files" | grep -qxF "n$pack_dir"; then echo "${GIT_MAINTENANCE_NOTE} kept stale tmp packs: the open-file check did not complete"; else removed=$({ printf '%s\\n' "$open_files"; echo '--stale--'; printf '%s\\n' "$stale_packs"; } | awk 'seen { if (!($0 in held)) print; next } $0 == "--stale--" { seen = 1; next } substr($0, 1, 1) == "n" { held[substr($0, 2)] = 1 }' | while IFS= read -r tmp_pack; do rm -f "$tmp_pack" && echo removed; done | wc -l | tr -d ' '); if [ "$removed" = 1 ]; then echo "${GIT_MAINTENANCE_NOTE} removed 1 stale tmp pack"; elif [ "$removed" -gt 1 ]; then echo "${GIT_MAINTENANCE_NOTE} removed $removed stale tmp packs"; fi; fi; fi; true`;

// Farm commands pass gc.auto=0 and maintenance.auto=false through withFarmGitConfig, but git a
// worker runs in the slot doesn't, so its auto-maintenance can start background repacks. The slot
// repo's own config turns it off and drops any `git maintenance register` schedule for it. It
// reads the repo-local value first, so a slot already set writes nothing. A linked worktree shares
// its config with every worktree of that repository (the farm checkout, for one), so its config is
// left as it is; that expected state prints only a debug line, which no caller surfaces.
export const DISABLE_AUTO_MAINTENANCE_COMMAND = `repo_paths=$(git rev-parse --git-dir --git-common-dir --show-toplevel 2>/dev/null) && git_dir=$(cd "$(printf '%s\\n' "$repo_paths" | sed -n 1p)" 2>/dev/null && pwd -P) && common_dir=$(cd "$(printf '%s\\n' "$repo_paths" | sed -n 2p)" 2>/dev/null && pwd -P) && maintained_repo=$(printf '%s\\n' "$repo_paths" | sed -n 3p) && if [ "$git_dir" != "$common_dir" ]; then echo "${GIT_MAINTENANCE_DEBUG} config left unchanged: this linked worktree shares it with $common_dir"; else [ "$(git config --local --get maintenance.auto)" = false ] || git config --local maintenance.auto false 2>/dev/null || echo "${GIT_MAINTENANCE_NOTE} could not set maintenance.auto=false"; [ "$(git config --local --get gc.auto)" = 0 ] || git config --local gc.auto 0 2>/dev/null || echo "${GIT_MAINTENANCE_NOTE} could not set gc.auto=0"; git config --global --get-all maintenance.repo 2>/dev/null | grep -qxF "$maintained_repo" && { git maintenance unregister 2>/dev/null || echo "${GIT_MAINTENANCE_NOTE} could not unregister git maintenance for $maintained_repo"; }; fi; true`;

/**
 * Prepare's fetches that start a branch refresh (current branch, default branch, both replay
 * fetches): git's own auto-maintenance off, then stale temporary packs. Most later fetches in the
 * same prepare follow one of these; a replay whose branch is already on origin skips the replay
 * base fetch, so its integration fetch can run without one.
 */
export const FETCH_MAINTENANCE_COMMAND = `${DISABLE_AUTO_MAINTENANCE_COMMAND}; ${REMOVE_STALE_TMP_PACKS_COMMAND}`;

/** Before a fetch: stale remote ref locks, git's own auto-maintenance off, stale temporary packs. */
export const PRE_FETCH_CLEANUP_COMMAND = `${REFRESH_REMOTE_REF_LOCKS_COMMAND}; ${FETCH_MAINTENANCE_COMMAND}`;

/** Hours between two remote prunes of one slot repo. */
export const REMOTE_PRUNE_INTERVAL_HOURS = 24;
/** Hours before a failed remote prune is tried again. */
export const REMOTE_PRUNE_RETRY_HOURS = 1;
/**
 * A remote ref is deleted only once it has been seen stale for this long: a replay of a
 * squash-merged PR resolves a start ref given as a SHA through any remote ref that holds it.
 */
export const REMOTE_PRUNE_MIN_STALE_DAYS = 14;
/** Minutes taken off each prune window, so the hourly pass reaching a slot early still runs it. */
export const REMOTE_PRUNE_MARGIN_MINUTES = 5;
/** Exit status of a prune that could not list origin or delete refs; the caller backs off. */
export const REMOTE_PRUNE_FAILED_EXIT = 3;

// The prune's shell, in named parts. `$git_dir`/`$common_dir` are absolute, `$stamp` holds `ok` or
// `failed`, `$seen` holds `<ref> <first-seen epoch>` per stale ref.
const PRUNE_LOCATE = `export LC_ALL=C; repo_paths=$(git rev-parse --git-dir --git-common-dir 2>&1) || { echo "${GIT_MAINTENANCE_NOTE} remote prune failed: $(printf '%s\\n' "$repo_paths" | tail -n 1)"; exit ${REMOTE_PRUNE_FAILED_EXIT}; }; git_dir=$(cd "$(printf '%s\\n' "$repo_paths" | sed -n 1p)" && pwd -P) && common_dir=$(cd "$(printf '%s\\n' "$repo_paths" | sed -n 2p)" && pwd -P) || { echo "${GIT_MAINTENANCE_NOTE} remote prune failed: could not resolve the git dir"; exit ${REMOTE_PRUNE_FAILED_EXIT}; }; stamp="$git_dir/farmslot-remote-prune.stamp"; seen="$git_dir/farmslot-remote-prune.seen"; prune_err="$git_dir/farmslot-remote-prune.err"; rm -f "$prune_err"`;
const pruneWindowSkip = (minutes: number, retryMinutes: number) =>
  `state=$(cat "$stamp" 2>/dev/null); if { [ "$state" = ok ] && [ -n "$(find "$stamp" -mmin -${minutes} 2>/dev/null)" ]; } || { [ "$state" = failed ] && [ -n "$(find "$stamp" -mmin -${retryMinutes} 2>/dev/null)" ]; }; then exit 0; fi`;
const PRUNE_FAIL = (why: string) =>
  `{ printf failed > "$stamp"; echo "${GIT_MAINTENANCE_NOTE} remote prune failed: ${why}"; rm -f "$prune_err"; exit ${REMOTE_PRUNE_FAILED_EXIT}; }`;
// A listing with no worktree entry fails closed: the shared-dir check can't be trusted without one.
const PRUNE_SHARED_SKIP = `worktrees=$(git worktree list --porcelain 2>"$prune_err") || ${PRUNE_FAIL('$(tail -n 1 "$prune_err")')}; live_worktrees=$(printf '%s\\n' "$worktrees" | awk '/^worktree /{n++} /^prunable/{p++} END{if (n < 1) exit 1; print n-p}') || ${PRUNE_FAIL('git worktree list showed no worktree')}; if [ "$git_dir" != "$common_dir" ] || [ "$live_worktrees" -gt 1 ]; then rm -f "$prune_err"; echo "${GIT_MAINTENANCE_DEBUG} remote prune skipped: $common_dir is shared by $live_worktrees worktrees"; exit 0; fi`;
// Local refs are read before origin is listed: a ref a concurrent fetch writes later is absent
// from the plan, and each delete names the value it was read with.
const PRUNE_LIST = `local_refs=$(git for-each-ref --format='ref %(refname) %(objectname)' refs/remotes/origin; cd "$common_dir" && find refs/remotes/origin -type f 2>/dev/null | sed 's/^/loose /'); live_heads=$(git ls-remote --heads origin 2>"$prune_err") || ${PRUNE_FAIL('$(tail -n 1 "$prune_err")')}; [ -n "$live_heads" ] || ${PRUNE_FAIL('origin listed no branches')}`;
// Plans the deletes. A ref is a candidate when origin has no branch of its name. On APFS, names that
// differ only in case share a loose file and a lock: a candidate whose case group has another name
// is kept while any of the group is loose, and only one of the group goes per pass.
const pruneAwk = (minStaleSeconds: number) =>
  `awk -v now="$(date +%s)" -v min=${minStaleSeconds} 'function name(n) { k = tolower(n) SUBSEP n; if (!(k in seen)) { seen[k] = 1; names[tolower(n)]++ } } $1 == "seen" { first[$2] = $3; next } $1 == "live" { n = substr($2, 12); live[n] = 1; name(n); next } $1 == "loose" { loose[tolower(substr($2, 21))] = 1; next } $1 == "ref" { n = substr($2, 21); count++; ref[count] = n; oid[n] = $3; name(n) } END { for (i = 1; i <= count; i++) { n = ref[i]; if (n == "HEAD" || (n in live)) continue; l = tolower(n); full = "refs/remotes/origin/" n; since = (full in first) ? first[full] : now; if (names[l] > 1 && ((l in loose) || (l in planned))) { print "seen " full " " since; twin++; continue } if (now - since < min) { print "seen " full " " since; young++; continue } print "delete " full " " oid[n]; planned[l] = 1; deleted++ } printf "summary %d %d %d\\n", deleted, twin, young }'`;
const pruneApply = (minStaleDays: number) =>
  `plan=$({ sed 's/^/seen /' "$seen" 2>/dev/null; printf '%s\\n' "$live_heads" | awk 'NF == 2 { print "live " $2 }'; printf '%s\\n' "$local_refs"; } | ${pruneAwk(minStaleDays * 86400)}); printf '%s\\n' "$plan" | grep '^delete ' | git update-ref --stdin 2>"$prune_err" || ${PRUNE_FAIL('$(tail -n 1 "$prune_err")')}; printf '%s\\n' "$plan" | sed -n 's/^seen //p' > "$seen.new" && mv "$seen.new" "$seen"; printf ok > "$stamp"; rm -f "$prune_err"; set -- $(printf '%s\\n' "$plan" | sed -n 's/^summary //p'); if [ "$1" -gt 0 ] || [ "$2" -gt 0 ]; then echo "${GIT_MAINTENANCE_NOTE} pruned $1 remote ref$([ "$1" = 1 ] || echo s) whose branch is gone$([ "$2" -gt 0 ] && echo "; kept $2 that share a case group with a loose or deleted ref")$([ "$3" -gt 0 ] && echo "; $3 more wait ${minStaleDays} days from when they were first seen stale")"; fi`;

/**
 * Deletes remote-tracking refs whose branch is gone from origin: one `ls-remote --heads` and one
 * `update-ref --stdin` (each delete names the value it read), at most once per `hours`, or once
 * per `REMOTE_PRUNE_RETRY_HOURS` after a failure (each less `REMOTE_PRUNE_MARGIN_MINUTES`), timed
 * by a stamp in the git dir. For a released idle slot only, inside the parked-work retention fence
 * (see `idle-remote-prune.ts`).
 * - A git dir other live worktrees share is left alone (a debug note).
 * - A ref is deleted only after `REMOTE_PRUNE_MIN_STALE_DAYS` of being seen stale (a seen file in
 *   the git dir records when).
 * - An empty listing, or a failed worktree listing, origin listing or delete, deletes nothing and
 *   exits `REMOTE_PRUNE_FAILED_EXIT` with git's last error line in the note.
 */
export function remotePruneCommand(
  hours = REMOTE_PRUNE_INTERVAL_HOURS,
  minStaleDays = REMOTE_PRUNE_MIN_STALE_DAYS,
): string {
  const window = (h: number) => h * 60 - REMOTE_PRUNE_MARGIN_MINUTES;
  return `( ${PRUNE_LOCATE}; ${pruneWindowSkip(window(hours), window(REMOTE_PRUNE_RETRY_HOURS))}; ${PRUNE_SHARED_SKIP}; ${PRUNE_LIST}; ${pruneApply(minStaleDays)} )`;
}

/** The notes a fetch maintenance command printed: kept or removed packs, a failed config write. */
export function gitMaintenanceNotes(output: string): string[] {
  return output
    .split('\n')
    .filter((line) => line.startsWith(GIT_MAINTENANCE_NOTE))
    .map((line) => line.slice(GIT_MAINTENANCE_NOTE.length).trim());
}

// Same-branch prepares drop a stale lock before the sweep and still refresh/unlock
// after flag-sweep failures, but the final exit status preserves the sweep failure.
export const CLEAR_INDEX_FLAGS_THEN_REFRESH_COMMAND = `${UNLOCK_STALE_INDEX_LOCK_COMMAND}; flag_status=0; ${CLEAR_INDEX_FLAGS_COMMAND} || flag_status=$?; ${REFRESH_INDEX_AND_UNLOCK_COMMAND}; exit $flag_status`;

/**
 * `git branch -D <branch>` then `git checkout -b <branch> <base>` as one guarded mutation, from
 * the clean default branch (so no second checkout of it): the branch recreated at `base`, with no
 * config left from the older one. When another worktree holds `<branch>`, `branch -D` refuses,
 * keeping the branch and its config, and nothing else runs.
 */
export function recreateBranchCommand(
  branch: string,
  base: string,
  quote: (value: string) => string,
): string {
  return `git branch -D ${quote(branch)} && git checkout -b ${quote(branch)} ${quote(base)}`;
}

/**
 * Prepare's integrate-main commands. They run outside the guarded mutation (whose index wait
 * clears a provably stale lock), so each drops one itself first: otherwise an orphaned
 * `index.lock` fails them with "File exists", which prepare reads as a merge or rebase conflict.
 */
export function integrateMainCommands(
  repo: string,
  defaultBranch: string,
  quote: (value: string) => string,
) {
  const unlocked = (command: string) =>
    `cd ${quote(repo)} && { ${UNLOCK_STALE_INDEX_LOCK_COMMAND}; ${command}; }`;
  const base = quote(`origin/${defaultBranch}`);
  return {
    rebase: unlocked(`git rebase ${base} 2>&1`),
    abortRebase: unlocked('git rebase --abort 2>/dev/null'),
    merge: unlocked(`git merge ${base} --no-edit 2>&1`),
    /** A linked worktree cannot check out the default branch the primary clone holds. */
    abortMerge: (linkedWorktree: boolean) =>
      unlocked(
        linkedWorktree
          ? 'git merge --abort 2>/dev/null'
          : `git merge --abort 2>/dev/null; git checkout ${defaultBranch} 2>/dev/null`,
      ),
  };
}

/**
 * Unlock-prefixed `git` mutation runners: `unlockReset` runs a
 * reset after the stale-lock guard and an index refresh; `sweepIndexFlags` runs the index flag
 * sweep after the guard, optionally followed by a refresh that keeps the sweep's exit status.
 */
export function createUnlockIndexHelpers(
  mutateGit: (
    operation: string,
    command: string,
    targetTrees?: string[],
  ) => Promise<import('@farmslot/protocol').ExecResult>,
  quotedRepo: string,
) {
  const unlockReset = (operation: string, resetCommand: string, targetTrees: string[] = []) =>
    mutateGit(
      operation,
      `cd ${quotedRepo} && { ${REFRESH_INDEX_AND_UNLOCK_COMMAND}; ${resetCommand}; }`,
      targetTrees,
    );
  const sweepIndexFlags = (operation: string, refresh: boolean) =>
    mutateGit(
      operation,
      `cd ${quotedRepo} && { ${refresh ? CLEAR_INDEX_FLAGS_THEN_REFRESH_COMMAND : `${UNLOCK_STALE_INDEX_LOCK_COMMAND}; ${CLEAR_INDEX_FLAGS_COMMAND}`}; }`,
    );
  return { unlockReset, sweepIndexFlags };
}
