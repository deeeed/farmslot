import type { InteractiveMediaItem } from '@farmslot/protocol';

import { artifactUrl, CURRENT_ARTIFACTS_RECIPE_RUN_PARAM } from '../../../lib/artifact-url';

export interface CompanionMediaPinScope {
  bundleDigest?: string;
  decisionId?: string;
}

/** Build the authenticated Companion artifact URL with explicit task-relative pinning. */
export function buildCompanionMediaArtifactUrl(
  gatewayUrl: string,
  item: InteractiveMediaItem,
  scope?: CompanionMediaPinScope,
): string {
  const bundleDigest = item.bundleDigest ?? scope?.bundleDigest;
  const decisionId = item.decisionId ?? scope?.decisionId;
  let url = artifactUrl(
    gatewayUrl,
    item.runId,
    item.artifactPath,
    CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
    undefined,
    bundleDigest,
  );
  if (decisionId) {
    url = `${url}${url.includes('?') ? '&' : '?'}decisionId=${encodeURIComponent(decisionId)}`;
  }
  if (item.sha256) {
    url = `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(item.sha256)}`;
  }
  return url;
}
