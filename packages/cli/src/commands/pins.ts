import type { Command } from 'commander';

import {
  Methods,
  OPERATOR_PINS,
  type OperatorPin,
  type OperatorPinsRecord,
  parseOperatorListRecord,
} from '@farmslot/protocol';

import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';

function pinTarget(pin: OperatorPin): string {
  switch (pin.kind) {
    case 'slot':
      return pin.slotId;
    case 'run':
      return pin.runId;
    case 'native':
      return `${pin.nativeSessionId} on ${pin.executionNodeId}`;
    case 'copilot':
      return pin.pinned ? 'shown here' : 'hidden';
  }
}

export function formatPins({ principalId, entries }: OperatorPinsRecord): string {
  if (entries.length === 0) return `${principalId} has no pins.\n`;
  const rows = entries.map((pin) => `${[pin.kind, pinTarget(pin), pin.label ?? ''].join('\t')}\n`);
  return `Pins of ${principalId}, in sidebar order:\n${rows.join('')}`;
}

/** Read-only: pins change only in Command Center and Companion. */
export function registerPinsCommand(program: Command): void {
  program
    .command('pins')
    .description('List your pinned slots, runs and sessions, synced across your devices')
    .action(async (_opts: unknown, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const record = parseOperatorListRecord(
          OPERATOR_PINS,
          await client.call<unknown>(Methods.OPERATOR_PINS_GET, {}),
        );
        if (!record) throw new Error('The gateway returned an invalid pin list.');
        if (emit.machine) emit.ok(record);
        else output.write(formatPins(record));
      } catch (error) {
        emit.fail(error);
      }
    });
}
