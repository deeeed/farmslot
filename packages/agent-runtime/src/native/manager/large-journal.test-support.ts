import type { NativeSessionEvent, NativeSessionInfo } from '@farmslot/protocol';

import { textEvent } from './session-state.test-support.js';

/** The size and event count of a long-lived lead session. */
export const LARGE_JOURNAL_EVENTS = 15_600;
const TURN = 60;

/** Large enough to be listed in full by a runner with many skills. */
export const largeCommandCatalog: NativeSessionInfo['availableCommands'] = Array.from(
  { length: 100 },
  (_, index) => ({
    name: `skill-${index}`,
    description: 'What it does. '.repeat(10),
    source: 'runner' as const,
  }),
);

/** Turns of prompts, text and tools, whose `data` repeats each tool as ACP runners send it. */
export function largeJournalEvent(id: string, sequence: number): NativeSessionEvent {
  const turn = Math.floor((sequence - 1) / TURN);
  const step = (sequence - 1) % TURN;
  const base = { ...textEvent(id, sequence), text: undefined, commandId: `command-${turn}` };
  if (step === 0) return { ...base, type: 'command.submitted', text: `Prompt ${turn}` };
  if (step === 1) return { ...base, type: 'turn.started' };
  if (step === TURN - 1) return { ...base, type: 'turn.completed', status: 'completed' };
  if (step % 3 === 2) return { ...base, type: 'text.delta', text: 'An answer. '.repeat(12) };
  const nativeId = `tool-${turn}-${Math.floor(step / 3)}`;
  const input = { CommandLine: `sed -n '${step}p' notes.md`, note: 'x'.repeat(900) };
  const raw = { toolCallId: nativeId, subagentId: null, args: input, rawInput: input };
  if (step % 3 === 0)
    return {
      ...base,
      type: 'tool.started',
      nativeId,
      tool: { name: 'Bash', kind: 'command', input },
      data: raw,
    };
  const output = `line ${step} of the output\n`.repeat(60);
  return {
    ...base,
    type: 'tool.completed',
    nativeId,
    tool: { name: 'Bash', kind: 'command', input, output, status: 'completed' },
    data: { ...raw, status: 'completed', content: [{ text: output }], rawOutput: { output } },
  };
}
