import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  type ArtifactRef,
  isPublishEvidenceArtifact,
  isRunArtifactMediaPath,
  type RecipeRunArtifactGroup,
  withArtifactBundleDigest,
} from '@farmslot/protocol';
import {
  ARTIFACT_TREE_DIFF_EXTS,
  classifyArtifactTreeFileType,
  countArtifactTreeFileTypes,
  isArtifactTreeDiffFile,
} from '@farmslot/protocol/artifact-tree';

import { JSON_EXTS, MARKDOWN_EXTS } from '../../utils/artifact-file-types.js';
import { artifactKind } from '../../utils/artifact-kind.js';
import { gatewayResourceUrl } from '../../utils/gateway-origin.js';
import { gatewayContentMediaUrl } from '../shared/gateway-media-src.js';
export type ArtifactGroup = 'before' | 'after' | 'review' | 'other';
export type ArtifactFilter = 'all' | ArtifactGroup;
export type ArtifactTypeFilter =
  | 'all'
  | 'image'
  | 'video'
  | 'markdown'
  | 'json'
  | 'diff'
  | 'log'
  | 'other';
export type ArtifactType = Exclude<ArtifactTypeFilter, 'all'>;

/** Display order of the artifact type filters. */
export const ARTIFACT_TYPES: readonly ArtifactType[] = [
  'image',
  'video',
  'markdown',
  'json',
  'diff',
  'log',
  'other',
];

export const VIDEO_EXTS = /\.(mp4|mov|webm)$/i;
export const DIFF_EXTS = ARTIFACT_TREE_DIFF_EXTS;
export { JSON_EXTS, MARKDOWN_EXTS };

export function workspaceArtifactBasename(path: string, fallback = path): string {
  return path.split('/').pop() ?? fallback;
}

export function isWorkspaceDiffArtifact(artifact: Pick<ArtifactRef, 'path' | 'purpose'>): boolean {
  return isArtifactTreeDiffFile(artifact);
}

/** Internal path template — always pair with gatewayAuthenticatedUrl or gatewayProxiedFetchUrl. */
export function runArtifactApiPath(
  runId: string,
  artifact: Pick<ArtifactRef, 'path' | 'sha256' | 'bundleDigest'>,
): string {
  return withArtifactBundleDigest(
    `/api/run-artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent(
      artifact.path,
    )}${artifact.sha256 ? `&v=${encodeURIComponent(artifact.sha256)}` : ''}`,
    artifact.bundleDigest,
  );
}

export function runArtifactFetchUrl(
  runId: string,
  artifact: Pick<ArtifactRef, 'path' | 'sha256' | 'bundleDigest'>,
): string {
  return gatewayContentMediaUrl(gatewayResourceUrl(runArtifactApiPath(runId, artifact)), artifact);
}

export function runArtifactUrl(
  runId: string,
  artifact: Pick<ArtifactRef, 'path' | 'sha256' | 'bundleDigest'>,
): string {
  return runArtifactFetchUrl(runId, artifact);
}

/** Frozen review paths are task-relative, including paths shared before a gate took over. */
export function frozenGateArtifactUrl(
  runId: string,
  path: string,
  scope: { bundleDigest?: string; decisionId?: string },
): string {
  const params = new URLSearchParams({ runId, path, recipeRunId: 'current-artifacts' });
  if (scope.bundleDigest && scope.decisionId) params.set('decisionId', scope.decisionId);
  return gatewayResourceUrl(
    withArtifactBundleDigest(`/api/run-artifact?${params.toString()}`, scope.bundleDigest),
  );
}

export function recipeRunArtifactUrl(
  runId: string,
  group: Pick<RecipeRunArtifactGroup, 'id' | 'groupKind' | 'artifactBundle'>,
  artifact: Pick<ArtifactRef, 'path' | 'sha256' | 'sizeBytes' | 'bundleDigest'>,
  options: { pinCurrentGroup?: boolean } = {},
): string {
  const params = new URLSearchParams({ runId, path: artifact.path });
  if (group.groupKind !== 'current-artifacts' || options.pinCurrentGroup)
    params.set('recipeRunId', group.id);
  if (artifact.sha256) params.set('v', artifact.sha256.slice(0, 12));
  else if (typeof artifact.sizeBytes === 'number') params.set('v', `s${artifact.sizeBytes}`);
  if (typeof artifact.sizeBytes === 'number') params.set('vsize', String(artifact.sizeBytes));
  return gatewayContentMediaUrl(
    gatewayResourceUrl(
      withArtifactBundleDigest(
        `/api/run-artifact?${params.toString()}`,
        artifact.bundleDigest ?? group.artifactBundle?.bundleDigest,
      ),
    ),
    artifact,
  );
}

export function workspaceArtifactGroup(
  artifact: Pick<ArtifactRef, 'path' | 'purpose'>,
  model?: EvidenceReviewModel | null,
): ArtifactGroup {
  const role = model?.artifactRole(artifact.path);
  if (role === 'review') return role;
  if (!isRunArtifactMediaPath(artifact.path) && artifact.purpose.toLowerCase().includes('review'))
    return 'review';
  const kind = artifactKind(artifact.path, artifact.purpose, model);
  if (kind === 'before' || kind === 'after') return kind;
  return 'other';
}

export function workspaceArtifactGroupLabel(group: ArtifactGroup): string {
  switch (group) {
    case 'before':
      return 'Before evidence';
    case 'after':
      return 'After evidence';
    case 'review':
      return 'Review artifacts';
    case 'other':
      return 'Unassigned and supporting artifacts';
  }
}

export function workspaceArtifactType(
  artifact: Pick<ArtifactRef, 'path' | 'purpose'> & { mimeType?: string },
): ArtifactType {
  return classifyArtifactTreeFileType(artifact);
}

/** How many artifacts fall under each type filter, `all` included. */
export function workspaceArtifactTypeCounts(
  artifacts: readonly (Pick<ArtifactRef, 'path' | 'purpose'> & { mimeType?: string })[],
): Record<ArtifactTypeFilter, number> {
  return countArtifactTreeFileTypes(artifacts);
}

export function workspaceArtifactTypeLabel(type: ArtifactTypeFilter): string {
  switch (type) {
    case 'all':
      return 'All types';
    case 'image':
      return 'Images';
    case 'video':
      return 'Videos';
    case 'markdown':
      return 'Markdown';
    case 'json':
      return 'JSON';
    case 'diff':
      return 'Diffs';
    case 'log':
      return 'Logs';
    case 'other':
      return 'Other files';
  }
}

export function workspaceArtifactTypeBadge(type: ArtifactTypeFilter): string {
  switch (type) {
    case 'image':
      return 'IMAGE';
    case 'video':
      return 'VIDEO';
    case 'markdown':
      return 'MD';
    case 'json':
      return 'JSON';
    case 'diff':
      return 'DIFF';
    case 'log':
      return 'LOG';
    case 'other':
      return 'FILE';
    case 'all':
      return 'FILE';
  }
}

export function isDebugScreenshotArtifact(
  artifact: Pick<ArtifactRef, 'path' | 'purpose'>,
): boolean {
  const normalizedPath = artifact.path.replace(/\\/g, '/').toLowerCase();
  return (
    artifact.purpose?.toLowerCase() === 'debug-screenshot' ||
    /(^|\/)screenshots\//.test(normalizedPath)
  );
}

export function isWorkspaceEvidenceArtifact(
  artifact: Pick<ArtifactRef, 'path' | 'purpose'>,
): boolean {
  return isPublishEvidenceArtifact(artifact);
}
