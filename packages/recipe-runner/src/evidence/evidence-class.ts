import type { RecipeEvidenceClass } from '@farmslot/protocol';
import { weakestEvidenceClass } from '@farmslot/protocol/scripts/acceptance.mjs';

import {
  isTargetLivenessCheck,
  observedSourceIndex,
  type ProofNode,
  type ProofTraceEntry,
} from './assertions.js';
import { isTestCommand } from './test-command.js';

type Nodes = ReadonlyMap<string, ProofNode>;
type Trace = readonly ProofTraceEntry[];

/** The runner's own UI actions, and an app's namespaced ones such as `echobridge.ui.query`. */
const isUiAction = (action: string) => /(?:^|\.)ui\./u.test(action);

const commandText = (node: ProofNode | undefined) => String(node?.cmd ?? node?.command ?? '');

/**
 * A file or log says nothing about what wrote it. It is test output when the commands that name
 * it, or else every command that ran before the read, run tests.
 */
function fileClass(file: unknown, readIndex: number, nodes: Nodes, trace: Trace) {
  const commands = trace
    .slice(0, readIndex)
    .filter((entry) => entry.action === 'command')
    .map((entry) => commandText(nodes.get(entry.nodeId ?? entry.id ?? '')));
  const name = typeof file === 'string' ? file.split('/').at(-1) : undefined;
  const naming = name ? commands.filter((command) => command.includes(name)) : [];
  const writers = naming.length ? naming : commands;
  return writers.length && writers.every(isTestCommand) ? 'tests_only' : 'controlled_probe';
}

/** What one executed assertion observed; undefined for a bare liveness check, which adds nothing. */
function assertionClass(
  index: number,
  nodes: Nodes,
  trace: Trace,
): RecipeEvidenceClass | undefined {
  const entry = trace[index]!;
  const id = entry.nodeId ?? entry.id ?? '';
  const node = nodes.get(id);
  if (!node) return 'unverified';
  if (isUiAction(entry.action)) return 'observed_behavior';
  if (entry.action === 'assert_file' || entry.action === 'assert_json')
    return fileClass(node.path, index, nodes, trace);
  // A failed call is its own result: which observation it rests on is unknown.
  if (entry.action !== 'assert_output') return 'unverified';
  const sourceIndex = observedSourceIndex(id, node, nodes, trace, index);
  const source = sourceIndex === null ? undefined : trace[sourceIndex];
  if (!source || source.action === 'state_read') return 'unverified';
  if (isTargetLivenessCheck(source.action)) return undefined;
  if (isUiAction(source.action)) return 'observed_behavior';
  const sourceNode = nodes.get(source.nodeId ?? source.id ?? '');
  if (source.action === 'command')
    return isTestCommand(commandText(sourceNode)) ? 'tests_only' : 'controlled_probe';
  if (source.action === 'watch_logs')
    return fileClass(sourceNode?.path, sourceIndex!, nodes, trace);
  return 'controlled_probe';
}

/**
 * The evidence class of a claim's own proof, read from the assertions that executed. Every
 * required check counts and the weakest one decides, so a test or shell fallback never takes the
 * class of a UI check beside it. A null index is a required check that never executed.
 *
 * Saved packages are compared with this derivation: changing how an existing recording is
 * classified needs a new PROOF_INFERENCE_VERSION.
 */
export function deriveEvidenceClass(
  indices: readonly (number | null)[],
  nodes: Nodes,
  trace: Trace,
): RecipeEvidenceClass {
  const classes = indices.flatMap((index) =>
    index === null ? 'unverified' : (assertionClass(index, nodes, trace) ?? []),
  );
  return weakestEvidenceClass(classes) ?? 'unverified';
}
