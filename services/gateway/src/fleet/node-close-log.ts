/** One log line for a lost node connection. The close code says which side ended it, and why. */
export function nodeClosedLine(machine: string, code: number, reason: Buffer): string {
  return `Node disconnected: ${machine} (code ${code}${reason.length ? `: ${reason}` : ''})`;
}
