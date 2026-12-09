import fs from 'node:fs';

import type { Run } from '@farmslot/protocol';
import type { NativeSessionDeltaPayload } from '@farmslot/protocol';

/**
 * Representative detail-heavy fields (~220 KB full row, <8 KB in `view: "summary"`) attached to
 * seeded perf-proof runs so disabling the compact projection fails the 150 KB list RPC budget.
 */
export function buildRichPerfRunPatch(index: number): Partial<Run> {
  const now = new Date().toISOString();
  const prose = `Perf regression fixture detail paragraph ${index}. `.repeat(900);
  return {
    status: 'monitoring',
    summary: `Perf regression fixture run #${index}`,
    taskNote: prose,
    steps: [
      {
        name: 'work',
        status: 'done',
        startedAt: now,
        completedAt: now,
        durationMs: 12_000,
        detail: prose,
        outputs: {
          runner: 'claude',
          model: 'haiku',
          verdict: 'pass',
          diffStat: { files: 4, additions: 90, deletions: 18 },
          verboseTrace: prose.repeat(2),
        },
      },
    ] as Run['steps'],
  };
}

import type { createWebSocketServer } from '../../../../services/gateway/src/server.js';

type GatewaySocketServer = ReturnType<typeof createWebSocketServer>;

/** A frame's event name; for a native.session.delta event frame also the envelope's update kind
 * and the sequences of its direct page.events or snapshot.events. Other frames carry none. */
function frameEvents(text: string): { event?: string; kind?: string; sequences: number[] } {
  const frame = JSON.parse(text) as { type?: string; event?: string; payload?: unknown };
  if (frame.type !== 'event') return { sequences: [] };
  if (frame.event !== 'native.session.delta') return { event: frame.event, sequences: [] };
  const update = frame.payload as NativeSessionDeltaPayload;
  const events =
    'page' in update ? update.page.events : 'snapshot' in update ? update.snapshot.events : [];
  return {
    event: frame.event,
    kind: update.kind,
    sequences: events.map((event) => event.sequence),
  };
}

/** Wraps each new socket's send, after the gateway's own connection handling, to log its frames. */
export function logOutboundFrames(
  wss: GatewaySocketServer,
  file: string,
  onError: (cause: unknown) => void,
): void {
  let sockets = 0;
  wss.on('connection', (socket: { send: (data: unknown, ...rest: unknown[]) => void }) => {
    const id = ++sockets;
    const send = socket.send.bind(socket);
    socket.send = (data: unknown, ...rest: unknown[]) => {
      const text =
        typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : '';
      try {
        fs.appendFileSync(
          file,
          `${JSON.stringify({
            at: performance.timeOrigin + performance.now(),
            socket: id,
            bytes: Buffer.isBuffer(data) ? data.length : Buffer.byteLength(text),
            ...frameEvents(text),
          })}\n`,
        );
      } catch (cause) {
        // A wire log that stops recording would make the measurement wrong: end the stack.
        onError(cause);
      }
      send(data, ...rest);
    };
  });
}
