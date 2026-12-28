// ssh-reachability.ts: machines whose SSH host this gateway tried and could not reach. Apart from
// terminal-transport.ts, which finds out, because every routing decision reads this.
const unreachable = new Set<string>();

export function noteSshUnreachable(machine: string): void {
  unreachable.add(machine);
}

/** Lasts for this gateway process, so routing does not follow a flapping host. */
export function sshFoundUnreachable(machine: string): boolean {
  return unreachable.has(machine);
}
