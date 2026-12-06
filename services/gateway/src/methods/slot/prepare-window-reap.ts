import { execOnSlot, type SlotVars } from '../../core/index.js';
import { resolveTmuxSession, shellQuote, tmuxShellSnippet } from '../../core/tmux.js';

import { buildPrepareWindowName, reapSlotPrepareScope } from './prepare-command.js';

const PREPARE_SCOPE_SENTINEL_MARKER = 'farmslot-prepare-scope';
const PREPARE_KEEPALIVE_SNIPPET = 'while :; do sleep 86400; done';

/**
 * Build a POSIX sh script that verifies and reaps kept-alive preflight window
 * process groups when `preflight.identity` was removed (for example by a
 * runtime directory reset during the run).
 *
 * A candidate pane PID is signalled ONLY when either:
 * 1. Its process group contains a live `farmslot-prepare-scope <32-hex>`
 *    sentinel (in which case all groups carrying that exact scope token are
 *    reaped), or
 * 2. The pane leader itself is Farmslot's exact keepalive holder
 *    (`while :; do sleep 86400; done`) with only `sleep` children.
 */
export function buildPrepareWindowGroupReapCommand(panePids: readonly string[]): string {
  const validPids = panePids.filter((pid) => /^\d+$/.test(pid) && Number(pid) > 1);
  if (validPids.length === 0) return 'true';
  return [
    `candidates=${shellQuote(validPids.join(' '))}`,
    'self_group=$(ps -p $$ -o pgid= | tr -d "[:space:]")',
    'verified_groups() {',
    '  census=$(ps -A -o pid= -o ppid= -o pgid= -o stat= -o command= 2>/dev/null) || { echo "Prepare window census unavailable" >&2; return 1; }',
    '  env_census=""',
    '  groups=""',
    '  for cand in $candidates; do',
    `    scope=$(printf '%s\\n' "$census" | awk -v g="$cand" -v marker=${shellQuote(PREPARE_SCOPE_SENTINEL_MARKER)} '$3 == g && $4 !~ /^Z/ { for (i = 5; i < NF; i++) if ($i == marker && $(i+1) ~ /^[0-9a-f]{32}$/) { print $(i+1); exit } }')`,
    '    if [ -n "$scope" ]; then',
    '      groups=$(printf "%s\\n%s\\n" "$groups" "$cand")',
    '      if [ -z "$env_census" ]; then env_census=$(ps axeww -o pgid= -o stat= -o command= 2>/dev/null) || { echo "Prepare scope census unavailable" >&2; return 1; }; fi',
    `      scoped=$(printf '%s\\n' "$env_census" | awk -v scope="$scope" '$1 > 1 && $2 !~ /^Z/ { for (i = 3; i <= NF; i++) if ($i == "FARMSLOT_PREPARE_SCOPE=" scope) groups[$1] = 1 } END { for (g in groups) print g }')`,
    '      if [ -n "$scoped" ]; then groups=$(printf "%s\\n%s\\n" "$groups" "$scoped"); fi',
    '      continue',
    '    fi',
    `    is_holder=$(printf '%s\\n' "$census" | awk -v p="$cand" -v snippet=${shellQuote(PREPARE_KEEPALIVE_SNIPPET)} '$1 == p && $3 == p && $4 !~ /^Z/ { cmd = ""; for (i = 5; i <= NF; i++) cmd = cmd (i > 5 ? " " : "") $i; if (index(cmd, snippet) > 0) ok = 1 } $2 == p && $4 !~ /^Z/ { sub(/^.*\\//, "", $5); if ($5 != "sleep") non_sleep = 1 } END { if (ok && !non_sleep) print 1 }')`,
    '    if [ "$is_holder" = "1" ]; then',
    '      groups=$(printf "%s\\n%s\\n" "$groups" "$cand")',
    '    fi',
    '  done',
    '  printf "%s\\n" "$groups" | awk \'$1 ~ /^[0-9]+$/ && $1 > 1\' | sort -un',
    '}',
    'groups=$(verified_groups) || exit 1',
    '[ -z "$groups" ] && exit 0',
    'for group in $groups; do',
    '  if [ "$group" = "$self_group" ]; then echo "Prepare window cleanup cannot signal its own group" >&2; exit 1; fi',
    'done',
    'for group in $groups; do kill -TERM -"$group" 2>/dev/null || true; done',
    'echo "killed verified preflight window group ($groups)"',
    'term_deadline=$(( $(date +%s) + 8 ))',
    `alive_of() { ps -A -o pgid= -o stat= 2>/dev/null | awk -v want="$(printf "%s\\n" "$1" | tr "\\n" " ")" 'BEGIN { n = split(want, list, " "); for (i = 1; i <= n; i++) wanted[list[i]] = 1 } ($1 in wanted) && $2 !~ /^Z/ { print $1 }' | sort -u; }`,
    'while [ -n "$(alive_of "$groups")" ] && [ "$(date +%s)" -lt "$term_deadline" ]; do sleep 0.1; done',
    'alive=$(alive_of "$groups")',
    'if [ -n "$alive" ]; then',
    '  live_verified=$(verified_groups) || exit 1',
    '  for group in $alive; do',
    '    if ! printf "%s\\n" "$live_verified" | grep -Fxq -- "$group"; then echo "preflight window group $group lost its ownership identity" >&2; exit 1; fi',
    '    kill -KILL -"$group" 2>/dev/null || true',
    '  done',
    '  n=0; while [ -n "$(alive_of "$alive")" ] && [ "$n" -lt 10 ]; do sleep 0.1; n=$((n+1)); done',
    '  survivor=$(alive_of "$alive" | head -1)',
    '  if [ -n "$survivor" ]; then echo "preflight window group $survivor survived SIGKILL" >&2; exit 1; fi',
    'fi',
  ].join('\n');
}

/**
 * Fallback teardown for a run's preserved `prepare-<run8>-preflight` window and
 * its `farmslot-prepare-scope` sentinel when `preflight.identity` was removed
 * during the run.
 */
export async function reapRunPreparePreflightWindow(
  vars: SlotVars,
  runId: string,
  opts: { stillOwned?: () => Promise<boolean> } = {},
): Promise<boolean> {
  const session = vars.session || (await resolveTmuxSession(vars.slotId, vars));
  if (!session) return false;
  const windowName = buildPrepareWindowName(`${runId.slice(0, 8)}-preflight`);
  const listed = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-panes -s -t ${shellQuote(session)} -F '#{window_name}\t#{pane_pid}' 2>/dev/null || true`,
    ),
    { cwd: '/', timeout: 5_000 },
  );
  if (listed.exitCode !== 0) return false;
  const panePids = listed.stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([name, pid]) => name === windowName && /^\d+$/.test(pid ?? '') && Number(pid) > 1)
    .map(([, pid]) => pid!);
  if (panePids.length === 0) return false;
  if (opts.stillOwned && !(await opts.stillOwned())) return false;
  const result = await execOnSlot(vars, buildPrepareWindowGroupReapCommand(panePids), {
    cwd: '/',
    timeout: 15_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `Prepare window cleanup failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`,
    );
  }
  return result.stdout.includes('killed verified preflight window group');
}

/**
 * Reap the slot's recorded prepare scope by identity file first, falling back
 * to the run's preserved `prepare-<run8>-preflight` window when the identity
 * file was removed during the run.
 */
export async function reapSlotPrepareScopeOrWindow(
  vars: SlotVars,
  runId: string,
  opts: { stillOwned?: () => Promise<boolean> } = {},
): Promise<boolean> {
  if (await reapSlotPrepareScope(vars, opts)) return true;
  return reapRunPreparePreflightWindow(vars, runId, opts);
}
