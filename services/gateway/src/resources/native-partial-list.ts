import { NativeSourceUnavailable } from '@farmslot/agent-runtime/native/observation';
import type { NativeSessionInfo } from '@farmslot/protocol';

/** Internal route provenance check, not a new wire shape. Every skipped assigned host is explicit. */
export function validatePartialNativeList(
  payload: unknown,
  admitted: ReadonlySet<string>,
  skipped: ReadonlySet<string>,
  ownerId: string,
  owners?: Readonly<Record<string, string>>,
): void {
  const result = payload as
    | { sessions?: NativeSessionInfo[]; unavailableExecutionNodes?: { executionNodeId: string }[] }
    | undefined;
  if (
    !result ||
    !Array.isArray(result.sessions) ||
    !Array.isArray(result.unavailableExecutionNodes)
  )
    throw new NativeSourceUnavailable();
  const unavailable = new Set(result.unavailableExecutionNodes.map((n) => n.executionNodeId));
  if (
    result.sessions.some(
      (s) =>
        s.ownerPrincipalId !== (owners?.[s.executionNodeId] ?? ownerId) ||
        !admitted.has(s.executionNodeId) ||
        unavailable.has(s.executionNodeId),
    ) ||
    [...skipped].some((id) => !unavailable.has(id)) ||
    [...unavailable].some((id) => !skipped.has(id) && !admitted.has(id))
  )
    throw new NativeSourceUnavailable();
}
