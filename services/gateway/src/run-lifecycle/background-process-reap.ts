/**
 * Background processes a closed run's worker left in its checkout: a server started with `&`
 * moves to init when the shell that started it exits, so it outlives the worker and never ends.
 */
import type { Run, RuntimeCapabilityLease } from '@farmslot/protocol';

import { workerLaunchRunIds } from '../agents/worker-takeover.js';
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
{ for (i = 3; i <= NF; i++) if ($i in want) { print $1; next } }`;

/**
 * Which of the processes descend from a worker launch of one of the runs. The launch alone exports
 * the mark, so a job someone starts later in the worker's pane has none, and it stays readable when
 * the worker's shell, pane and tmux server are gone. Only pids leave the node.
 */
async function processesOfWorkerLaunches(
  vars: SlotVars,
  runIds: ReadonlySet<string>,
  pids: string[],
): Promise<Set<string>> {
  const marks = [...runIds].map((runId) => `${WORKER_RUN_ENV}=${runId}`).join(' ');
  const marked = await execOnSlot(
    vars,
    [
      ': farmslot-worker-process-census',
      `ps eww -o pid= -o command= -p ${pids.join(',')} 2>/dev/null |`,
      `awk -v marks=${shellQuote(marks)} ${shellQuote(MARKED_PROCESSES)}`,
    ].join('\n'),
    { cwd: '/', timeout: 15_000 },
  );
  // A process `ps` does not show is not proven to be the run's: the caller still names the occupant.
  return new Set(marked.exitCode === 0 ? marked.stdout.split('\n').filter(Boolean) : []);
}

/**
 * Stop the detached processes this run's worker launches left in the checkout. Each process whose
 * parent is init heads a tree of its own, and the tree is the unit: one of its members must come
 * from a worker the run launched or took over, and none may be a resident (tmux, a worker shell, a
 * declared resource, a leased provider) or a daemon other slots share. Another tree in the same
 * process group proves nothing: without job control a pane's shell starts an operator's server in
 * the group of the worker's. The run's trees of a group go together, wherever they moved since, but
 * a detached process outside the checkout, such as a node agent, is never stopped for a child it
 * has inside. Returns whether it signalled anything; the caller then inspects the checkout again.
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
  const leased = new Set(
    census.leases.flatMap((lease) => (lease.providerProcesses ?? []).map((frame) => frame.group)),
  );
  const trees = census.rows
    .filter((row) => row.parent === '1' && groups.has(row.group))
    .map((top) => {
      const tree = new Set([top]);
      for (const row of tree)
        for (const child of census.rows) if (child.parent === row.pid) tree.add(child);
      return [...tree];
    })
    .filter(
      (tree) =>
        !tree.some(
          (row) =>
            census.residents.has(row.pid) ||
            leased.has(row.group) ||
            SHARED_DAEMON.test(row.command),
        ),
    );
  if (trees.length === 0) return false;
  const started = await processesOfWorkerLaunches(
    vars,
    workerLaunchRunIds(run),
    trees.flatMap((tree) => tree.filter((row) => row.group === tree[0]!.group)).map((r) => r.pid),
  );
  const candidates = trees.filter((tree) => tree.some((row) => started.has(row.pid))).flat();
  const result = await reapIdentifiedSlotProcesses(vars, census.rows, candidates, {
    stillOwned: census.stillOwned,
  });
  if (!result) return false;
  console.log(
    `[slot-teardown] ${vars.slotId}: stopped ${result.total - result.survivors.length} of ${result.total} background process(es) the run left in the checkout`,
  );
  return true;
}
