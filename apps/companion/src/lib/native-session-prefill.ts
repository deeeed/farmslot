import type { NativeSessionCatalogResult } from '@farmslot/protocol';
import { type NativeLaunchChoice, nativeLaunchContextKey } from '@farmslot/review-dispatch';

export interface NativeSessionPrefill {
  executionNodeId?: string;
  cwd?: string;
  runner?: string;
  model?: string;
}

export interface ResolvedNativeSessionPrefill {
  runnerId: string;
  modelId: string;
  contextKey: string;
  customCwd?: string;
  /** Set when an explicitly requested workspace/node was unavailable so setup never falls back silently. */
  unavailableTarget?: string;
}

/**
 * Match a "New session here" prefill target against the live native launch catalog and choices.
 * When `prefill.cwd` is explicitly requested and that node/workspace is unavailable, returns an
 * empty `contextKey` with `unavailableTarget` instead of silently selecting an unrelated workspace.
 */
export function resolveNativeSessionPrefill(input: {
  prefill?: NativeSessionPrefill;
  catalog: Pick<NativeSessionCatalogResult, 'runners'>;
  choices: readonly NativeLaunchChoice[];
}): ResolvedNativeSessionPrefill {
  const { prefill, catalog, choices } = input;
  const fallbackRunner = catalog.runners[0]?.runner ?? '';
  const requestedRunner = prefill?.runner?.trim();
  const runnerId =
    requestedRunner && catalog.runners.some((item) => item.runner === requestedRunner)
      ? requestedRunner
      : fallbackRunner;

  const modelId =
    requestedRunner && runnerId === requestedRunner ? (prefill?.model?.trim() ?? '') : '';

  const fallbackChoice = choices.find((choice) => !choice.unavailableReason);
  const requestedCwd = prefill?.cwd?.trim();
  const requestedNode = prefill?.executionNodeId?.trim() || 'local';

  if (requestedCwd) {
    const exactKey = nativeLaunchContextKey({ cwd: requestedCwd, executionNodeId: requestedNode });
    const exactMatch = choices.find(
      (choice) =>
        choice.kind === 'workspace' && choice.key === exactKey && !choice.unavailableReason,
    );
    if (exactMatch) {
      return {
        runnerId,
        modelId,
        contextKey: exactMatch.key,
      };
    }

    const customMatch = choices.find(
      (choice) =>
        choice.kind === 'custom' &&
        choice.executionNodeId === requestedNode &&
        !choice.unavailableReason,
    );
    if (customMatch) {
      return {
        runnerId,
        modelId,
        contextKey: customMatch.key,
        customCwd: requestedCwd,
      };
    }

    return {
      runnerId,
      modelId,
      contextKey: '',
      unavailableTarget: `${requestedNode} · ${requestedCwd}`,
    };
  }

  return {
    runnerId,
    modelId,
    contextKey: fallbackChoice?.key ?? '',
  };
}
