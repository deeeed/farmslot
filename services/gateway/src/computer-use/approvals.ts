// approvals.ts: a person's yes for one run to use one attended Mac, once and soon.
const APPROVAL_TTL_MS = 10 * 60_000;

/** In memory on purpose: a gateway restart must not carry an old yes forward. */
const approvals = new Map<string, number>();
const key = (machine: string, runId: string) => `${machine}\0${runId}`;

export function approveRun(machine: string, runId: string, now = Date.now()): string {
  for (const [entry, expires] of approvals) if (expires <= now) approvals.delete(entry);
  approvals.set(key(machine, runId), now + APPROVAL_TTL_MS);
  return new Date(now + APPROVAL_TTL_MS).toISOString();
}

export function isApproved(machine: string, runId: string, now = Date.now()): boolean {
  return (approvals.get(key(machine, runId)) ?? 0) > now;
}

/** A person stopped this Mac: nobody keeps an unused yes. */
export function dropApprovals(machine: string): void {
  for (const entry of approvals.keys())
    if (entry.startsWith(key(machine, ''))) approvals.delete(entry);
}

export function useApproval(machine: string, runId: string): void {
  approvals.delete(key(machine, runId));
}
