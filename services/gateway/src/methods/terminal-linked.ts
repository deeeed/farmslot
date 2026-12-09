import { writeLinkedPty } from '../runtime/pty-stream.js';
import { type InputLanding } from '../runtime/terminal-input-sequence.js';
import {
  sendNodeLinkTerminalInput,
  sendWorkerTerminalInput,
  workerNodeTypesInputOnce,
} from '../runtime/worker-terminal-stream.js';

export function nodeLinkTerminalLanding(
  worker: { nodeId: string; session: string; target: string },
  cleaned: string,
  ptyKey: string | null,
  fallbackKey: string,
  scrollScope: string,
  scrollLockKey?: string,
  wrap?: (write: () => Promise<void>) => Promise<void>,
): InputLanding {
  const directKey = ptyKey ?? fallbackKey;
  return {
    typesOnce: workerNodeTypesInputOnce(worker),
    write: (dispatched, seq) => {
      const deliver = () =>
        sendNodeLinkTerminalInput({
          data: cleaned,
          scrollScope,
          ...(scrollLockKey ? { scrollLockKey } : {}),
          dispatched,
          seq,
          writeDirect: (text, s, onDisp) => writeLinkedPty(directKey, worker, text, s, onDisp),
          sendFallback: (text) => sendWorkerTerminalInput(worker, text, dispatched, seq),
        });
      return wrap ? wrap(deliver) : deliver();
    },
  };
}

export function workspaceNodeLinkLanding(
  worker: { nodeId: string; session: string; target: string },
  cleaned: string,
  key: string,
  scrollScope: string,
  wrap: (write: () => Promise<void>) => Promise<void>,
): InputLanding {
  return nodeLinkTerminalLanding(worker, cleaned, key, key, scrollScope, key, wrap);
}

export function terminalSlotFence(row: Readonly<Record<string, unknown>> | null): string {
  return JSON.stringify([
    row?.slot_epoch,
    row?.current_run_id ?? null,
    row?.handoff_run_id ?? null,
    row?.cleanup_run_id ?? null,
  ]);
}
