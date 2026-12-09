import {
  addFinding,
  hasOwn,
  isNonEmptyString,
  isRecord,
  type MutableValidationContext,
} from './common.js';
import { hasRecipeTemplate } from './template.js';

const CALL_NODE_FIELDS = new Set([
  'action',
  'intent',
  'ref',
  'params',
  'proves',
  'next',
  'claimBindings',
]);

export function validateActionSpecificNode(
  ctx: MutableValidationContext,
  nodeId: string,
  action: string,
  node: Record<string, unknown>,
  path: string,
): void {
  if (action === 'call') {
    for (const field of Object.keys(node)) {
      if (!CALL_NODE_FIELDS.has(field)) {
        addFinding(
          ctx,
          'error',
          'workflow.invalid_call_field',
          `${path}.${field}`,
          `Call nodes do not support ${field}.`,
        );
      }
    }
    if (!isNonEmptyString(node.ref)) {
      addFinding(
        ctx,
        'error',
        'workflow.invalid_call_ref',
        `${path}.ref`,
        'call.ref must be a non-empty recipe id.',
      );
    }
    if (hasOwn(node, 'params') && !isRecord(node.params)) {
      addFinding(
        ctx,
        'error',
        'workflow.invalid_call_params',
        `${path}.params`,
        'call.params must be an object.',
      );
    }
    return;
  }

  if (action === 'index_artifacts' && Array.isArray(node.artifacts)) {
    node.artifacts.forEach((artifact, index) => {
      if (
        isRecord(artifact) &&
        hasOwn(artifact, 'nodeId') &&
        isNonEmptyString(artifact.nodeId) &&
        !hasRecipeTemplate(artifact.nodeId) &&
        artifact.nodeId !== nodeId
      ) {
        addFinding(
          ctx,
          'error',
          'workflow.invalid_index_artifact_node_id',
          `${path}.artifacts[${index}].nodeId`,
          `index_artifacts entry nodeId ${artifact.nodeId} must match indexing node ${nodeId} or be omitted.`,
        );
      }
    });
  }
}
