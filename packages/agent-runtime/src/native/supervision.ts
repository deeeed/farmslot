import type { NativeSessionInfo } from '@farmslot/protocol';

/** Internal native host read. Older hosts reject it without returning their full inventory. */
export const NATIVE_SESSION_LIST_WAITS = 'native.session.listWaits';

export type NativeSessionWait = Pick<
  NativeSessionInfo,
  | 'id'
  | 'name'
  | 'runner'
  | 'ownerPrincipalId'
  | 'executionNodeId'
  | 'turnStartedAt'
  | 'pendingRequestSince'
  | 'queuedInputSince'
>;

function isSessionWait(
  value: unknown,
  owner: string,
  executionNodeId: string,
): value is NativeSessionWait {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row: Record<string, unknown> = { ...value };
  return (
    row.ownerPrincipalId === owner &&
    row.executionNodeId === executionNodeId &&
    typeof row.id === 'string' &&
    row.id.length > 0 &&
    typeof row.runner === 'string' &&
    ['name', 'turnStartedAt', 'pendingRequestSince', 'queuedInputSince'].every(
      (key) => row[key] === undefined || typeof row[key] === 'string',
    )
  );
}

export function decodeNativeSessionWaits(
  value: unknown,
  owner: string,
  executionNodeId: string,
): NativeSessionWait[] {
  if (!Array.isArray(value) || !value.every((row) => isSessionWait(row, owner, executionNodeId)))
    throw new Error('Native host returned invalid wait rows');
  return value;
}
