import type { SlotVars } from '@farmslot/slot-config';

import { execOnSlot } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';
import {
  parseLsofNames,
  parseProcessCensus,
  type ProcessCensusRow,
} from '../run-lifecycle/process-census.js';

/** The host's process table with arguments, and the checkout as its kernel names it. */
export async function readSlotProcessTable(
  vars: SlotVars,
  timeout: number,
): Promise<{ repo: string; rows: ProcessCensusRow[] } | null> {
  const census = await execOnSlot(
    vars,
    `cd ${shellQuote(vars.remoteRepo)} && pwd -P && LC_ALL=C ps -axo pid=,ppid=,pgid=,lstart=,args= | cut -c1-1000`,
    { cwd: '/', timeout },
  );
  const [repo = '', ...lines] = census.stdout.split('\n');
  const rows = parseProcessCensus(lines.join('\n'));
  return census.exitCode === 0 && rows.length > 0 ? { repo, rows } : null;
}

/** Where the given processes work. Null when the host did not answer for any of them. */
export async function readWorkingDirectories(
  vars: SlotVars,
  pids: readonly string[],
  timeout: number,
): Promise<Map<string, string> | null> {
  const listed = await execOnSlot(vars, `lsof -a -d cwd -Fpn -p ${pids.join(',')} 2>/dev/null`, {
    cwd: '/',
    timeout,
  });
  // `lsof` exits 1 when one of the processes is already gone, with the others listed.
  const cwds = new Map(parseLsofNames(listed.stdout));
  return listed.exitCode <= 1 && cwds.size > 0 ? cwds : null;
}
