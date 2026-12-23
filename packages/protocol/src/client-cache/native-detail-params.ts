import { NATIVE_SESSION_WORK_ID } from '../rpc/native-session-observable-work.js';

import { domainParams } from './d07-domains.js';
import { nativeHistoryParams } from './native-history-params.js';
import { validateWorkspacePath } from './workspace-params.js';

/** One turn's diff of one file. */
export function nativeTurnDiffParams(params: unknown) {
  const { sequence, path, ...target } = domainParams(params, [
    'sessionId',
    'executionNodeId',
    'worker',
    'sequence',
    'path',
  ]);
  if (!Number.isSafeInteger(sequence) || Number(sequence) < 0)
    throw new Error('Invalid native turn sequence');
  if (typeof path !== 'string' || !path) throw new Error('Native turn diff requires a path');
  validateWorkspacePath(path);
  return { ...nativeHistoryParams(target), sequence, path };
}

/** A unit's detail as one row revision showed it, and one piece of its evidence. */
export function nativeWorkReadParams(params: unknown) {
  const { revision, artifact, unitId, ...target } = domainParams(params, [
    'sessionId',
    'executionNodeId',
    'revision',
    'artifact',
    'unitId',
  ]);
  if (typeof revision !== 'string' || !revision || revision.length > 200)
    throw new Error('A work read requires the revision of its row');
  if (artifact !== undefined && !(typeof artifact === 'string' && /^[0-9a-f]{64}$/.test(artifact)))
    throw new Error('A work artifact is named by its digest');
  if (unitId !== undefined && !(typeof unitId === 'string' && NATIVE_SESSION_WORK_ID.test(unitId)))
    throw new Error('A work unit is named by its id');
  return {
    ...nativeHistoryParams(target),
    revision,
    ...(artifact ? { artifact } : {}),
    ...(unitId ? { unitId } : {}),
  };
}
