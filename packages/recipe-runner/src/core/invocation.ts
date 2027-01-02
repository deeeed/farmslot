import {
  digestRecipeDocument,
  isRecord,
  RECIPE_PUBLIC_PARAM_KEY_PATTERN,
  RECIPE_REDACTED_PARAM_KEY_PATTERN,
  type RecipeClaimDeclaration,
  type RecipeComparisonDependency,
  type RecipeValidationFinding,
} from '@farmslot/protocol';

import { PROOF_INFERENCE_VERSION } from '../evidence/assertions.js';

import type { RecipeRunSource } from './types.js';

const SENSITIVE_KEY = RECIPE_REDACTED_PARAM_KEY_PATTERN;
const PUBLIC_KEY_INDEX = RECIPE_PUBLIC_PARAM_KEY_PATTERN;

export interface RecipeInvocationDocument extends RecipeRunSource {
  version: 1;
  /**
   * The proof rules this run was judged under; Farmslot runs before 3 omit it. Without it, any UI
   * action in a called subtree makes an undeclared proof mode visual; from 2, only the qualifying
   * assertions and their sources do. Before 3, a ui.wait_for proved only after UI input; 3 also
   * accepts navigation and, for absence, a presence check. From 4, a claim that only app.status
   * backs is missing, a retry group keeps every assertion of its last call, and each claim states
   * its evidence class. From 5, static parameter switches inside called recipes prune unreachable
   * branches during proof planning.
   */
  proofInferenceVersion?: 2 | 3 | 4 | typeof PROOF_INFERENCE_VERSION;
  recipeDigest: string;
  startedAt: string;
  params: Record<string, unknown>;
  redactedPaths: string[];
  claims?: readonly RecipeClaimDeclaration[];
  recipeRunId?: string;
  comparisonDependencies?: readonly RecipeComparisonDependency[];
  /** Gateway-authorised repair this execution re-proves; binds the retained scope bytes. */
  repair?: { repairId: string; scopeDigest: string };
  /** The provider's declaration that this run's target has no video recorder. */
  recordingUnsupportedReason?: string;
}

/** Retain typed public inputs without recording credential-bearing fields. */
export function redactRecipeParams(
  params: Record<string, unknown>,
  schema: unknown,
): Pick<RecipeInvocationDocument, 'params' | 'redactedPaths'> {
  const redactedPaths: string[] = [];
  function visit(value: unknown, definition: unknown, pointer: string): unknown {
    if (Array.isArray(value)) {
      return value.map((entry, index) =>
        visit(entry, isRecord(definition) ? definition.items : undefined, `${pointer}/${index}`),
      );
    }
    if (isRecord(value)) {
      const properties =
        isRecord(definition) && isRecord(definition.properties) ? definition.properties : {};
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => {
          const child = properties[key];
          const childPath = `${pointer}/${key.replace(/~/gu, '~0').replace(/\//gu, '~1')}`;
          const publicIndex =
            PUBLIC_KEY_INDEX.test(key) &&
            isRecord(child) &&
            child.type === 'integer' &&
            Number.isSafeInteger(entry) &&
            Number(entry) >= 0;
          if (SENSITIVE_KEY.test(key) && !publicIndex) {
            redactedPaths.push(childPath);
            return [key, '<redacted>'];
          }
          return [key, visit(entry, child, childPath)];
        }),
      );
    }
    if (typeof value === 'string') {
      const redacted = value
        .replace(/(\w+:\/\/)[^/@\s:]+:[^/@\s]+@/gu, '$1<redacted>@')
        .replace(
          /((?:api[-_]?key|auth|credential|mnemonic|pass(?:word)?|private[-_]?key|secret|seed|srp|token|vault)=)[^\s]+/giu,
          '$1<redacted>',
        );
      if (redacted !== value) redactedPaths.push(pointer);
      return redacted;
    }
    return value;
  }
  return { params: visit(params, schema, '') as Record<string, unknown>, redactedPaths };
}

function sanitizeRedactedPointer(pointer: string, schema: unknown, value: unknown): string {
  const segments = pointer.split('/').filter(Boolean);
  let currentSchema: unknown = schema;
  let currentValue: unknown = value;
  const safeSegments: string[] = [];
  for (const segment of segments) {
    if (Array.isArray(currentValue) && /^\d+$/u.test(segment)) {
      safeSegments.push(segment);
      const index = Number(segment);
      currentValue = currentValue[index];
      currentSchema = isRecord(currentSchema) ? currentSchema.items : undefined;
    } else if (
      isRecord(currentValue) &&
      isRecord(currentSchema) &&
      isRecord(currentSchema.properties) &&
      Object.hasOwn(currentSchema.properties, segment)
    ) {
      safeSegments.push(segment);
      currentValue = currentValue[segment];
      currentSchema = currentSchema.properties[segment];
    } else {
      safeSegments.push('<redacted-key>');
      currentValue = isRecord(currentValue) ? currentValue[segment] : undefined;
      currentSchema = undefined;
    }
  }
  return safeSegments.length > 0 ? `/${safeSegments.join('/')}` : '/';
}

/**
 * Authoring/preflight guard for root recipe inputs: flags effective parameter values that
 * `redactRecipeParams` would redact into `recipe-invocation.json` and fail artifact validation.
 */
export function validateRecipeRedactedParamValues(
  params: Record<string, unknown>,
  schema: unknown,
): RecipeValidationFinding[] {
  const { redactedPaths } = redactRecipeParams(params, schema);
  return redactedPaths.map((pointer) => {
    const safePointer = sanitizeRedactedPointer(pointer, schema, params);
    const safePath = safePointer === '/' ? 'params' : `params${safePointer.replaceAll('/', '.')}`;
    return {
      severity: 'error',
      code: 'recipe.redacted_param_value',
      path: safePath,
      message: `Effective parameter at ${safePointer} would be redacted in recipe-invocation.json and fail artifact validation (recipe.invalid_invocation). Pass a non-secret fixture reference (for example, fixture_path) and read the secret at execution time.`,
    };
  });
}

export function createRecipeInvocation(
  recipe: unknown,
  params: Record<string, unknown>,
  startedAt: string,
  claims?: readonly RecipeClaimDeclaration[],
  recipeRunId?: string,
  source: RecipeRunSource = {},
): RecipeInvocationDocument {
  return {
    version: 1,
    proofInferenceVersion: PROOF_INFERENCE_VERSION,
    ...(recipeRunId ? { recipeRunId } : {}),
    recipeDigest: digestRecipeDocument(recipe),
    startedAt,
    ...redactRecipeParams(params, isRecord(recipe) ? recipe.paramsSchema : undefined),
    ...(claims ? { claims } : {}),
    ...source,
  };
}

/** Reject mismatched or redacted inputs instead of validating a different execution. */
export function recordedRecipeParams(
  recipe: unknown,
  invocation: unknown,
  summary: unknown,
): Record<string, unknown> {
  if (
    !isRecord(invocation) ||
    invocation.version !== 1 ||
    !isRecord(invocation.params) ||
    !Array.isArray(invocation.redactedPaths) ||
    !invocation.redactedPaths.every((entry) => typeof entry === 'string') ||
    !isRecord(summary) ||
    typeof invocation.startedAt !== 'string' ||
    invocation.startedAt !== summary.startedAt ||
    invocation.recipeDigest !== digestRecipeDocument(recipe) ||
    summary.invocationDigest !== digestRecipeDocument(invocation)
  ) {
    throw new Error('Recipe invocation does not match the recorded recipe and execution summary.');
  }
  const safe = redactRecipeParams(
    invocation.params,
    isRecord(recipe) ? recipe.paramsSchema : undefined,
  );
  if (invocation.redactedPaths.length || safe.redactedPaths.length) {
    throw new Error(
      'Recipe invocation contains redacted parameters; use fixture references instead of credentials in recipe inputs.',
    );
  }
  return invocation.params;
}
