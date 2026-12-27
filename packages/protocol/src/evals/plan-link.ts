// The `state` a Command Center plan link carries, and the part of it another app can launch.
/** One arm of a linked plan that only picks its runner and model. */
export interface EvalLinkedArm {
  id: string;
  runner: string;
  model: string;
  /** Only a name the operator typed. */
  label: string;
  /** The arm is a no-recipe baseline. */
  noRecipes?: true;
}

export interface EvalLinkedPlan {
  /** Case ids taken from the link's dataset; null takes all of them. */
  picked: string[] | null;
  arms: EvalLinkedArm[];
  /** What the plan sets that a launch by runner, model and `No recipes` would drop; empty when it can be launched. */
  unsupported: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export function encodeEvalPlanState(state: object): string {
  const bytes = new TextEncoder().encode(JSON.stringify(state));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function decodeEvalPlanState(value: string): Record<string, unknown> | null {
  try {
    const padded =
      value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRecord(parsed) ? parsed : null;
  } catch (_error) {
    // A link is user-editable. Callers treat an unreadable one as no plan or refuse it.
    return null;
  }
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** What an arm sets beyond its runner, model, name and `No recipes`, as the operator would call it. */
function extraArmSettings(row: Record<string, unknown>): string[] {
  const set = (label: string, ...keys: string[]) =>
    keys.some((key) => text(row[key])) ? label : '';
  return [
    row.noRecipes === true ? '' : set('recipe libraries', 'recipeLibraries'),
    set('a skills ref', 'skillsRef'),
    set('a worker template', 'templatePath', 'templateHash'),
    set('a base recipe', 'baseRecipePath', 'baseRecipeHash'),
    set('a prompt', 'promptName', 'promptHash'),
    row.noRecipes === true || ['', 'current'].includes(text(row.harnessRef)) ? '' : 'a harness ref',
    ['', 'none'].includes(text(row.reviewMode)) ? '' : 'a review label',
    row.repeat === true ? 'a repeated arm' : '',
  ].filter(Boolean);
}

/** The matrix a plan link describes; null when the link carries none. */
export function evalLinkedPlan(encoded: string): EvalLinkedPlan | null {
  if (!encoded) return null;
  const state = decodeEvalPlanState(encoded);
  if (!state) return { picked: null, arms: [], unsupported: ['settings that cannot be read'] };
  const candidates = Array.isArray(state.candidates) ? state.candidates.filter(isRecord) : [];
  const rows = candidates.filter((row) => row.enabled !== false);
  const ownCases = Array.isArray(state.selected) && state.selected.length > 0;
  return {
    picked: Array.isArray(state.picked)
      ? state.picked.filter((id) => typeof id === 'string')
      : null,
    arms: rows.map((row, index) => ({
      id: text(row.id) || `candidate-${index + 1}`,
      runner: text(row.runner),
      model: text(row.model),
      label: text(row.label),
      ...(row.noRecipes === true ? { noRecipes: true as const } : {}),
    })),
    unsupported: [
      ...(ownCases ? ['cases outside the dataset'] : []),
      ...(candidates.length && !rows.length ? ['only arms that are turned off'] : []),
      ...new Set(rows.flatMap(extraArmSettings)),
    ],
  };
}
