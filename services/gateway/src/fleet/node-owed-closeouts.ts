import type { WebSocket } from 'ws';

/**
 * Executions that failed unconfirmed after a timeout: the node still owes their result on the
 * original connection. It replies only once the process closed (or never spawned), so that late
 * result confirms closeout.
 */
interface OwedCloseout {
  socket: WebSocket;
  confirm: () => void;
}
const owedCloseouts = new Map<string, OwedCloseout>();

export function awaitOwedCloseout(id: string, socket: WebSocket): Promise<void> {
  return new Promise((confirm) => owedCloseouts.set(id, { socket, confirm }));
}

/** A late result on the connection that owes it. */
export function confirmOwedCloseout(id: string, source: WebSocket | undefined): void {
  const owed = owedCloseouts.get(id);
  if (!owed || owed.socket !== source) return;
  owedCloseouts.delete(id);
  owed.confirm();
}

/** A closed connection can no longer deliver what it owed; readers re-probe on its replacement. */
export function forgetOwedCloseouts(ws: WebSocket): void {
  for (const [id, owed] of owedCloseouts) if (owed.socket === ws) owedCloseouts.delete(id);
}
