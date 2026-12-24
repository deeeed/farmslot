import type { RecipeFailureCause } from '@farmslot/protocol';

import { isTestCommand } from '../evidence/test-command.js';

import { recipeFailureTraceFields } from './failure.js';
import type { ActionResult, TraceEntry, TraceWriter } from './types.js';

export function recordSyntheticFailure(
  traceWriter: TraceWriter,
  nodeId: string,
  error: Error,
  action: string | undefined,
  causeClass: RecipeFailureCause,
): void {
  const now = new Date().toISOString();
  traceWriter.record({
    intervalSource: 'diagnostic',
    nodeId,
    action: action ?? 'unknown',
    startedAt: now,
    endedAt: now,
    durationMs: 0,
    ok: false,
    cause_class: causeClass,
    error: error.message,
    ...recipeFailureTraceFields(error),
  });
}

export function traceNodeMetadata(
  node: Record<string, unknown>,
  result?: ActionResult,
): Pick<TraceEntry, 'intent' | 'proves' | 'artifacts' | 'runsTests'> {
  const metadata: ReturnType<typeof traceNodeMetadata> = {};
  if (node.action === 'command')
    metadata.runsTests = isTestCommand(String(node.cmd ?? node.command));
  if (typeof node.intent === 'string' && node.intent.trim()) metadata.intent = node.intent;
  if (Array.isArray(node.proves)) {
    metadata.proves = node.proves.filter(
      (proofTarget): proofTarget is string => typeof proofTarget === 'string',
    );
  }
  if (result?.artifacts?.length) metadata.artifacts = result.artifacts;
  return metadata;
}
