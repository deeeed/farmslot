import { execOnSlot, type SlotVars } from '../../core/index.js';
import { resolveTmuxSession, shellQuote, tmuxShellSnippet } from '../../core/tmux.js';
import { splitTmuxFields, TMUX_FIELD_SEPARATOR, tmuxFieldFormat } from '../../core/tmux-fields.js';

import { buildPrepareWindowName, reapSlotPrepareScope } from './prepare-command.js';

const PREPARE_SCOPE_SENTINEL_MARKER = 'farmslot-prepare-scope';
const PREPARE_KEEPALIVE_SNIPPET = 'while :; do sleep 86400; done';

export interface PrepareWindowPaneTarget {
  paneId: string;
  panePid: string;
}

export interface BuildPrepareWindowGroupReapOptions {
  termGraceSeconds?: number;
  /**
   * When provided, re-query tmux on the node immediately before signaling so a
   * pane that exited and had its PID reused by another preflight on the same
   * host is never signalled.
   */
  tmuxOwnership?: {
    session: string;
    windowName: string;
    panes: readonly PrepareWindowPaneTarget[];
  };
}

/**
 * Build an explicit `/bin/sh` command that verifies and reaps kept-alive
 * preflight window process groups when `preflight.identity` was removed (for
 * example by a runtime directory reset during the run).
 *
 * Wrapping under `/bin/sh -c` ensures POSIX word splitting even on macOS
 * node-link hosts where `execOnSlot` invokes `zsh -f`.
 *
 * A candidate pane PID is signalled ONLY when either:
 * 1. Its process group contains a live `farmslot-prepare-scope <32-hex>`
 *    sentinel (in which case all groups carrying that exact scope token are
 *    reaped, retained through SIGKILL escalation, and re-swept in case a
 *    service spawns a replacement group on SIGTERM), or
 * 2. The pane leader itself is Farmslot's exact keepalive holder
 *    (`while :; do sleep 86400; done`) with only `sleep` children.
 */
export function buildPrepareWindowGroupReapCommand(
  panePids: readonly string[],
  opts: BuildPrepareWindowGroupReapOptions = {},
): string {
  const validPids = panePids.filter((pid) => /^\d+$/.test(pid) && Number(pid) > 1);
  if (validPids.length === 0) return 'true';
  const termGraceSeconds = Math.max(1, Math.floor(opts.termGraceSeconds ?? 8));
  const tmuxValidationLines = opts.tmuxOwnership
    ? buildOnNodeTmuxOwnershipValidation(opts.tmuxOwnership)
    : [`candidates=${shellQuote(validPids.join(' '))}`];
  const script = [
    ...tmuxValidationLines,
    '[ -z "$candidates" ] && exit 0',
    'self_group=$(ps -p $$ -o pgid= | tr -d "[:space:]")',
    'read_process_census() {',
    '  ps -Aww -o pid= -o ppid= -o pgid= -o stat= -o command= 2>/dev/null || { echo "Prepare window census unavailable" >&2; return 1; }',
    '}',
    'scoped_groups_for() {',
    '  scopes_list="$1"',
    '  [ -z "$scopes_list" ] && return 0',
    '  (ps axeww -o pgid= -o stat= -o command= 2>/dev/null || echo __prepare_census_failed__) |',
    `    awk -v want="$(printf '%s\\n' "$scopes_list" | tr '\\n' ' ')" 'BEGIN { n = split(want, list, " "); for (i = 1; i <= n; i++) if (list[i] != "") wanted["FARMSLOT_PREPARE_SCOPE=" list[i]] = 1 } $0 == "__prepare_census_failed__" { failed = 1; exit } $1 > 1 && $2 !~ /^Z/ { for (i = 3; i <= NF; i++) if ($i in wanted) groups[$1] = 1 } END { if (failed) exit 1; for (g in groups) print g }'`,
    '}',
    'is_keepalive_group() {',
    '  cand="$1"',
    '  census_in="$2"',
    `  printf '%s\\n' "$census_in" | awk -v p="$cand" -v snippet=${shellQuote(PREPARE_KEEPALIVE_SNIPPET)} '$1 == p && $3 == p && $4 !~ /^Z/ { cmd = ""; for (i = 5; i <= NF; i++) cmd = cmd (i > 5 ? " " : "") $i; if (index(cmd, snippet) > 0) ok = 1 } $2 == p && $4 !~ /^Z/ { sub(/^.*\\//, "", $5); if ($5 != "sleep") non_sleep = 1 } END { if (ok && !non_sleep) print 1 }'`,
    '}',
    'census=$(read_process_census) || exit 1',
    'saved_scopes=""',
    'keepalive_groups=""',
    'groups=""',
    'for cand in $candidates; do',
    `  scope=$(printf '%s\\n' "$census" | awk -v g="$cand" -v marker=${shellQuote(PREPARE_SCOPE_SENTINEL_MARKER)} '$3 == g && $4 !~ /^Z/ { for (i = 5; i < NF; i++) if ($i == marker && $(i+1) ~ /^[0-9a-f]{32}$/) { print $(i+1); exit } }')`,
    '  if [ -n "$scope" ]; then',
    '    saved_scopes=$(printf "%s\\n%s\\n" "$saved_scopes" "$scope")',
    '    groups=$(printf "%s\\n%s\\n" "$groups" "$cand")',
    '    continue',
    '  fi',
    '  if [ "$(is_keepalive_group "$cand" "$census")" = "1" ]; then',
    '    keepalive_groups=$(printf "%s\\n%s\\n" "$keepalive_groups" "$cand")',
    '    groups=$(printf "%s\\n%s\\n" "$groups" "$cand")',
    '  fi',
    'done',
    'saved_scopes=$(printf "%s\\n" "$saved_scopes" | awk \'$1 ~ /^[0-9a-f]{32}$/\' | sort -u)',
    'keepalive_groups=$(printf "%s\\n" "$keepalive_groups" | awk \'$1 ~ /^[0-9]+$/ && $1 > 1\' | sort -un)',
    'if [ -n "$saved_scopes" ]; then',
    '  scoped=$(scoped_groups_for "$saved_scopes") || exit 1',
    '  if [ -n "$scoped" ]; then groups=$(printf "%s\\n%s\\n" "$groups" "$scoped"); fi',
    'fi',
    'groups=$(printf "%s\\n" "$groups" | awk \'$1 ~ /^[0-9]+$/ && $1 > 1\' | sort -un)',
    '[ -z "$groups" ] && exit 0',
    'for group in $groups; do',
    '  if [ "$group" = "$self_group" ]; then echo "Prepare window cleanup cannot signal its own group" >&2; exit 1; fi',
    'done',
    'for group in $groups; do kill -TERM -"$group" 2>/dev/null || true; done',
    'echo "killed verified preflight window group ($groups)"',
    `term_deadline=$(( $(date +%s) + ${termGraceSeconds} ))`,
    `alive_of() { ps -A -o pgid= -o stat= 2>/dev/null | awk -v want="$(printf "%s\\n" "$1" | tr "\\n" " ")" 'BEGIN { n = split(want, list, " "); for (i = 1; i <= n; i++) wanted[list[i]] = 1 } ($1 in wanted) && $2 !~ /^Z/ { print $1 }' | sort -u; }`,
    'await_groups() {',
    '  pending=$1',
    '  while [ -n "$(alive_of "$pending")" ] && [ "$(date +%s)" -lt "$term_deadline" ]; do sleep 0.1; done',
    '  alive=$(alive_of "$pending")',
    '  if [ -n "$alive" ]; then',
    '    live_verified=""',
    '    if [ -n "$saved_scopes" ]; then',
    '      scoped=$(scoped_groups_for "$saved_scopes") || return 1',
    '      if [ -n "$scoped" ]; then live_verified=$(printf "%s\\n%s\\n" "$live_verified" "$scoped"); fi',
    '    fi',
    '    if [ -n "$keepalive_groups" ]; then',
    '      census=$(read_process_census) || return 1',
    '      for kg in $keepalive_groups; do',
    '        if [ "$(is_keepalive_group "$kg" "$census")" = "1" ]; then live_verified=$(printf "%s\\n%s\\n" "$live_verified" "$kg"); fi',
    '      done',
    '    fi',
    '    live_verified=$(printf "%s\\n" "$live_verified" | awk \'$1 ~ /^[0-9]+$/ && $1 > 1\' | sort -un)',
    '    for group in $alive; do',
    '      if ! printf "%s\\n" "$live_verified" | grep -Fxq -- "$group"; then echo "preflight window group $group lost its ownership identity" >&2; return 1; fi',
    '      kill -KILL -"$group" 2>/dev/null || true',
    '    done',
    '    n=0; while [ -n "$(alive_of "$alive")" ] && [ "$n" -lt 10 ]; do sleep 0.1; n=$((n+1)); done',
    '    survivor=$(alive_of "$alive" | head -1)',
    '    if [ -n "$survivor" ]; then echo "preflight window group $survivor survived SIGKILL" >&2; return 1; fi',
    '  fi',
    '}',
    'await_groups "$groups" || exit 1',
    'if [ -n "$saved_scopes" ]; then',
    '  round=0',
    '  while :; do',
    '    remaining=$(scoped_groups_for "$saved_scopes") || exit 1',
    '    [ -z "$remaining" ] && break',
    '    round=$((round+1))',
    '    if [ "$round" -gt 3 ]; then echo "preflight window groups still running: $remaining" >&2; exit 1; fi',
    '    for group in $remaining; do',
    '      if [ "$group" = "$self_group" ]; then echo "Prepare window cleanup cannot signal its own group" >&2; exit 1; fi',
    '      kill -TERM -"$group" 2>/dev/null || true',
    '    done',
    '    echo "killed verified preflight window group started during cleanup ($remaining)"',
    '    await_groups "$remaining" || exit 1',
    '  done',
    'fi',
  ].join('\n');
  return `/bin/sh -c ${shellQuote(script)}`;
}

function buildOnNodeTmuxOwnershipValidation(
  ownership: NonNullable<BuildPrepareWindowGroupReapOptions['tmuxOwnership']>,
): string[] {
  const format = tmuxFieldFormat('#{window_name}', '#{pane_id}', '#{pane_pid}');
  const expectedPairs = ownership.panes
    .filter((p) => /^%\d+$/.test(p.paneId) && /^\d+$/.test(p.panePid) && Number(p.panePid) > 1)
    .map((p) => `${p.paneId}:${p.panePid}`);
  if (expectedPairs.length === 0) return ['candidates=""'];
  const listCmd = tmuxShellSnippet(
    `list-panes -s -t ${shellQuote(ownership.session)} -F ${shellQuote(format)} 2>/dev/null || true`,
  );
  return [
    `tmux_rows=$(${listCmd})`,
    `candidates=$(printf '%s\\n' "$tmux_rows" | awk -F ${shellQuote(TMUX_FIELD_SEPARATOR)} -v win=${shellQuote(ownership.windowName)} -v pairs=${shellQuote(expectedPairs.join(' '))} 'BEGIN { n = split(pairs, list, " "); for (i = 1; i <= n; i++) want[list[i]] = 1 } $1 == win && (($2 ":" $3) in want) { print $3 }' | sort -un | tr '\\n' ' ')`,
  ];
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
  // Match runPrepareCommand's session resolution so alias sessions (e.g. slotId)
  // are inspected consistently during teardown.
  const session = await resolveTmuxSession(vars.slotId, vars, { strict: true });
  if (!session) return false;
  const windowName = buildPrepareWindowName(`${runId.slice(0, 8)}-preflight`);
  const format = tmuxFieldFormat('#{window_name}', '#{pane_id}', '#{pane_pid}');
  const listed = await execOnSlot(
    vars,
    tmuxShellSnippet(
      `list-panes -s -t ${shellQuote(session)} -F ${shellQuote(format)} 2>/dev/null || true`,
    ),
    { cwd: '/', timeout: 5_000 },
  );
  if (listed.exitCode !== 0) return false;
  const panes: PrepareWindowPaneTarget[] = listed.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => splitTmuxFields(line, 3))
    .filter(
      ([name, paneId, pid]) =>
        name === windowName &&
        /^%\d+$/.test(paneId ?? '') &&
        /^\d+$/.test(pid ?? '') &&
        Number(pid) > 1,
    )
    .map(([, paneId, panePid]) => ({ paneId: paneId!, panePid: panePid! }));
  if (panes.length === 0) return false;
  if (opts.stillOwned && !(await opts.stillOwned())) return false;
  const result = await execOnSlot(
    vars,
    buildPrepareWindowGroupReapCommand(
      panes.map((p) => p.panePid),
      { tmuxOwnership: { session, windowName, panes } },
    ),
    {
      cwd: '/',
      timeout: 15_000,
    },
  );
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
