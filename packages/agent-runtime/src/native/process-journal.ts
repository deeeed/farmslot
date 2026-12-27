import type { ProcessIdentity } from './process-tree.js';

export interface ProcessJournalEntry {
  info?: { generation: string };
  processes?: ProcessIdentity[];
  processesAdded?: ProcessIdentity[];
}

/** Process observations belong to one native generation, including delta journal writes. */
export function journalProcesses(
  entries: Iterable<ProcessJournalEntry>,
): ProcessIdentity[] | undefined {
  let generation: string | undefined;
  let processes: ProcessIdentity[] | undefined;
  let identities: Map<string, ProcessIdentity> | undefined;
  for (const entry of entries) {
    if (entry.info) {
      if (generation !== entry.info.generation) processes = identities = undefined;
      generation = entry.info.generation;
    }
    if (entry.processes !== undefined) {
      processes = entry.processes;
      identities = undefined;
    }
    if (entry.processesAdded) {
      identities ??= new Map((processes ?? []).map((p) => [`${p.pid}:${p.identity}`, p]));
      for (const p of entry.processesAdded) identities.set(`${p.pid}:${p.identity}`, p);
    }
  }
  return identities ? [...identities.values()] : processes;
}
