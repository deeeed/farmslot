/**
 * Background processes a closed run's worker left in its checkout: a server started with `&`
 * moves to init when the shell that started it exits, so it outlives the worker and never ends.
 */
import type { Run, RuntimeCapabilityLease } from '@farmslot/protocol';

import { execOnSlot, type SlotVars } from '../core/index.js';
import { shellQuote } from '../core/tmux.js';
import { WORKER_RUN_ENV } from '../runners/registry.js';

import type { ProcessCensusRow } from './process-census.js';
import { reapIdentifiedSlotProcesses } from './process-reap.js';

/** Daemons every slot on a host may use. The browser reap alone decides agent-browser. */
const SHARED_DAEMON = /(?:^|\/)(?:adb|watchman|agent-browser(?:-[\w-]+)?)$/;

/** Prints the pid of each `ps` row whose environment holds one of the marks. */
const MARKED_PROCESSES = `
BEGIN { n = split(marks, list, " "); for (i = 1; i <= n; i++) want[list[i]] = 1 }
$0 == "__census_failed__" { exit 1 }
{ for (i = 3; i <= NF; i++) if ($i in want) { print $1; next } }`;

/**
 * The processes that descend from a worker launch of one of the runs. The launch alone exports the
 * mark, so a job someone starts later in the worker's pane has none, and it stays readable when
 * the worker's shell, pane and tmux server are gone. Only pids leave the node.
 */
async function processesOfWorkerLaunches(
  vars: SlotVars,
  runIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const marks = [...runIds].map((runId) => `${WORKER_RUN_ENV}=${runId}`).join(' ');
  const marked = await execOnSlot(
    vars,
    [
      ': farmslot-worker-process-census',
      '(ps axeww -o pid= -o command= 2>/dev/null || echo __census_failed__) |',
      `awk -v marks=${shellQuote(marks)} ${shellQuote(MARKED_PROCESSES)}`,
    ].join('\n'),
    { cwd: '/', timeout: 15_000 },
  );
  // Without the census nothing is proven to be the run's: its caller still names the occupant.
  return new Set(marked.exitCode === 0 ? marked.stdout.split('\n').filter(Boolean) : []);
}

/**
 * Stop the detached processes this run's worker launches left that still occupy the checkout,
 * with their descendants and the detached rest of their process group. The group's attached
 * members stay: a script's `&` shares its group with the pane's own shell. A detached process
 * outside the checkout, such as a node agent, is never stopped for a child it has inside. The run
 * must have launched the worker one member comes from, and none may be a resident (tmux, a worker
 * shell, a declared resource, a leased provider) or a daemon other slots share. Returns whether it
 * signalled anything; the caller then inspects the checkout again.
 */
export async function reapRunBackgroundProcesses(
  vars: SlotVars,
  run: Pick<Run, 'id' | 'agentContexts'>,
  census: {
    rows: ProcessCensusRow[];
    occupants: string[];
    residents: ReadonlySet<string>;
    leases: ReadonlyArray<Pick<RuntimeCapabilityLease, 'providerProcesses'>>;
    stillOwned: () => Promise<boolean>;
  },
): Promise<boolean> {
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
  const started = await processesOfWorkerLaunches(
    vars,
    new Set([run.id, ...(run.agentContexts ?? []).flatMap((c) => c.workerLaunchRunIds ?? [])]),
  );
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
