import { type RecipeEvidenceClass, weakestEvidenceClass } from '@farmslot/protocol';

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

const entryNode = (entry: ProofTraceEntry, nodes: Nodes) =>
  nodes.get(entry.nodeId ?? entry.id ?? '');
const commandText = (entry: ProofTraceEntry, nodes: Nodes) => {
  const node = entryNode(entry, nodes);
  return String(node?.cmd ?? node?.command ?? '');
};
/** The run records this from the resolved command; an older trace leaves the authored one. */
const runsTests = (entry: ProofTraceEntry, nodes: Nodes) =>
  entry.runsTests ?? isTestCommand(commandText(entry, nodes));

/**
 * The trace does not record what wrote a file or log, and a test can write one its command never
 * names. Any test command that ran before the read therefore makes it test output.
 */
const fileClass = (readIndex: number, nodes: Nodes, trace: Trace): RecipeEvidenceClass =>
  trace.slice(0, readIndex).some((entry) => entry.action === 'command' && runsTests(entry, nodes))
    ? 'tests_only'
    : 'controlled_probe';

/** What one executed assertion observed; undefined for a bare liveness check, which adds nothing. */
function assertionClass(
  index: number,
  nodes: Nodes,
  trace: Trace,
): RecipeEvidenceClass | undefined {
  const entry = trace[index]!;
  const node = entryNode(entry, nodes);
  if (!node) return 'unverified';
  if (isUiAction(entry.action)) return 'observed_behavior';
  if (entry.action === 'assert_file' || entry.action === 'assert_json')
    return fileClass(index, nodes, trace);
  // A failed call is its own result: which observation it rests on is unknown.
  if (entry.action !== 'assert_output') return 'unverified';
  const sourceIndex = observedSourceIndex(
    entry.nodeId ?? entry.id ?? '',
    node,
    nodes,
    trace,
    index,
  );
  const source = sourceIndex === null ? undefined : trace[sourceIndex];
  if (!source) return 'unverified';
  if (isTargetLivenessCheck(source.action)) return undefined;
  if (isUiAction(source.action)) return 'observed_behavior';
  if (source.action === 'command')
    return runsTests(source, nodes) ? 'tests_only' : 'controlled_probe';
  if (source.action === 'watch_logs') return fileClass(sourceIndex!, nodes, trace);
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
