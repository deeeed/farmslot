// ssh-reachability.ts: machines whose SSH host this gateway tried and could not reach. Apart from
// terminal-transport.ts, which finds out, because every routing decision reads this.
const unreachable = new Map<string, string>();

export function noteSshUnreachable(machine: string, sshTarget: string): void {
  unreachable.set(machine, sshTarget);
}

/**
 * Lasts for this gateway process, so routing does not follow a flapping host. A pool that names
 * another target is a new question.
 */
export function sshFoundUnreachable(machine: string, sshTarget: string | undefined): boolean {
  return sshTarget !== undefined && unreachable.get(machine) === sshTarget;
}
