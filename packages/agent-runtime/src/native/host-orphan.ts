// A host whose supervisor was killed. Clients can't use it, and it blocks the next supervisor.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { readLastJournalInfoSync } from './journal-tail.js';
import { JournalProcesses, type ProcessJournalEntry } from './process-journal.js';
import { NativeProcessTree } from './process-tree.js';
import {
  forEachJournalLineReadOnlySync,
  readJson,
  type RecordedProcess,
  recordedProcessAlive,
} from './storage.js';

const STOP_WAIT_MS = 5_000;

/** Processes the host's live sessions recorded, including ones that left its process tree. */
function recordedRunners(root: string, hostPid: number): RecordedProcess[] {
  const sessions = join(root, 'sessions');
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions)
    .filter((name) => name.endsWith('.journal'))
    .flatMap((name) => {
      const path = join(sessions, name);
      // Read only: whoever takes the home over next drops an incomplete last line.
      const info = readLastJournalInfoSync(path, { truncateIncompleteTail: false });
      if (info?.hostPid !== hostPid || !info.processPid || info.processStopped) return [];
      const processes = new JournalProcesses();
      forEachJournalLineReadOnlySync(path, (line) =>
        processes.add(JSON.parse(line) as ProcessJournalEntry),
      );
      return processes.current() ?? [];
    });
}

/** Stops one recorded process and what it started; a reused PID is never signalled. */
async function stopRecorded(recorded: RecordedProcess): Promise<void> {
  if (!recorded.identity || !recordedProcessAlive(recorded)) return;
  let tree: NativeProcessTree;
  try {
    tree = await NativeProcessTree.create(recorded.pid);
  } catch (error) {
    // It ended during the census.
    if (!recordedProcessAlive(recorded)) return;
    throw error;
  }
  // The census took a moment: it must have read the same process.
  if (!recordedProcessAlive(recorded)) return;
  await tree.stop();
  const deadline = Date.now() + STOP_WAIT_MS;
  while (!(await tree.empty()) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
}

/**
 * Stop what a killed supervisor left running, so that the caller can take its home over. Only
 * processes whose PID and start time that supervisor or its host recorded are signalled. The
 * caller still checks that nothing survived. Two starts may do this at once.
 */
export async function stopOrphanedHost(root: string, log: (message: string) => void) {
  const files = ['lock/owner.json', 'worker.json', 'cleanup.json'].map((name) => join(root, name));
  if (!files.every((file) => existsSync(file))) return;
  const [ownerFile, hostFile, cleanupFile] = files as [string, string, string];
  const host = readJson<RecordedProcess>(hostFile);
  const cleanup = readJson<{
    hostPid?: number;
    state: string;
    observedProcesses?: RecordedProcess[];
  }>(cleanupFile);
  if (recordedProcessAlive(readJson<RecordedProcess>(ownerFile))) return;
  if (!host.identity || cleanup.hostPid !== host.pid || cleanup.state === 'complete') return;
  if (recordedProcessAlive(host)) log(`stopping host ${host.pid}, which outlived its supervisor`);
  // The host first: it must not record its runners' end as their own.
  await stopRecorded(host);
  // A stop that failed recorded what it saw, also processes that no journal names.
  const left = [...(cleanup.observedProcesses ?? []), ...recordedRunners(root, host.pid)];
  for (const recorded of left) await stopRecorded(recorded);
}
