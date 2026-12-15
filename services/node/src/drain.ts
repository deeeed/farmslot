// drain.ts: the node daemon's pre-restart drain: refuse new executions, count active ones.
//
// While draining, new `exec`, `task.runtime` and non-control `node.link.command` requests are
// refused with NODE_DRAINING before any handler runs, so the gateway may resubmit them after the
// restart. Admitted requests finish normally. Reads, tmux observation, native Chat hosts and
// control-priority link commands are never refused, and nothing running is killed.
import {
  type DrainState,
  type GatewayDrainParams,
  NODE_DRAINING,
  type NodeDaemonDrainStatus,
  type RequestFrame,
} from '@farmslot/protocol';

const DEFAULT_TTL_SEC = 900;
const MAX_TTL_SEC = 6 * 60 * 60;

type Send<Socket> = (
  id: string,
  ok: boolean,
  payload?: unknown,
  error?: string,
  code?: string,
  socket?: Socket,
) => void;
type Execution = 'exec' | 'link';

function executionOf(frame: RequestFrame): Execution | null {
  if (frame.method === 'exec' || frame.method === 'task.runtime') return 'exec';
  if (frame.method !== 'node.link.command') return null;
  const params = frame.params as { priority?: unknown } | undefined;
  return params?.priority === 'control' ? null : 'link';
}

export class NodeDrain {
  private hold?: { since: string; reason?: string; expiresAt: number; timer: NodeJS.Timeout };
  private active: Record<Execution, number> = { exec: 0, link: 0 };

  /** Answers drain control, refuses or counts executions, and passes every other request on. */
  async handle<Socket, Requests>(
    frame: RequestFrame,
    socket: Socket,
    send: Send<Socket>,
    requests: Requests,
    next: (frame: RequestFrame, socket: Socket, requests: Requests) => Promise<void>,
  ): Promise<void> {
    const respond = (ok: boolean, payload?: unknown, error?: string, code?: string) =>
      send(frame.id, ok, payload, error, code, socket);
    if (frame.method === 'node.drain') {
      const params = (frame.params ?? {}) as GatewayDrainParams;
      const action = params.action ?? 'begin';
      if (action === 'begin') return respond(true, this.begin(params));
      return respond(true, action === 'cancel' ? this.cancel() : this.status());
    }
    const execution = executionOf(frame);
    if (!execution) return next(frame, socket, requests);
    if (this.hold)
      return respond(
        false,
        undefined,
        'Node is draining for a restart; request was not admitted.',
        NODE_DRAINING,
      );
    this.active[execution]++;
    try {
      await next(frame, socket, requests);
    } finally {
      this.active[execution]--;
    }
  }

  begin(params: GatewayDrainParams): NodeDaemonDrainStatus {
    const requested = params.ttlSec;
    const ttlSec =
      typeof requested === 'number' && requested > 0
        ? Math.min(requested, MAX_TTL_SEC)
        : DEFAULT_TTL_SEC;
    if (this.hold) clearTimeout(this.hold.timer);
    const timer = setTimeout(() => {
      console.warn('[drain] drain expired; executions admitted again');
      this.cancel();
    }, ttlSec * 1000);
    timer.unref();
    this.hold = {
      since: this.hold?.since ?? new Date().toISOString(),
      reason: params.reason ?? this.hold?.reason,
      expiresAt: Date.now() + ttlSec * 1000,
      timer,
    };
    return this.status();
  }

  cancel(): NodeDaemonDrainStatus {
    if (this.hold) clearTimeout(this.hold.timer);
    this.hold = undefined;
    return this.status();
  }

  status(): NodeDaemonDrainStatus {
    const state: DrainState = this.hold
      ? {
          draining: true,
          drainingSince: this.hold.since,
          ...(this.hold.reason ? { reason: this.hold.reason } : {}),
          expiresAt: new Date(this.hold.expiresAt).toISOString(),
        }
      : { draining: false };
    return {
      ...state,
      activeExecs: this.active.exec,
      activeNodeLinkCommands: this.active.link,
      drained: !!this.hold && this.active.exec === 0 && this.active.link === 0,
    };
  }
}
