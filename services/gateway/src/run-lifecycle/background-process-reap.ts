/**
 * Background processes a closed run's worker left in its checkout: a server started with `&`
 * moves to init when the shell that started it exits, so it outlives the worker and never ends.
 */
import type { Run, RuntimeCapabilityLease } from '@farmslot/protocol';

import { execOnSlot, type SlotVars } from '../core/index.js';
import { shellQuote, tmuxShellSnippet } from '../core/tmux.js';
import { contextPaneId } from '../runners/session-record.js';

import type { ProcessCensusRow } from './process-census.js';
import { reapIdentifiedSlotProcesses } from './process-reap.js';

/** Daemons every slot on a host may use. The browser reap alone decides agent-browser. */
const SHARED_DAEMON = /(?:^|\/)(?:adb|watchman|agent-browser(?:-[\w-]+)?)$/;

/**
 * Reads the tmux server's line, then `ps` rows. Pane ids repeat across tmux servers and restarts,
 * so a pane alone proves nothing: the process's `TMUX` must name this server's socket and pid, the
 * server must be older than the run whose panes were recorded on it, and the process younger.
 */
const PANE_PROCESSES = `
BEGIN { n = split(panes, ids, " "); for (i = 1; i <= n; i++) want["TMUX_PANE=" ids[i]] = 1 }
$0 == "__census_failed__" { exit 1 }
NR == 1 {
  if (NF != 2 || $1 !~ /^[0-9]+$/ || $1 + 0 > created + 0) exit 1
  server = "TMUX=" $2
  next
}
{
  pane = own = 0
  for (i = 4; i <= NF; i++) { if ($i in want) pane = 1; if (index($i, server) == 1) own = 1 }
  if (pane && own) elapsed[$1] = $2
}
END {
  "date +%s" | getline now
  for (pid in elapsed) {
    n = split(elapsed[pid], t, /[-:]/)
    if (now - t[n] - 60 * t[n - 1] - 3600 * t[n - 2] - 86400 * t[n - 3] >= created + 0) print pid
  }
}`;

/** The processes the run started in one of its panes. Only pids leave the node. */
async function processesStartedInPanes(
  vars: SlotVars,
  panes: string[],
  runCreatedAt: string,
): Promise<Set<string>> {
  const created = Math.floor(Date.parse(runCreatedAt) / 1000);
  if (!Number.isFinite(created)) return new Set();
  const marked = await execOnSlot(
    vars,
    [
      ': farmslot-pane-process-census',
      '{ (',
      tmuxShellSnippet(`display-message -p '#{start_time} #{socket_path},#{pid},'`),
      ') && ps axeww -o pid= -o etime= -o command= || echo __census_failed__; } 2>/dev/null |',
      `awk -v panes=${shellQuote(panes.join(' '))} -v created=${created} ${shellQuote(PANE_PROCESSES)}`,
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
 * outside the checkout, such as a node agent, is never stopped for a child it has inside. The run
 * must have started one member in a pane recorded on it, and none may be a resident (tmux, a worker
 * shell, a declared resource, a leased provider) or a daemon other slots share. Returns whether it
 * signalled anything; the caller then inspects the checkout again.
 */
export async function reapRunBackgroundProcesses(
  vars: SlotVars,
  run: Pick<Run, 'slotId' | 'agentContexts' | 'createdAt'>,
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
  const started = await processesStartedInPanes(vars, panes, run.createdAt);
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
