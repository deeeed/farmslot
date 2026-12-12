/**
 * Background processes a closed run's worker left in its checkout: a server started with `&`
 * moves to init when the shell that started it exits, so it outlives the worker and never ends.
 */
import type { Run, RuntimeCapabilityLease } from '@farmslot/protocol';

import { execOnSlot, type SlotVars } from '../core/index.js';
import { shellQuote } from '../core/tmux.js';
import { contextPaneId } from '../runners/session-record.js';

import type { ProcessCensusRow } from './process-census.js';
import { reapIdentifiedSlotProcesses } from './process-reap.js';

/** Daemons every slot on a host may use. The browser reap alone decides agent-browser. */
const SHARED_DAEMON = /(?:^|\/)(?:adb|watchman|agent-browser(?:-[\w-]+)?)$/;

/** The processes whose environment names one of the panes. Only pids leave the node. */
async function processesStartedInPanes(vars: SlotVars, panes: string[]): Promise<Set<string>> {
  const marked = await execOnSlot(
    vars,
    [
      ': farmslot-pane-process-census',
      `(ps axeww -o pid= -o command= 2>/dev/null || echo __census_failed__) | awk -v panes=${shellQuote(panes.join(' '))} 'BEGIN { n = split(panes, ids, " "); for (i = 1; i <= n; i++) want["TMUX_PANE=" ids[i]] = 1 } $0 == "__census_failed__" { exit 1 } { for (i = 3; i <= NF; i++) if ($i in want) { print $1; next } }'`,
    ].join('\n'),
    { cwd: '/', timeout: 15_000 },
  );
  // Without the census nothing is proven to be the run's: its caller still names the occupant.
  return new Set(marked.exitCode === 0 ? marked.stdout.split('\n').filter(Boolean) : []);
}

/**
 * Stop the detached processes this run's worker panes started that still occupy the checkout,
 * with their descendants and the detached rest of their process group. The group's attached
 * members stay: a script's `&` shares its group with the pane's own shell. A detached process
 * outside the checkout, such as a node agent, is never stopped for a child it has inside. One
 * member's environment must name a recorded pane of the run, and none may be a resident (tmux, a
 * worker shell, a declared resource, a leased provider) or a daemon other slots share. Returns
 * whether it signalled anything; the caller then inspects the checkout again.
 */
export async function reapRunBackgroundProcesses(
  vars: SlotVars,
  run: Pick<Run, 'slotId' | 'agentContexts'>,
  census: {
    rows: ProcessCensusRow[];
    occupants: string[];
    residents: ReadonlySet<string>;
    leases: ReadonlyArray<Pick<RuntimeCapabilityLease, 'providerProcesses'>>;
    stillOwned: () => Promise<boolean>;
  },
): Promise<boolean> {
  const panes = (run.agentContexts ?? []).flatMap((context) => {
    const pane =
      (context.slotId ?? run.slotId) === run.slotId && context.target
        ? contextPaneId(context.target)
        : null;
    return pane ? [pane] : [];
  });
  if (panes.length === 0) return false;
  const byPid = new Map(census.rows.map((row) => [row.pid, row]));
  const occupants = new Set(census.occupants);
  const groups = new Set<number>();
  for (const pid of census.occupants) {
    const seen = new Set<string>();
    let row = byPid.get(pid);
    while (row && row.parent !== '1' && !seen.has(row.pid)) {
      seen.add(row.pid);
      row = byPid.get(row.parent);
    }
    if (row?.parent === '1' && occupants.has(row.pid)) groups.add(row.group);
  }
  if (groups.size === 0) return false;
  /** Whether the row's ancestors lead to init without leaving its process group. */
  const detached = (member: ProcessCensusRow): boolean => {
    const seen = new Set<string>();
    let row: ProcessCensusRow | undefined = member;
    while (row && row.group === member.group && !seen.has(row.pid)) {
      if (row.parent === '1') return true;
      seen.add(row.pid);
      row = byPid.get(row.parent);
    }
    return false;
  };
  const leased = new Set(
    census.leases.flatMap((lease) => (lease.providerProcesses ?? []).map((frame) => frame.group)),
  );
  const started = await processesStartedInPanes(vars, panes);
  const candidates = [...groups].flatMap((group) => {
    const members = census.rows.filter((row) => row.group === group && detached(row));
    const tree = new Map(members.map((row) => [row.pid, row]));
    for (const row of tree.values())
      for (const child of census.rows) if (child.parent === row.pid) tree.set(child.pid, child);
    const kept = [...tree.values()].some(
      (row) =>
        census.residents.has(row.pid) || leased.has(row.group) || SHARED_DAEMON.test(row.command),
    );
    const ownedByRun = members.some((row) => started.has(row.pid));
    return !kept && ownedByRun ? members : [];
  });
  const result = await reapIdentifiedSlotProcesses(vars, census.rows, candidates, {
    stillOwned: census.stillOwned,
  });
  if (!result) return false;
  console.log(
    `[slot-teardown] ${vars.slotId}: stopped ${result.total - result.survivors.length} of ${result.total} background process(es) the run left in the checkout`,
  );
  return true;
}
