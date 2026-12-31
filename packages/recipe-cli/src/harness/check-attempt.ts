// One recorded attempt of a task's recipe, and what each of its checks expects. Expectations are
// compared by content: parameters, defaults and the outputs a value names are followed to what
// decides them, so moving a value into a parameter is no change and editing that parameter is.
import {
  applyRecipeParamDefaults,
  canonicalRecipeJson,
  digestRecipeDocument,
  isRecord,
  normalizeRecipeClaimId,
  normalizeRecipeRef,
  parseRecipeTemplate,
  type RecipeClaimDeclaration,
  type RecipeTemplateReference,
  replaceRecipeTemplates,
  resolvedRecipeArtifactPath,
} from '@farmslot/protocol';
import { resolveRecipeValue } from '@farmslot/recipe-runner';
import {
  planRecipeEvidence,
  proofDocument,
  recordedProofRule,
} from '@farmslot/recipe-runner/evidence';

import { readContainedJsonArtifact } from './artifact-files.js';

export type CheckNode = Record<string, unknown> & { action: string };

export interface CheckAttempt {
  id: string;
  status: string;
  startedAt: string;
  recipe: unknown;
  /** The recipes it calls, by reference. */
  recipes?: ReadonlyMap<string, unknown>;
  /** The attempt's parameters, as its invocation recorded them. */
  params: Record<string, unknown>;
  /** Every node of the recipe and of the recipes it calls, by its trace id. */
  nodes: ReadonlyMap<string, CheckNode>;
  trace: readonly Record<string, unknown>[];
}

/** The documents of a package that say what an attempt checked. */
export interface AttemptDocuments {
  summary?: unknown;
  trace?: unknown;
  recipe?: unknown;
  invocation?: unknown;
  recipeResolution?: unknown;
  /** By digest. */
  resolvedRecipes?: Readonly<Record<string, unknown>>;
}

const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;

const readDocument = (dir: string, file: string): Promise<unknown> =>
  readContainedJsonArtifact(dir, file, MAX_DOCUMENT_BYTES, file);

const invalidPackage = (code: string) => Object.assign(new Error(code), { code });

/** A run still in progress, or stopped before its package was written, has no summary to read. */
export async function readAttemptSummary(
  dir: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const summary = await readDocument(dir, 'summary.json');
    return isRecord(summary) ? summary : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function dependenciesOf(resolution: unknown): { ref: string; digest: string }[] {
  const dependencies = isRecord(resolution) ? resolution.dependencies : undefined;
  if (!Array.isArray(dependencies)) throw invalidPackage('INVALID_RESOLUTION');
  return dependencies.map((dependency) => {
    if (!isRecord(dependency) || !resolvedRecipeArtifactPath(dependency.digest))
      throw invalidPackage('INVALID_DIGEST');
    return { ref: String(dependency.ref), digest: String(dependency.digest) };
  });
}

/** The documents of the package in `dir`; `live` replaces those its run has not written yet. */
export async function readAttemptDocuments(
  dir: string,
  live: Pick<AttemptDocuments, 'summary' | 'trace'>,
): Promise<AttemptDocuments> {
  const recipeResolution = await readDocument(dir, 'recipe-resolution.json');
  const resolvedRecipes: Record<string, unknown> = {};
  for (const { digest } of dependenciesOf(recipeResolution))
    resolvedRecipes[digest] = await readDocument(dir, resolvedRecipeArtifactPath(digest)!);
  return {
    summary: live.summary,
    trace: live.trace ?? (await readDocument(dir, 'trace.json')),
    recipe: await readDocument(dir, 'recipe.json'),
    invocation: await readDocument(dir, 'recipe-invocation.json'),
    recipeResolution,
    resolvedRecipes,
  };
}

/** Undefined for a gateway-authorised repair, which re-proves chosen claims by design. */
export function checkAttempt(id: string, documents: AttemptDocuments): CheckAttempt | undefined {
  const { recipe, summary, trace } = documents;
  const invocation = isRecord(documents.invocation) ? documents.invocation : {};
  if (invocation.repair !== undefined) return undefined;
  if (!isRecord(recipe) || !isRecord(summary)) throw invalidPackage('INVALID_RECIPE');
  const recipes = new Map(
    dependenciesOf(documents.recipeResolution).map(({ ref, digest }) => [
      ref,
      documents.resolvedRecipes?.[digest],
    ]),
  );
  const { nodes } = planRecipeEvidence(
    proofDocument(recipe),
    new Map([...recipes].map(([ref, document]) => [ref, proofDocument(document)])),
    Array.isArray(invocation.claims) ? (invocation.claims as RecipeClaimDeclaration[]) : undefined,
    recordedProofRule(invocation),
  );
  const entries = isRecord(trace) ? trace.entries : trace;
  return {
    id,
    status: String(summary.status),
    startedAt: String(summary.startedAt),
    recipe,
    recipes,
    params: isRecord(invocation.params) ? invocation.params : {},
    nodes: nodes as ReadonlyMap<string, CheckNode>,
    trace: Array.isArray(entries) ? entries.filter(isRecord) : [],
  };
}

/** What a node says about itself, where it leads and how long it tries; not what it expects. */
const NOT_EXPECTATION =
  /^(?:intent|title|label|description|proves|next|default|cases|source|node|claimBindings|captureClaimBindings|retry.*|timeout.*|poll.*|interval.*)$/u;

const parentPrefix = (id: string) => id.slice(0, id.lastIndexOf('/') + 1);
const paramsSchemaOf = (recipe: unknown) => (isRecord(recipe) ? recipe.paramsSchema : undefined);

/** The expectations of one attempt, each worked out once. */
export class AttemptChecks {
  readonly #scopes = new Map<string, Record<string, unknown>>();
  readonly #expected = new Map<string, Record<string, unknown>>();
  /** The nodes being worked out. Loops may read each other's outputs. */
  readonly #open = new Set<string>();
  /** A result cut short by a loop depends on where it started, so it is not kept. */
  #cut = false;
  #byContent?: Map<string, string[]>;
  readonly #last: ReadonlyMap<string, Record<string, unknown>>;

  constructor(readonly attempt: CheckAttempt) {
    this.#last = new Map(
      attempt.trace.map((entry) => [String(entry.nodeId ?? entry.id ?? ''), entry]),
    );
  }

  /** The last execution of each node: a retry's result replaces the one before it. */
  executions(): ReadonlyMap<string, Record<string, unknown>> {
    return this.#last;
  }

  /** The claims a node proves. A claim no caller binds counts by its own name, not its path. */
  claims(id: string): string[] {
    const proves = this.attempt.nodes.get(id)?.proves;
    return (Array.isArray(proves) ? proves : [])
      .filter((claim) => typeof claim === 'string')
      .map((claim) => normalizeRecipeClaimId(claim).replace(/^.*\//u, '*/'));
  }

  /** What a node expects, and of what: the node it reads counts by content, not by name. */
  expected(id: string): Record<string, unknown> {
    const known = this.#expected.get(id);
    if (known) return known;
    if (this.#open.has(id)) {
      this.#cut = true;
      return {};
    }
    this.#open.add(id);
    const fields = this.#fields(id, this.attempt.nodes.get(id)!);
    this.#open.delete(id);
    if (!this.#cut) this.#expected.set(id, fields);
    if (this.#open.size === 0) this.#cut = false;
    return fields;
  }

  /** The nodes that expect the same as `content`, in the recipe's order. */
  withContent(content: string): readonly string[] {
    if (!this.#byContent) {
      this.#byContent = new Map();
      for (const id of this.attempt.nodes.keys()) {
        const key = canonicalRecipeJson(this.expected(id));
        const ids = this.#byContent.get(key);
        if (ids) ids.push(id);
        else this.#byContent.set(key, [id]);
      }
    }
    return this.#byContent.get(content) ?? [];
  }

  #fields(id: string, node: CheckNode): Record<string, unknown> {
    // A call does what its nodes do, and they already include the parameters they use.
    if (node.action === 'call')
      return { action: 'call', nodes: this.#childrenOf(id).map((child) => this.#digest(child)) };
    const prefix = parentPrefix(id);
    const fields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node))
      if (!NOT_EXPECTATION.test(key)) fields[key] = this.#resolve(value, prefix);
    const source = this.#resolve(node.source ?? node.node, prefix);
    if (source !== undefined)
      fields.source =
        typeof source === 'string' && this.attempt.nodes.has(prefix + source)
          ? this.#digest(prefix + source)
          : source;
    return fields;
  }

  #childrenOf(id: string): string[] {
    const prefix = `${id}/`;
    return [...this.attempt.nodes.keys()].filter((child) => parentPrefix(child) === prefix);
  }

  /** Fixed size, so a chain of nodes that read each other cannot grow the comparison. */
  #digest(id: string): string {
    return digestRecipeDocument(this.expected(id));
  }

  /** The parameters in scope for the nodes under `prefix`, with their recipe's defaults. */
  #params(prefix: string): Record<string, unknown> {
    const known = this.#scopes.get(prefix);
    if (known) return known;
    const { nodes, params, recipe, recipes } = this.attempt;
    const callId = prefix.slice(0, -1);
    const call = nodes.get(callId);
    const given = call ? this.#resolve(call.params, parentPrefix(callId)) : params;
    const called = call ? recipes?.get(normalizeRecipeRef(String(call.ref))) : recipe;
    const scope = applyRecipeParamDefaults(isRecord(given) ? given : {}, paramsSchemaOf(called));
    if (!this.#cut) this.#scopes.set(prefix, scope);
    return scope;
  }

  /** `value` with each reference replaced by what decides it. */
  #resolve(value: unknown, prefix: string): unknown {
    if (typeof value === 'string') {
      const exact = parseRecipeTemplate(value);
      if (exact) return this.#reference(exact, value, prefix);
      return replaceRecipeTemplates(value, (reference, template) => {
        const found = this.#reference(reference, template, prefix);
        return typeof found === 'string' ? found : canonicalRecipeJson(found);
      });
    }
    if (Array.isArray(value)) return value.map((entry) => this.#resolve(entry, prefix));
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, this.#resolve(entry, prefix)]),
    );
  }

  #reference(reference: RecipeTemplateReference, template: string, prefix: string): unknown {
    if (reference.source === 'outputs') return this.#output(reference.path, prefix);
    const scope = this.#params(prefix);
    const found = resolveRecipeValue(template, scope, undefined, { lenient: true });
    if (found !== template) return found;
    // Only the run knows a value inside another node's output: compare what produces it.
    const [name, ...rest] = reference.path.split('.');
    return Object.hasOwn(scope, name!) ? { path: rest.join('.'), of: scope[name!] } : template;
  }

  #output(reference: string, prefix: string): unknown {
    const [name, ...rest] = reference.split('.');
    const id = prefix + name;
    const node = this.attempt.nodes.get(id);
    if (!node) return { output: reference };
    // A call's output holds the outputs of the nodes it ran.
    if (node.action === 'call' && rest[0] === 'outputs' && rest.length > 1)
      return this.#output(rest.slice(1).join('.'), `${id}/`);
    return { path: rest.join('.'), of: this.#digest(id) };
  }
}
