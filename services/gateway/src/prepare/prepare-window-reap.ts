import { execOnSlot, type SlotVars } from '../core/index.js';
import { resolveTmuxSession, shellQuote, tmuxShellSnippet } from '../core/tmux.js';
import { splitTmuxFields, TMUX_FIELD_SEPARATOR, tmuxFieldFormat } from '../core/tmux-fields.js';

import {
  buildPrepareWindowName,
  PREPARE_KEEPALIVE_SNIPPET,
  PREPARE_SCOPE_SENTINEL_MARKER,
  reapSlotPrepareScope,
} from './prepare-scope-reap.js';

export interface PrepareWindowPaneTarget {
  paneId: string;
  panePid: string;
}

export interface BuildPrepareWindowGroupReapOptions {
  termGraceSeconds?: number;
  /**
   * When provided, re-query tmux on the node immediately before signaling so a
   * pane that exited and had its PID reused is never signalled.
   */
  tmuxOwnership?: {
    session: string;
    windowName: string;
    panes: readonly PrepareWindowPaneTarget[];
  };
}

/**
 * Build an explicit `/bin/sh` command that verifies and reaps ONLY the run's
 * kept-alive `prepare-<run8>-preflight` pane process group(s) when
 * `preflight.identity` was removed mid-run (e.g. runtime dir reset).
 *
 * Safety invariants:
 * - Never signals host-wide process groups outside the verified pane PGID.
 * - Re-verifies exact `(window_name, pane_id, pane_pid)` on the node via tmux
 *   before signaling when `tmuxOwnership` is supplied.
 * - Only signals a pane PGID when EVERY live non-zombie member of that PGID is
 *   Farmslot's own keepalive holder (`while :; do sleep 86400; done`), a
 *   `farmslot-prepare-scope <32-hex>` sentinel, or `sleep`.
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
    // A candidate PGID is safe to signal only when it contains at least one
    // Farmslot keepalive/scope sentinel AND every live member in the PGID is
    // exclusively a keepalive holder, farmslot-prepare-scope sentinel, or sleep.
    'is_verified_preflight_holder_group() {',
    '  cand="$1"',
    '  census_in="$2"',
    `  printf '%s\\n' "$census_in" | awk -v g="$cand" -v snippet=${shellQuote(PREPARE_KEEPALIVE_SNIPPET)} -v marker=${shellQuote(PREPARE_SCOPE_SENTINEL_MARKER)} '`,
    '    $3 == g && $4 !~ /^Z/ {',
    '      cmd = ""; for (i = 5; i <= NF; i++) cmd = cmd (i > 5 ? " " : "") $i',
    '      base = $5; sub(/^.*\\//, "", base)',
    '      has_marker = 0',
    '      for (i = 5; i < NF; i++) if ($i == marker && $(i+1) ~ /^[0-9a-f]{32}$/) { has_marker = 1; break }',
    '      if (index(cmd, snippet) > 0 || has_marker) { found_holder = 1; next }',
    '      if (base == "sleep") { next }',
    '      foreign = 1',
    '    }',
    '    END { if (found_holder && !foreign) print 1 }',
    "  '",
    '}',
    'census=$(read_process_census) || exit 1',
    'groups=""',
    'for cand in $candidates; do',
    '  if [ "$(is_verified_preflight_holder_group "$cand" "$census")" = "1" ]; then',
    '    groups=$(printf "%s\\n%s\\n" "$groups" "$cand")',
    '  fi',
    'done',
    'groups=$(printf "%s\\n" "$groups" | awk \'$1 ~ /^[0-9]+$/ && $1 > 1\' | sort -un)',
    '[ -z "$groups" ] && exit 0',
    'for group in $groups; do',
    '  if [ "$group" = "$self_group" ]; then echo "Prepare window cleanup cannot signal its own group" >&2; exit 1; fi',
    'done',
    'for group in $groups; do kill -TERM -"$group" 2>/dev/null || true; done',
    'echo "killed verified preflight window group ($groups)"',
    `term_deadline=$(( $(date +%s) + ${termGraceSeconds} ))`,
    `alive_of() { ps -A -o pgid= -o stat= 2>/dev/null | awk -v want="$(printf "%s\\n" "$1" | tr "\\n" " ")" 'BEGIN { n = split(want, list, " "); for (i = 1; i <= n; i++) wanted[list[i]] = 1 } ($1 in wanted) && $2 !~ /^Z/ { print $1 }' | sort -u; }`,
    'while [ -n "$(alive_of "$groups")" ] && [ "$(date +%s)" -lt "$term_deadline" ]; do sleep 0.1; done',
    'alive=$(alive_of "$groups")',
    'if [ -n "$alive" ]; then',
    '  census=$(read_process_census) || exit 1',
    '  for group in $alive; do',
    '    if [ "$(is_verified_preflight_holder_group "$group" "$census")" != "1" ]; then echo "preflight window group $group lost its ownership identity" >&2; exit 1; fi',
    '    kill -KILL -"$group" 2>/dev/null || true',
    '  done',
    '  n=0; while [ -n "$(alive_of "$alive")" ] && [ "$n" -lt 10 ]; do sleep 0.1; n=$((n+1)); done',
    '  survivor=$(alive_of "$alive" | head -1)',
    '  if [ -n "$survivor" ]; then echo "preflight window group $survivor survived SIGKILL" >&2; exit 1; fi',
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

/** `list-panes -s -t <session>` names a missing session as "can't find window". */
export function isConfirmedMissingTmuxSession(stderr: string): boolean {
  return /can't find (session|window)|no server running|no current client|error connecting/i.test(
    stderr,
  );
}

/**
 * Fallback teardown for a run's preserved `prepare-<run8>-preflight` keepalive
 * pane group when `preflight.identity` was removed during the run.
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
    tmuxShellSnippet(`list-panes -s -t ${shellQuote(session)} -F ${shellQuote(format)}`),
    { cwd: '/', timeout: 5_000 },
  );
  if (listed.exitCode !== 0) {
    if (isConfirmedMissingTmuxSession(listed.stderr)) return false;
    throw new Error(
      `Prepare window inventory failed: ${listed.stderr.trim() || `exit ${listed.exitCode}`}`,
    );
  }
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
 * to the run's preserved `prepare-<run8>-preflight` keepalive pane group when
 * `preflight.identity` was removed during the run.
 */
export async function reapSlotPrepareScopeOrWindow(
  vars: SlotVars,
  runId: string,
  opts: { stillOwned?: () => Promise<boolean> } = {},
): Promise<boolean> {
  if (await reapSlotPrepareScope(vars, opts)) return true;
  return reapRunPreparePreflightWindow(vars, runId, opts);
}
