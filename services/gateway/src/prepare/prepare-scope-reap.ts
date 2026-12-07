import {
  execOnSlot,
  isMissingProjectConfigError,
  loadProjectVars,
  type SlotVars,
} from '../core/index.js';
import { shellQuote } from '../core/tmux.js';

import { prepareIdentityPath } from './prepare-identity.js';

export const PREPARE_SCOPE_SENTINEL_MARKER = 'farmslot-prepare-scope';
export const PREPARE_KEEPALIVE_SNIPPET = 'while :; do sleep 86400; done';
/** The identity file holds `pgid\tsentinel pid\tscope` (written by the prepare wrapper). */
const PREPARE_IDENTITY_SCOPE_FIELD = 2;

export { prepareIdentityPath };

export function buildPrepareWindowName(labelPart: string): string {
  return `prepare-${labelPart}`;
}

export function buildPreparePlaceholderCommand(): string {
  // Portable across macOS/BSD and GNU userlands. `sleep infinity` only works on
  // GNU coreutils; on macOS it exits immediately, which removes the placeholder
  // pane before pipe-pane/respawn-pane can attach and turns prepare into an
  // opaque exit-1 failure before the real hook starts.
  return PREPARE_KEEPALIVE_SNIPPET;
}

export function buildPrepareIdentityReapCommand(
  identityPath: string,
  opts: { expectedScope?: string; awaitExit?: boolean } = {},
): string {
  // expectedScope fences the reap to one prepare: a different recorded scope
  // (a successor's preflight) is neither signalled nor removed. awaitExit
  // waits out the group, escalates to SIGKILL, and fails while it survives,
  // keeping the identity so a retry can still find it.
  const expected = opts.expectedScope
    ? [`  if [ "$scope" != ${shellQuote(opts.expectedScope)} ]; then valid=false; foreign=true; fi`]
    : [];
  // Filter on the node: only numeric group IDs leave this census, never environments.
  const detachedGroups = [
    '  scoped_groups() {',
    '    (ps axeww -o pgid= -o stat= -o command= 2>/dev/null || echo __prepare_census_failed__) |',
    `      awk -v scope="$scope" '$0 == "__prepare_census_failed__" { failed = 1; exit } $1 > 1 && $2 !~ /^Z/ { for (i = 3; i <= NF; i++) if ($i == "FARMSLOT_PREPARE_SCOPE=" scope) groups[$1] = 1 } END { if (failed) exit 1; for (g in groups) print g }'`,
    '  }',
    '  groups=""',
    '  if $valid; then',
    '    groups=$(scoped_groups) || { echo "Prepare process census unavailable" >&2; exit 1; }',
    '  fi',
    '  if $matched; then groups=$(printf "%s\\n%s\\n" "$groups" "$pgid" | sort -un); fi',
    '  self_group=$(ps -p $$ -o pgid= | tr -d "[:space:]")',
    '  for group in $(printf "%s\\n" "$groups"); do',
    '    if [ "$group" = "$self_group" ]; then echo "Prepare cleanup cannot signal its own group" >&2; exit 1; fi',
    '  done',
    '  for group in $(printf "%s\\n" "$groups"); do kill -TERM -"$group" 2>/dev/null || true; done',
    '  if [ -n "$groups" ]; then echo "killed verified preflight group ($groups)"; fi',
  ];
  const awaitExit = opts.awaitExit
    ? [
        // Each round's groups are awaited together against one TERM budget shared by every
        // round, so the initial pass plus three re-sweeps end inside the 15 s command timeout.
        '    term_deadline=$(( $(date +%s) + 8 ))',
        // One census per check for every pending group.
        `    alive_of() { ps -A -o pgid= -o stat= 2>/dev/null | awk -v want="$(printf "%s\\n" "$1" | tr "\\n" " ")" 'BEGIN { n = split(want, list, " "); for (i = 1; i <= n; i++) wanted[list[i]] = 1 } ($1 in wanted) && $2 !~ /^Z/ { print $1 }' | sort -u; }`,
        '    await_groups() {',
        '      pending=$1',
        '      while [ -n "$(alive_of "$pending")" ] && [ "$(date +%s)" -lt "$term_deadline" ]; do sleep 0.1; done',
        '      alive=$(alive_of "$pending")',
        '      if [ -n "$alive" ]; then',
        // A live scoped member anchors the group even after its leader exits.
        '        live_groups=$(scoped_groups) || { echo "Prepare process census unavailable" >&2; exit 1; }',
        '        for group in $(printf "%s\\n" "$alive"); do',
        '          if ! printf "%s\\n" "$live_groups" | grep -Fxq -- "$group"; then echo "preflight group $group lost its ownership identity" >&2; exit 1; fi',
        '          kill -KILL -"$group" 2>/dev/null || true',
        '        done',
        '        n=0; while [ -n "$(alive_of "$alive")" ] && [ "$n" -lt 10 ]; do sleep 0.1; n=$((n+1)); done',
        '        survivor=$(alive_of "$alive" | head -1)',
        '        if [ -n "$survivor" ]; then echo "preflight group $survivor survived SIGKILL" >&2; exit 1; fi',
        '      fi',
        '    }',
        '    await_groups "$groups"',
        // A scoped process can start a new group while it is being stopped (run 00fd6488): the
        // same scope is swept again, a bounded number of times, before cleanup fails.
        '    round=0',
        '    while :; do',
        '      remaining=$(scoped_groups) || { echo "Prepare process census unavailable" >&2; exit 1; }',
        '      [ -z "$remaining" ] && break',
        '      round=$((round+1))',
        '      if [ "$round" -gt 3 ]; then echo "preflight groups still running: $remaining" >&2; exit 1; fi',
        '      for group in $(printf "%s\\n" "$remaining"); do',
        '        if [ "$group" = "$self_group" ]; then echo "Prepare cleanup cannot signal its own group" >&2; exit 1; fi',
        '        kill -TERM -"$group" 2>/dev/null || true',
        '      done',
        '      echo "killed verified preflight group started during cleanup ($remaining)"',
        '      await_groups "$remaining"',
        '    done',
      ]
    : [];
  return [
    `identityfile=${shellQuote(identityPath)}`,
    'foreign=false',
    'identity=""',
    `if [ -f "$identityfile" ]; then`,
    `  identity=$(cat "$identityfile" 2>/dev/null || true)`,
    `  tab=$(printf '\t')`,
    `  pgid=""; sentinel=""; scope=""; rest=""`,
    `  case "$identity" in *"$tab"*) pgid=\${identity%%"$tab"*}; rest=\${identity#*"$tab"} ;; esac`,
    `  case "$rest" in *"$tab"*) sentinel=\${rest%%"$tab"*}; scope=\${rest#*"$tab"} ;; esac`,
    `  valid=false`,
    `  case "$pgid" in ''|*[!0-9]*) ;; *) case "$sentinel" in ''|*[!0-9]*) ;; *) case "$scope" in ''|*[!0-9a-f]*|*"$tab"*) ;; *) if [ "$pgid" -gt 1 ] && [ "$sentinel" -gt 1 ] && [ "\${#scope}" -eq 32 ]; then valid=true; fi ;; esac ;; esac ;; esac`,
    ...expected,
    `  matched=false`,
    `  if $valid; then`,
    `    live_pgid=$(ps -o pgid= -p "$sentinel" 2>/dev/null | tr -d '[:space:]')`,
    `    marker_ok=false; scope_ok=false`,
    `    if [ "$live_pgid" = "$pgid" ]; then`,
    `      sentinel_command=$(ps -ww -p "$sentinel" -o command= 2>/dev/null || true)`,
    `      if printf '%s\n' "$sentinel_command" | tr '[:space:]' '\n' | grep -Fxq -- ${shellQuote(PREPARE_SCOPE_SENTINEL_MARKER)}; then marker_ok=true; fi`,
    `      if printf '%s\n' "$sentinel_command" | tr '[:space:]' '\n' | grep -Fxq -- "$scope"; then scope_ok=true; fi`,
    `    fi`,
    `    if $marker_ok && $scope_ok; then matched=true; fi`,
    `  fi`,
    // No `--` before the group: dash rejects `kill -- -PGID` as an illegal number.
    ...detachedGroups,
    `  if $valid; then`,
    ...awaitExit,
    `  fi`,
    `fi`,
    // Remove only the identity this reap read: a successor's, written while
    // the group drained, stays recorded for its own cleanup.
    `if ! $foreign && [ "$(cat "$identityfile" 2>/dev/null || true)" = "$identity" ]; then rm -f "$identityfile"; fi`,
  ].join('\n');
}

export async function resolvePrepareRuntimeDir(projectName: string): Promise<string> {
  try {
    const projectVars = await loadProjectVars(projectName);
    return projectVars.runtimeDir || '.agent';
  } catch (error) {
    if (isMissingProjectConfigError(error)) return '.agent';
    throw error;
  }
}

/** The scope token of the slot's recorded prepare, or undefined when none is recorded. */
export async function readRecordedPrepareScope(
  vars: SlotVars,
  identityPath: string,
): Promise<string | undefined> {
  const read = await execOnSlot(vars, `cat ${shellQuote(identityPath)} 2>/dev/null; true`, {
    cwd: '/',
    timeout: 5_000,
  });
  if (read.exitCode !== 0)
    throw new Error(`Prepare scope cleanup failed: identity unreadable (exit ${read.exitCode})`);
  return read.stdout.trim().split('\t')[PREPARE_IDENTITY_SCOPE_FIELD] || undefined;
}

/**
 * Stop a slot's recorded prepare scope: the preflight process group and its
 * nohup'd `farmslot-prepare-scope` holder, which outlive an aborted or
 * kept-alive prepare window in the slot repository. Signals only a live group
 * whose scope still matches, so it is a no-op when nothing is recorded, waits
 * for the group to exit, and throws while any of it survives.
 *
 * `stillOwned` fences a caller that holds no slot fence: the recorded scope is
 * read first and reaped only when the caller still owns the slot afterwards,
 * so a successor that claims the slot and records its own preflight is never
 * signalled.
 */
export async function reapSlotPrepareScope(
  vars: SlotVars,
  opts: {
    identityPath?: string;
    expectedScope?: string;
    stillOwned?: () => Promise<boolean>;
  } = {},
): Promise<boolean> {
  const identityPath =
    opts.identityPath ??
    prepareIdentityPath(vars.remoteRepo, await resolvePrepareRuntimeDir(vars.projectName));
  let expectedScope = opts.expectedScope;
  if (opts.stillOwned) {
    const recorded = await readRecordedPrepareScope(vars, identityPath);
    if (!recorded || !(await opts.stillOwned())) return false;
    expectedScope = recorded;
  }
  const result = await execOnSlot(
    vars,
    buildPrepareIdentityReapCommand(identityPath, { expectedScope, awaitExit: true }),
    { cwd: '/', timeout: 15_000 },
  );
  if (result.exitCode !== 0)
    throw new Error(
      `Prepare scope cleanup failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`,
    );
  return result.stdout.includes('killed verified preflight group');
}
