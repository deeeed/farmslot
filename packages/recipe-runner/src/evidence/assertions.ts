import {
  getRecipeWorkflowActionEntries,
  isRecord,
  normalizeRecipeClaimId,
  normalizeRecipeRef,
  RECIPE_ASSERTION_ACTIONS,
} from '@farmslot/protocol';

import {
  projectParamsSchema,
  reachableStaticNodes,
  type StaticParamsSchema,
  staticSwitchTargets,
} from './static-switch.js';

export interface ProofNode extends Record<string, unknown> {
  captureClaimBindings?: Record<string, string>;
  action: string;
  ref?: string;
  intent?: string;
  proves?: string[];
  source?: string;
  node?: string;
  path?: string;
  next?: string;
  cause_class?: string;
  default?: string;
  cases?: Record<string, string>;
}

/** The registered claim a capture node's `ac` names, through any composed-recipe binding. */
export function captureClaimId(ac: string, bindings: ProofNode['captureClaimBindings']): string {
  const id = normalizeRecipeClaimId(ac.trim());
  return bindings?.[id] ?? id;
}

export interface ProofDocument {
  proofTargets?: { id: string; claim?: string }[];
  paramsSchema?: StaticParamsSchema;
  workflow: { entry?: string; teardown?: string; nodes: Record<string, ProofNode> };
}

/** Typed projection of the protocol-validated documents retained by the runner. */
export function proofDocument(value: unknown): ProofDocument {
  const workflow = isRecord(value) && isRecord(value.workflow) ? value.workflow : {};
  const paramsSchema = projectParamsSchema(value);
  return {
    ...(isRecord(value) && Array.isArray(value.proofTargets)
      ? { proofTargets: value.proofTargets as NonNullable<ProofDocument['proofTargets']> }
      : {}),
    ...(paramsSchema ? { paramsSchema } : {}),
    workflow: {
      ...(typeof workflow.entry === 'string' ? { entry: workflow.entry } : {}),
      ...(typeof workflow.teardown === 'string' ? { teardown: workflow.teardown } : {}),
      nodes: Object.fromEntries(
        getRecipeWorkflowActionEntries(value).map(({ nodeId, action, node }) => [
          nodeId,
          { ...node, action },
        ]),
      ),
    },
  };
}

export interface ProofTraceEntry {
  nodeId?: string;
  id?: string;
  action: string;
  ok: boolean;
  output?: unknown;
  next?: string;
  cause_class?: string;
  error_details?: unknown;
  /** Commands only, from the resolved command line; absent before proof rule 4. */
  runsTests?: boolean;
}

const assertionActions = RECIPE_ASSERTION_ACTIONS;
const controlActions = new Set([
  'end',
  'wait',
  'manual',
  'switch',
  'call',
  'index_artifacts',
  'assert_exit_code',
  'branch',
  'repeat',
  'set',
  'log',
]);
export const PROOF_INPUT_ACTIONS: ReadonlySet<string> = new Set([
  'ui.press',
  'ui.key_press',
  'ui.set_input',
  'ui.swipe',
  'ui.drag',
  'ui.long_press',
]);

/** Recorded in each invocation; a package replays the eligibility rule it ran under. */
export const PROOF_INFERENCE_VERSION = 5;

/** Rules from 3 on count what ran before a ui.wait_for, not only UI input. */
const ORDERED_PROOF_RULES: ReadonlySet<unknown> = new Set([3, 4, PROOF_INFERENCE_VERSION]);

/** Rules from 4 on classify claim evidence, refuse liveness-only runs, and keep all retry assertions. */
export function requiresEvidenceClassRule(proofRule: unknown): boolean {
  return typeof proofRule === 'number' && proofRule >= 4;
}

/** Rules from 5 on prune unreachable static switch branches inside called recipes. */
function prunesStaticSwitches(proofRule: unknown): boolean {
  return typeof proofRule === 'number' && proofRule >= 5;
}

/** The rule a saved package ran under; 0 when its invocation names none. */
export function recordedProofRule(invocation: unknown): unknown {
  return (isRecord(invocation) ? invocation.proofInferenceVersion : undefined) ?? 0;
}

/** recordedProofRule for a check that must refuse a version this engine does not know. */
export function supportedProofRule(invocation: unknown): unknown {
  // The raw value: an explicit 0 or null is not an absent version.
  const version = isRecord(invocation) ? invocation.proofInferenceVersion : undefined;
  if (version !== undefined && version !== 2 && !ORDERED_PROOF_RULES.has(version))
    throw new Error('Unsupported proof inference version.');
  return recordedProofRule(invocation);
}

export const WAIT_PROOF_RULE =
  'A proving ui.wait_for needs an earlier ui.navigate or UI input action (ui.press, ui.key_press, ui.set_input, ui.swipe, ui.drag, ui.long_press) on a path that leads to it; an absence check (a literal expected: absent) also accepts an earlier ui.wait_for presence check.';

/**
 * ADR-083: an `index_artifacts` node that names claims in `proves` files what it indexes under
 * them. It is evidence for the claim, never a required expectation of it.
 */
export function isEvidenceAttachment(node: ProofNode): boolean {
  return node.action === 'index_artifacts';
}

export function isProofObservation(action: string): boolean {
  return !controlActions.has(action) && !assertionActions.has(action);
}

/** Reads that the app or its bridge answers. That shows the target is alive, never what it does. */
export function isTargetLivenessCheck(action: string): boolean {
  return action === 'app.status';
}

/**
 * `state_read` only projects another node's output, so it observes what its source observes. A
 * chain of reads that ends at a known node which is not an observation (an `index_artifacts`
 * listing, a `set`, an assertion's own result) observed nothing. A source planning cannot resolve
 * (a template) is checked against the trace when claims are derived.
 */
function readsNonObservation(id: string, nodes: ReadonlyMap<string, ProofNode>): boolean {
  const seen = new Set<string>();
  for (let current = id; !seen.has(current); ) {
    seen.add(current);
    const node = nodes.get(current);
    if (!node) return false;
    if (node.action !== 'state_read') return !isProofObservation(node.action);
    current = proofAssertionSource(current, node);
  }
  // A read of itself observes nothing.
  return true;
}

const authoredSource = (node: ProofNode) => String(node.source ?? node.node ?? '');

export function proofAssertionSource(id: string, node: ProofNode): string {
  return qualifyProofNodeRef(id, authoredSource(node));
}

export function qualifyProofNodeRef(id: string, target: string): string {
  const prefix = id.includes('/') ? id.slice(0, id.lastIndexOf('/') + 1) : '';
  return prefix + target;
}

/** Non-vacuous expectation presence; parameter parsing remains the registered handler's job. */
function hasProofExpectation(node: ProofNode): boolean {
  const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  const meaningfulAssertion = (value: unknown): boolean => {
    if (!isRecord(value)) return false;
    if (text(value.operator)) return true;
    const group = value.all ?? value.any ?? value.none;
    return Array.isArray(group) && group.length > 0 && group.every(meaningfulAssertion);
  };
  if (node.action === 'assert_output')
    return text(node.contains) || text(node.match) || meaningfulAssertion(node.assert);
  if (node.action === 'assert_json') return meaningfulAssertion(node.assert);
  if (node.action === 'assert_file') return text(node.path) && text(node.contains);
  return (
    node.action === 'ui.wait_for' &&
    [node.selector, node.test_id, node.testID, node.text, node.expected].some(text)
  );
}

/** Qualified nodes with the order in which the graph can execute them, through called recipes. */
export class OrderedProofNodes extends Map<string, ProofNode> {
  readonly #previous = new Map<string, Set<string>>();

  link(id: string, previous: readonly string[]): void {
    this.#previous.set(id, new Set([...(this.#previous.get(id) ?? []), ...previous]));
  }

  /** Every node that some path from the entry executes before this one. */
  before(id: string): Set<string> {
    const found = new Set<string>();
    const queue = [id];
    for (let next = queue.pop(); next !== undefined; next = queue.pop())
      for (const previous of this.#previous.get(next) ?? [])
        if (!found.has(previous)) {
          found.add(previous);
          queue.push(previous);
        }
    return found;
  }
}

/** An older `proofRule` leaves the execution order out, so its package replays the rule it ran under. */
export function collectProofNodes(
  recipe: ProofDocument,
  documents: ReadonlyMap<string, ProofDocument>,
  proofRule: unknown = PROOF_INFERENCE_VERSION,
): Map<string, ProofNode> {
  const pruneStaticSwitches = prunesStaticSwitches(proofRule);
  const nodes = new OrderedProofNodes();
  /** Returns the ends a passing run reaches: what follows the caller's node runs after them. */
  function collect(
    document: ProofDocument,
    prefix = '',
    stack = new Set<string>(),
    caller: readonly string[] = [],
    callParams?: Readonly<Record<string, unknown>>,
  ): readonly string[] {
    const { entry, teardown, nodes: local } = document.workflow;
    const schemaProps = document.paramsSchema?.properties;
    const effectiveParams = pruneStaticSwitches ? callParams : undefined;
    const pruneLocal = Boolean(effectiveParams && (entry !== undefined || teardown !== undefined));
    const active = new Set<string>();
    if (entry !== undefined) {
      for (const id of reachableStaticNodes(local, entry, effectiveParams, schemaProps))
        active.add(id);
    }
    if (teardown !== undefined) {
      for (const id of reachableStaticNodes(local, teardown, effectiveParams, schemaProps))
        active.add(id);
    }
    const lastOf = new Map<string, readonly string[]>();
    for (const [id, node] of Object.entries(local)) {
      if (pruneLocal && !active.has(id)) continue;
      nodes.set(prefix + id, { ...node });
      lastOf.set(id, [prefix + id]);
      if (node.action === 'call' && typeof node.ref === 'string') {
        const ref = normalizeRecipeRef(node.ref);
        if (stack.has(ref)) throw new Error('Recursive recipe proof.');
        const nested = documents.get(ref);
        if (!nested) throw new Error(`Missing resolved recipe ${ref}.`);
        const nestedParams = isRecord(node.params) ? node.params : {};
        lastOf.set(
          id,
          collect(nested, `${prefix}${id}/`, new Set(stack).add(ref), [prefix + id], nestedParams),
        );
      }
    }
    const run = (start: string | undefined, previous: readonly string[]): readonly string[] => {
      if (start === undefined) return previous;
      nodes.link(prefix + start, previous);
      const ends: string[] = [];
      for (const id of reachableStaticNodes(local, start, effectiveParams, schemaProps)) {
        const node = local[id]!;
        if (node.action === 'end' && node.status !== 'fail' && node.status !== 'unknown')
          ends.push(prefix + id);
        const chosen = staticSwitchTargets(node, effectiveParams, schemaProps);
        const targets = chosen ?? [node.next, node.default, ...Object.values(node.cases ?? {})];
        for (const target of targets)
          if (target !== undefined) nodes.link(prefix + target, lastOf.get(id)!);
      }
      return ends;
    };
    const passed = run(entry, caller);
    const cleaned = run(teardown, passed);
    return passed.length ? cleaned : passed;
  }
  collect(recipe);
  return ORDERED_PROOF_RULES.has(proofRule) ? nodes : new Map(nodes);
}

/** A value only a parameter decides has no polarity here, so it never anchors an absence check. */
function waitPolarity(node: ProofNode): 'present' | 'absent' | undefined {
  const aliased = node.visible === false ? 'absent' : node.visible === true ? 'visible' : undefined;
  const expected =
    node.hidden === true
      ? 'hidden'
      : (node.expected ?? aliased ?? (node.visible === undefined ? 'present' : undefined));
  const text = String(expected).toLowerCase();
  if (text === 'present' || text === 'visible') return 'present';
  return text === 'absent' || text === 'hidden' || text === 'not_present' ? 'absent' : undefined;
}

/**
 * Whether an earlier node makes a ui.wait_for an observation of the journey. An absence check also
 * accepts an earlier presence check: without one, a blank or wrong screen passes it. Nodes without
 * an execution order replay the rule their package was recorded under, where only input counted.
 */
function anchorsWait(
  wait: ProofNode,
  earlier: ProofNode | undefined,
  nodes: ReadonlyMap<string, ProofNode>,
): boolean {
  if (!earlier) return false;
  if (PROOF_INPUT_ACTIONS.has(earlier.action)) return true;
  if (!(nodes instanceof OrderedProofNodes)) return false;
  return (
    earlier.action === 'ui.navigate' ||
    (earlier.action === 'ui.wait_for' &&
      waitPolarity(wait) === 'absent' &&
      waitPolarity(earlier) === 'present')
  );
}

/** Preflight eligibility never asserts that an expectation was actually executed. */
export function potentiallyEligibleProof(
  id: string,
  nodes: ReadonlyMap<string, ProofNode>,
): boolean {
  const node = nodes.get(id);
  if (!node) return false;
  if (node.action === 'call')
    return [...nodes.keys()].some(
      (child) => child.startsWith(`${id}/`) && potentiallyEligibleProof(child, nodes),
    );
  if (!hasProofExpectation(node)) return false;
  if (node.action === 'assert_output') {
    const sourceId = proofAssertionSource(id, node);
    const source = nodes.get(sourceId);
    return Boolean(
      source && isProofObservation(source.action) && !readsNonObservation(sourceId, nodes),
    );
  }
  if (node.action === 'ui.wait_for')
    return [...(nodes instanceof OrderedProofNodes ? nodes.before(id) : nodes.keys())].some(
      (earlier) => anchorsWait(node, nodes.get(earlier), nodes),
    );
  return (
    (node.action === 'assert_json' || node.action === 'assert_file') &&
    typeof node.path === 'string'
  );
}

/** All eligible child assertions are retained; the singular API returns the last one. */
export function executedProofIndex(
  id: string,
  nodes: ReadonlyMap<string, ProofNode>,
  entries: readonly ProofTraceEntry[],
  artifacts: readonly { path: string; category?: string }[],
  before = entries.length,
): number | null {
  return executedProofIndices(id, nodes, entries, artifacts, before).at(-1) ?? null;
}

export function executedProofIndices(
  id: string,
  nodes: ReadonlyMap<string, ProofNode>,
  entries: readonly ProofTraceEntry[],
  artifacts: readonly { path: string; category?: string }[],
  before = entries.length,
): number[] {
  const node = nodes.get(id);
  if (!node) return [];
  const currentIndex = lastTraceIndex(entries, id, before);
  const current = entries[currentIndex];
  if (!current || current.action !== node.action) return [];
  if (!current.ok && current.cause_class && current.cause_class !== 'subject') return [];
  if (node.action === 'call') {
    const children = [...nodes.keys()]
      .filter((key) => key.startsWith(`${id}/`))
      .flatMap((key) => executedProofIndices(key, nodes, entries, artifacts, currentIndex));
    if (!children.length) return [];
    return current.ok ? [...new Set(children)].sort((a, b) => a - b) : [currentIndex];
  }
  if (!assertionActions.has(node.action) || !hasProofExpectation(node)) return [];
  if (current.ok && (!current.output || typeof current.output !== 'object')) return [];
  if (node.action === 'assert_output')
    return observesSource(id, node, nodes, entries, currentIndex) ? [currentIndex] : [];
  if (node.action === 'ui.wait_for')
    return executedAnchor(node, nodes, entries.slice(0, currentIndex)) ? [currentIndex] : [];
  if (node.action === 'assert_file') {
    const observation = current.ok ? current.output : current.error_details;
    return isRecord(observation) &&
      hasProofExpectation({ ...observation, action: 'assert_file' }) &&
      observation.matched === current.ok
      ? [currentIndex]
      : [];
  }
  return typeof node.path === 'string' &&
    artifacts.some((artifact) => artifact.path === node.path && artifact.category === 'proof')
    ? [currentIndex]
    : [];
}

/** Whether a node that passed before a ui.wait_for makes it an observation of the journey. */
function executedAnchor(
  wait: ProofNode,
  nodes: ReadonlyMap<string, ProofNode>,
  earlier: readonly ProofTraceEntry[],
): boolean {
  return earlier.some(
    (entry) =>
      entry.ok &&
      anchorsWait(
        wait,
        { ...nodes.get(entry.nodeId ?? entry.id ?? ''), action: entry.action },
        nodes,
      ),
  );
}

/**
 * The trace index of the observation an `assert_output` checked, or null when its source did not
 * run before it or observed nothing. A `state_read` observes what its executed source observed:
 * the source it recorded at run time (a templated source resolves only then), followed back
 * through the trace to an executed observation.
 */
export function observedSourceIndex(
  id: string,
  node: ProofNode,
  nodes: ReadonlyMap<string, ProofNode>,
  entries: readonly ProofTraceEntry[],
  currentIndex: number,
): number | null {
  const seen = new Set<string>();
  let index = currentIndex;
  for (let current = proofAssertionSource(id, node); !seen.has(current); ) {
    seen.add(current);
    index = lastTraceIndex(entries, current, index);
    const entry = entries[index];
    const read = nodes.get(current);
    if (!entry || !read || read.action !== entry.action || !isProofObservation(read.action))
      return null;
    if (read.action !== 'state_read') return index;
    const recorded = isRecord(entry.output) ? entry.output.source : undefined;
    const source = typeof recorded === 'string' && recorded ? recorded : authoredSource(read);
    // The runner refuses a read without a source, so only a hand-made trace reaches this; it
    // keeps the read itself as the observation, as before.
    if (!source) return index;
    // A template the trace did not record resolving cannot be followed.
    if (source.includes('{{')) return null;
    current = qualifyProofNodeRef(current, source);
  }
  return null;
}

const observesSource = (...args: Parameters<typeof observedSourceIndex>) =>
  observedSourceIndex(...args) !== null;

function lastTraceIndex(
  entries: readonly ProofTraceEntry[],
  id: string,
  before = entries.length,
): number {
  for (let index = before - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if ((entry.nodeId ?? entry.id) === id) return index;
  }
  return -1;
}
