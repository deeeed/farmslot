import type { ProcessIdentity } from './process-tree.js';

export interface ProcessJournalEntry {
  info?: { generation: string };
  processes?: ProcessIdentity[];
  processesAdded?: ProcessIdentity[];
}

/** Process observations belong to one native generation, including delta journal writes. */
export class JournalProcesses {
  private generation: string | undefined;
  private processes: ProcessIdentity[] | undefined;
  private identities: Map<string, ProcessIdentity> | undefined;

  /** Apply the next journal entry; only its process observations are retained. */
  add(entry: ProcessJournalEntry): void {
    if (entry.info) {
      if (this.generation !== entry.info.generation) this.processes = this.identities = undefined;
      this.generation = entry.info.generation;
    }
    if (entry.processes !== undefined) {
      this.processes = entry.processes;
      this.identities = undefined;
    }
    if (entry.processesAdded) {
      this.identities ??= new Map((this.processes ?? []).map((p) => [`${p.pid}:${p.identity}`, p]));
      for (const p of entry.processesAdded) this.identities.set(`${p.pid}:${p.identity}`, p);
    }
  }

  current(): ProcessIdentity[] | undefined {
    return this.identities ? [...this.identities.values()] : this.processes;
  }
}

export function journalProcesses(
  entries: Iterable<ProcessJournalEntry>,
): ProcessIdentity[] | undefined {
  const processes = new JournalProcesses();
  for (const entry of entries) processes.add(entry);
  return processes.current();
}
