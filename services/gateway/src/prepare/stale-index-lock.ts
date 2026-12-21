/**
 * Removes the checkout's `index.lock` when the Git command that took it is provably gone: a run
 * killed in the middle of a checkout leaves one behind, and every later index write then fails
 * with "File exists". It resolves the lock through Git, so a linked worktree's own git dir is
 * covered.
 *
 * Everything uncertain keeps the lock:
 * - the lock is not older than 30 seconds, or changes while it is being checked;
 * - a live `git` process has its directory in this checkout or its git dir, or names either one;
 * - a live `git` process elsewhere names a git dir or work tree that resolves into either one;
 * - its directory or arguments cannot be read, or the process list is unavailable;
 * - `lsof` is missing, lists a holder, or does not list the check's own directory, which proves
 *   that it ran and spells paths the same way.
 *
 * It is one POSIX subshell that always succeeds, so it can precede any command.
 */
export const UNLOCK_STALE_INDEX_LOCK_COMMAND = String.raw`(
lock=$(git rev-parse --git-path index.lock 2>/dev/null) && [ -f "$lock" ] || exit 0
command -v lsof >/dev/null 2>&1 || exit 0
real_dir() { [ -n "$1" ] && (cd "$1" 2>/dev/null && pwd -P); }
lock_dir=$(real_dir "$(dirname "$lock")") || exit 0
lock=$lock_dir/index.lock
lock_id() { id=$(stat -f '%m %i' "$lock" 2>/dev/null) || id=$(stat -c '%Y %i' "$lock" 2>/dev/null) || return 1; printf '%s\n' "$id"; }
found=$(lock_id) || exit 0
[ $(($(date +%s) - $(printf '%s\n' "$found" | cut -d ' ' -f 1))) -gt 30 ] || exit 0
FARMSLOT_LOCK_TOP=$(real_dir "$(git rev-parse --show-toplevel 2>/dev/null)")
FARMSLOT_LOCK_COMMON=$(real_dir "$(git rev-parse --git-common-dir 2>/dev/null)")
FARMSLOT_LOCK_DIR=$lock_dir
export FARMSLOT_LOCK_TOP FARMSLOT_LOCK_COMMON FARMSLOT_LOCK_DIR
processes=$(ps -axo pid=,stat=,comm= 2>/dev/null) && [ -n "$processes" ] || exit 0
in_repo() { awk 'function within(root, text, at, next_char) {
  if (root == "") return 0
  while ((at = index(text, root)) > 0) {
    next_char = substr(text, at + length(root), 1)
    if (next_char == "" || next_char ~ /[^A-Za-z0-9._-]/) return 1
    text = substr(text, at + 1)
  }
  return 0
}
within(ENVIRON["FARMSLOT_LOCK_TOP"], $0) || within(ENVIRON["FARMSLOT_LOCK_COMMON"], $0) || within(ENVIRON["FARMSLOT_LOCK_DIR"], $0) { found = 1 }
END { exit !found }'; }
names_repo() (
case $args in (*--git-dir* | *--work-tree*) ;; (*) exit 1 ;; esac
cd "$cwd" 2>/dev/null || exit 0
set -f; named=; value=
for word in $args; do
  case $word in
    (--git-dir=* | --work-tree=*) named=yes; value=${'${'}word#*=} ;;
    (--git-dir | --work-tree) named=yes; value= ;;
    (*) value="$value${'${'}value:+ }$word" ;;
  esac
  [ -n "$named" ] && [ -e "$value" ] || continue
  { real_dir "$value" || real_dir "$(git rev-parse --resolve-git-dir "$value" 2>/dev/null)"; } | in_repo && exit 0
done
exit 1 )
live=$(printf '%s\n' "$processes" | awk '$2 !~ /^Z/ { pid = $1; sub(/^ *[0-9]+ +[^ ]+ +/, ""); n = split($0, part, "/"); if (part[n] ~ /^git(-|$)/) print pid }' | while IFS= read -r pid; do
  cwd=$(lsof -a -d cwd -Fn -p "$pid" 2>/dev/null | sed -n 's/^n//p')
  args=$(ps -ww -o args= -p "$pid" 2>/dev/null)
  if [ -z "$args" ]; then
    case $(LC_ALL=C kill -0 "$pid" 2>&1) in (*[Nn]'o such process'*) continue ;; esac
    echo "$pid"
    continue
  fi
  if [ -z "$cwd" ] || printf '%s\n%s\n' "$cwd" "$args" | in_repo || names_repo; then echo "$pid"; fi
done)
[ -z "$live" ] || exit 0
open_files=$(cd "$lock_dir" && lsof -Fn "$lock_dir" "$lock" 2>/dev/null; echo)
printf '%s\n' "$open_files" | grep -qxF "n$lock_dir" || exit 0
printf '%s\n' "$open_files" | grep -qxF "n$lock" && exit 0
[ "$(lock_id)" = "$found" ] && rm -f "$lock" && echo "Removed orphaned Git index lock $lock" >&2
exit 0
)`;
