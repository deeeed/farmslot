// What each import mode changes on an imported run record.
import { randomUUID } from 'node:crypto';

import type {
  Run,
  RunBundleImportMode,
  RunBundleImportRequest,
  RunBundleManifest,
  SkillOnlyOrigin,
} from '@farmslot/protocol';

import { skillOnlyRunId } from './skill-only-import.js';

function importedEngineState(
  run: Run,
  mode: RunBundleImportMode,
  origin: SkillOnlyOrigin | undefined,
): Run['engineState'] {
  const evalExperiment = run.engineState?.evalExperiment;
  // No gateway started this work, so it is no eval trial, whatever its bundle says.
  if (origin)
    return mode === 'seed' ? { ...run.engineState, evalExperiment: undefined } : undefined;
  if (mode !== 'reference-only') return run.engineState;
  return evalExperiment ? { evalExperiment } : undefined;
}

export function applyImportMode(
  run: Run,
  mode: RunBundleImportRequest['mode'],
  manifest: RunBundleManifest,
  idMap: Record<string, string>,
  origin: SkillOnlyOrigin | undefined,
): Run {
  const importedAt = new Date().toISOString();
  const sourceRunId = run.id;
  if (mode === 'mirror') {
    return {
      ...run,
      importProvenance: {
        importedFromRunId: sourceRunId,
        importedAt,
        sourceFarmslotRoot: manifest.source.farmslotRoot,
        sourceGatewayUrl: manifest.source.gatewayUrl,
        bundleId: manifest.bundleId,
        mode,
      },
      readOnly: false,
    };
  }
  const nextId = origin
    ? skillOnlyRunId(manifest.bundleId!, sourceRunId, mode)
    : mode === 'seed'
      ? randomUUID()
      : `ref-${sourceRunId.slice(0, 8)}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  idMap[sourceRunId] = nextId;
  return {
    ...run,
    id: nextId,
    importProvenance: {
      importedFromRunId: sourceRunId,
      importedAt,
      sourceFarmslotRoot: manifest.source.farmslotRoot,
      sourceGatewayUrl: manifest.source.gatewayUrl,
      bundleId: manifest.bundleId,
      mode,
      ...(origin ? { origin } : {}),
    },
    readOnly: mode === 'reference-only',
    monitorState: undefined,
    engineState: importedEngineState(run, mode, origin),
    status: mode !== 'reference-only' || (origin && run.status === 'failed') ? run.status : 'done',
  };
}
