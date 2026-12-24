import { loadSlotVars } from '../core/config.js';
import { getActiveResources } from '../fleet/resource-manager.js';
import { readSlotProcessTable, readWorkingDirectories } from '../host-services/slot-process-ops.js';
import {
  isSshMuxMaster,
  isTmuxProcess,
  isWithinPath,
  type ProcessCensusRow,
} from '../run-lifecycle/process-census.js';
import { runnerProcessPatternSource } from '../runners/registry.js';
import { isShellProcessCommand } from '../runners/session-process.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';

/**
 * ADR-081 §4.4 step 2, the part an idle agent does not prove: a command it started in the
 * background goes on after its turn is interrupted, and may still be driving the device.
 */

/** The device itself, and the daemons every slot of a host shares. Neither acts on its own. */
const DEVICE_OR_SHARED_DAEMON =
  /^(?:adb|watchman|agent-browser(?:-[\w-]+)?|emulator|qemu-system-[\w-]+|netsimd|crashpad_handler|Simulator|launchd_sim)$/;

export interface SlotProcesses {
  /** The checkout as the node's kernel names it. */
  repo: string;
  /** `ps` rows with full arguments. */
  rows: readonly ProcessCensusRow[];
  cwds: ReadonlyMap<string, string>;
  /** Declared resources and leased providers of the slot, by pid and by process group. */
  residents: ReadonlySet<number>;
}

const executable = (row: ProcessCensusRow) => row.command.split(/\s/, 1)[0] ?? '';
const programName = (row: ProcessCensusRow) => executable(row).split('/').at(-1) ?? '';
const isShell = (row: ProcessCensusRow) => isShellProcessCommand(executable(row));
/** A shell that reads a terminal: a person's, or the pane the worker was started in. */
const isInteractiveShell = (row: ProcessCensusRow) =>
  isShell(row) &&
  row.command
    .trim()
    .split(/\s+/)
    .slice(1)
    .every((flag) => /^(?:-[il]+|--login|--interactive)$/.test(flag));

function isAgent(row: ProcessCensusRow): boolean {
  return (
    !isShell(row) &&
    !isTmuxProcess(row.command) &&
    new RegExp(runnerProcessPatternSource()).test(row.command)
  );
}

/** Only these can head leftover work, so only their working directories are read. */
export function cwdCandidates(rows: readonly ProcessCensusRow[]): string[] {
  return rows.filter((row) => row.parent === '1' || isAgent(row)).map((row) => row.pid);
}

function treeOf(
  head: ProcessCensusRow,
  children: ReadonlyMap<string, ProcessCensusRow[]>,
): ProcessCensusRow[] {
  const tree = new Set([head]);
  for (const row of tree) for (const child of children.get(row.pid) ?? []) tree.add(child);
  return [...tree];
}

/**
 * Commands of the slot's agents that outlived their turn: one still under its agent, which every
 * runner starts through a shell, or one detached from it (its parent is init) in the checkout.
 * A tree that holds a resident is the slot's own service. One whose only programs are `git` is an
 * agent's standing repository helper, which cannot reach a device.
 */
export function leftoverCommands({ repo, rows, cwds, residents }: SlotProcesses) {
  const children = new Map<string, ProcessCensusRow[]>();
  for (const row of rows) children.set(row.parent, [...(children.get(row.parent) ?? []), row]);
  const inCheckout = (row: ProcessCensusRow) => isWithinPath(repo, cwds.get(row.pid) ?? '');
  const underAgents = rows
    .filter((row) => isAgent(row) && inCheckout(row))
    .flatMap((agent) => (children.get(agent.pid) ?? []).filter(isShell));
  const detached = rows.filter((row) => row.parent === '1' && inCheckout(row));
  return [...new Set([...underAgents, ...detached])]
    .filter((head) => !isInteractiveShell(head) && !isTmuxProcess(head.command))
    .map((head) => treeOf(head, children))
    .filter((tree) => {
      const programs = tree.filter((row) => !isShell(row)).map(programName);
      return (
        !tree.some((row) => residents.has(Number(row.pid)) || residents.has(row.group)) &&
        !DEVICE_OR_SHARED_DAEMON.test(programName(tree[0]!)) &&
        !isSshMuxMaster(tree[0]!.command) &&
        !(programs.length > 0 && programs.every((name) => name === 'git'))
      );
    })
    .map((tree) => {
      const named = tree.find((row) => !isShell(row)) ?? tree[0]!;
      // The name only: arguments can carry what a person typed, or a credential.
      return { pid: Number(named.pid), program: programName(named) };
    });
}

async function slotResidents(slotId: string): Promise<Set<number>> {
  const { leases } = await getRuntimeCapabilityRegistry().snapshot();
  const residents = new Set<number>();
  for (const { pid } of getActiveResources(slotId)?.values() ?? []) if (pid) residents.add(pid);
  for (const lease of leases.filter((candidate) => candidate.slotId === slotId)) {
    for (const frame of lease.providerProcesses ?? []) {
      residents.add(frame.pid);
      residents.add(frame.group);
    }
  }
  return residents;
}

/**
 * What the slot's agents left running, or null when nothing of theirs is. Undefined when the host
 * did not answer in time, which is no proof of either.
 */
export async function leftoverWork(
  slotId: string,
  timeout: number,
): Promise<string | null | undefined> {
  const vars = await loadSlotVars(slotId);
  const table = await readSlotProcessTable(vars, timeout);
  const cwds = table && (await readWorkingDirectories(vars, cwdCandidates(table.rows), timeout));
  if (!cwds) return undefined;
  const left = leftoverCommands({ ...table, cwds, residents: await slotResidents(slotId) });
  return left.length
    ? `a command it started still runs: ${left.map(({ pid, program }) => `${program} (pid ${pid})`).join(', ')}`
    : null;
}
