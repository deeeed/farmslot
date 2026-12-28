// Detects a silently dropped node <-> gateway connection. A NAT that forgets the flow, a frozen peer
// or a lost network sends no FIN, so without traffic of its own each side would wait forever.

/** The parts of a `ws` WebSocket the heartbeat uses. */
export interface HeartbeatSocket {
  readonly bufferedAmount: number;
  ping(): void;
  terminate(): void;
  once(event: 'close', listener: () => void): unknown;
}

export interface SocketHeartbeatOptions {
  intervalMs?: number;
  /** False while this socket needs no heartbeat, such as before it is known to be a node's. */
  active?: () => boolean;
  /** Called before the silent socket is terminated. */
  onSilent?: (silentMs: number) => void;
}

export const SOCKET_HEARTBEAT_INTERVAL_MS = 10_000;
/** Whole intervals without progress before the socket is dropped: at most three intervals in all. */
const SILENT_INTERVALS = 2;

/** `FARMSLOT_NODE_HEARTBEAT_MS`, or the default. Refuses a value that cannot be an interval. */
export function socketHeartbeatInterval(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FARMSLOT_NODE_HEARTBEAT_MS;
  if (raw === undefined || raw === '') return SOCKET_HEARTBEAT_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 100 || value > 60_000)
    throw new Error('FARMSLOT_NODE_HEARTBEAT_MS must be a whole number from 100 to 60000');
  return value;
}

/**
 * Pings on an interval and terminates a socket whose peer stays silent. `ws` answers a ping by
 * itself, so a peer without this heartbeat still counts as alive. Bytes received and queued bytes
 * that drain both count as progress, so a pong stuck behind a large transfer does not end it.
 */
export function startSocketHeartbeat(
  socket: HeartbeatSocket,
  transport: { readonly bytesRead: number },
  options: SocketHeartbeatOptions = {},
): () => void {
  const { intervalMs = SOCKET_HEARTBEAT_INTERVAL_MS, active = () => true, onSilent } = options;
  let bytesRead = transport.bytesRead;
  let buffered = socket.bufferedAmount;
  let pinged = false;
  let silent = 0;
  const timer = setInterval(() => {
    if (!active()) {
      pinged = false;
      return;
    }
    const progressed = transport.bytesRead !== bytesRead || socket.bufferedAmount < buffered;
    bytesRead = transport.bytesRead;
    silent = progressed || !pinged ? 0 : silent + 1;
    if (silent >= SILENT_INTERVALS) {
      clearInterval(timer);
      onSilent?.(silent * intervalMs);
      socket.terminate();
      return;
    }
    // Read before the ping: over TLS the ping's own bytes stay counted until they are encrypted,
    // and their leaving the count would pass for a peer that reads.
    buffered = socket.bufferedAmount;
    socket.ping();
    pinged = true;
  }, intervalMs);
  timer.unref();
  const stop = () => clearInterval(timer);
  socket.once('close', stop);
  return stop;
}
