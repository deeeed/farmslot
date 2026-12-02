import type { InteractiveMediaItem } from '@farmslot/protocol';

import { gatewayContentMediaUrl } from './components/shared/gateway-media-src.js';
import { runArtifactUrl } from './components/workspace/workspace-artifacts.js';
import { gatewayResourceUrl } from './utils/gateway-origin.js';

export interface MediaPinScope {
  bundleDigest?: string;
  decisionId?: string;
}

/** Build the authenticated Command Center artifact URL with explicit task-relative bundle/decision pinning. */
export function buildCommandCenterMediaArtifactUrl(
  item: InteractiveMediaItem,
  scope?: MediaPinScope,
): string {
  const bundleDigest = item.bundleDigest ?? scope?.bundleDigest;
  const decisionId = item.decisionId ?? scope?.decisionId;
  if (bundleDigest || decisionId) {
    const params = new URLSearchParams({
      runId: item.runId,
      path: item.artifactPath,
      recipeRunId: 'current-artifacts',
    });
    if (bundleDigest) params.set('bundleDigest', bundleDigest);
    if (decisionId) params.set('decisionId', decisionId);
    if (item.sha256) params.set('v', item.sha256);
    return gatewayContentMediaUrl(gatewayResourceUrl(`/api/run-artifact?${params.toString()}`), {
      path: item.artifactPath,
      ...(item.sha256 ? { sha256: item.sha256 } : {}),
    });
  }
  return runArtifactUrl(item.runId, {
    path: item.artifactPath,
    ...(item.sha256 ? { sha256: item.sha256 } : {}),
  });
}
