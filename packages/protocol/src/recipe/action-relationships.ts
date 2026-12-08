import {
  addFinding,
  createContext,
  finishResult,
  hasOwn,
  isNonEmptyString,
  isRecord,
  type MutableValidationContext,
  type RecipeValidationResult,
} from './common.js';
import { hasRecipeTemplate, replaceRecipeTemplates } from './template.js';

function isDeferredTemplate(value: unknown): boolean {
  return typeof value === 'string' && hasRecipeTemplate(value);
}

function validateEnabledWait(
  ctx: MutableValidationContext,
  node: Record<string, unknown>,
  path: string,
): void {
  const issue = (field: string, message: string) =>
    addFinding(ctx, 'error', 'recipe.invalid_enabled_wait', `${path}.${field}`, message);
  if (!isDeferredTemplate(node.enabled) && typeof node.enabled !== 'boolean') {
    issue('enabled', 'ui.wait_for.enabled must resolve to a boolean.');
  }
  if (
    !isDeferredTemplate(node.expected) &&
    node.expected !== 'present' &&
    node.expected !== 'visible'
  ) {
    issue('expected', 'Enabled waits require explicit expected=present or visible.');
  }
  for (const alias of ['visible', 'hidden']) {
    if (node[alias] !== undefined) {
      issue(alias, 'Enabled waits do not accept visible or hidden aliases.');
    }
  }
  for (const field of ['text', 'label', 'text_contains']) {
    if (node[field] !== undefined) {
      issue(field, 'Enabled waits require an exact selector or test ID, not text targeting.');
    }
  }
  const hasSelector = node.selector !== undefined;
  const hasId = node.test_id !== undefined || node.testID !== undefined;
  if (hasSelector === hasId) {
    issue('selector', 'Enabled waits require exactly one selector or test ID.');
  }
  for (const field of ['selector', 'test_id', 'testID']) {
    if (node[field] !== undefined && !isNonEmptyString(node[field])) {
      issue(field, 'Enabled wait targets must be nonempty strings.');
    }
  }
  if (
    node.test_id !== undefined &&
    node.testID !== undefined &&
    !isDeferredTemplate(node.test_id) &&
    !isDeferredTemplate(node.testID) &&
    node.test_id !== node.testID
  ) {
    issue('testID', 'Enabled waits cannot use conflicting test ID aliases.');
  }
}

function validateWatchLogs(
  ctx: MutableValidationContext,
  node: Record<string, unknown>,
  path: string,
): void {
  const timeout = node.timeout_ms;
  if (
    timeout !== undefined &&
    !isDeferredTemplate(timeout) &&
    (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 0 || timeout > 60_000)
  ) {
    addFinding(
      ctx,
      'error',
      'recipe.invalid_log_window',
      `${path}.timeout_ms`,
      'watch_logs.timeout_ms must be an integer from 0 through 60000.',
    );
  }
  if (
    typeof timeout === 'number' &&
    timeout > 0 &&
    (typeof node.contains !== 'string' || node.contains.length === 0)
  ) {
    addFinding(
      ctx,
      'error',
      'recipe.missing_log_condition',
      `${path}.contains`,
      'A positive watch_logs.timeout_ms requires nonempty contains.',
    );
  }
  if (node.scope !== 'file' && typeof node.path === 'string') {
    let outputDependent = false;
    replaceRecipeTemplates(node.path, (reference, template) => {
      if (reference.source === 'outputs') outputDependent = true;
      return template;
    });
    if (outputDependent) {
      addFinding(
        ctx,
        'error',
        'recipe.unbound_run_log_path',
        `${path}.path`,
        'Output-derived watch_logs paths require explicit scope=file; run paths must resolve before producers execute.',
      );
    }
  }
}

function validateSwitchAction(
  ctx: MutableValidationContext,
  node: Record<string, unknown>,
  path: string,
): void {
  for (const field of ['value', 'equals'] as const) {
    if (!hasOwn(node, field)) continue;
    if (!isDeferredTemplate(node[field]) && !isNonEmptyString(node[field])) {
      addFinding(
        ctx,
        'error',
        'recipe.invalid_switch',
        `${path}.${field}`,
        `switch.${field} must be a non-empty string.`,
      );
    }
  }
}

function validateGestureMotion(
  ctx: MutableValidationContext,
  action: string,
  node: Record<string, unknown>,
  path: string,
): void {
  const hasPath = hasOwn(node, 'path');
  const hasDelta = hasOwn(node, 'delta');
  if (hasPath !== hasDelta) return;
  addFinding(
    ctx,
    'error',
    'recipe.invalid_gesture_motion',
    path,
    `${action} requires exactly one of path or delta.`,
  );
}

export function validateOfficialActionRelationships(
  ctx: MutableValidationContext,
  action: string,
  node: Record<string, unknown>,
  path: string,
): void {
  if (action === 'ui.wait_for' && node.enabled !== undefined) {
    validateEnabledWait(ctx, node, path);
    return;
  }
  if (action === 'watch_logs') {
    validateWatchLogs(ctx, node, path);
    return;
  }
  if (action === 'switch') {
    validateSwitchAction(ctx, node, path);
    return;
  }
  if (action === 'ui.pan' || action === 'ui.drag') {
    validateGestureMotion(ctx, action, node, path);
  }
}

/** Shared input relationships for direct transports and resolved recipe nodes. */
export function validateRecipeActionRelationships(node: unknown): RecipeValidationResult {
  const ctx = createContext();
  if (!isRecord(node) || !isNonEmptyString(node.action)) {
    addFinding(ctx, 'error', 'recipe.invalid_action_node', 'node', 'Action node is invalid.');
  } else {
    validateOfficialActionRelationships(ctx, node.action, node, 'node');
  }
  return finishResult(ctx);
}
