import type { ArtifactRef, ReviewDiffSnapshot } from '@farmslot/protocol';
import {
  ancestorArtifactTreeKeysForPath,
  type ArtifactTreeAttemptsNode,
  type ArtifactTreeFileNode,
  type ArtifactTreeFilter,
  type ArtifactTreeFolderNode,
  type ArtifactTreeKeyAction,
  artifactTreeKeyAction,
  type ArtifactTreeKeyFile,
  type ArtifactTreeKeyFileKind,
  type ArtifactTreeNode,
  artifactTreeNodeKey,
  artifactTreeQueryTerms,
  type ArtifactTreeRow,
  buildArtifactTree,
  collectExpandableArtifactTreeKeys,
  countArtifactTreeFolders,
  flattenArtifactTreeRows,
  highlightArtifactMatchSegments,
  matchesArtifactTreeFilter,
  selectArtifactTreeKeyFiles,
} from '@farmslot/protocol/artifact-tree';

import type { ArtifactType } from '../workspace/workspace-artifacts.js';

/** What the browser needs from an artifact; hosts pass their own artifact type. */
export type ArtifactBrowserItem = Pick<ArtifactRef, 'path' | 'purpose' | 'sizeBytes'> & {
  label?: string;
  mimeType?: string;
  sha256?: string;
  expectedDiffHash?: string;
  expectedDiffUntrackedFiles?: ReviewDiffSnapshot['untrackedFiles'];
};

export type ArtifactBrowserFile<T extends ArtifactBrowserItem> = ArtifactTreeFileNode<T>;
export type ArtifactBrowserAttempts<T extends ArtifactBrowserItem> = ArtifactTreeAttemptsNode<T>;
export type ArtifactBrowserFolder<T extends ArtifactBrowserItem> = ArtifactTreeFolderNode<T>;
export type ArtifactBrowserNode<T extends ArtifactBrowserItem> = ArtifactTreeNode<T>;
export type ArtifactBrowserFilter = ArtifactTreeFilter;
export type ArtifactBrowserRow<T extends ArtifactBrowserItem> = ArtifactTreeRow<T>;
export type ArtifactBrowserKeyFileKind = ArtifactTreeKeyFileKind;
export type ArtifactBrowserKeyFile = ArtifactTreeKeyFile;
export type ArtifactBrowserKeyAction = ArtifactTreeKeyAction;

export interface ArtifactBrowserView extends ArtifactBrowserFilter {
  /** Undefined keeps path filtering; a string enables explicit content search. */
  contentQuery?: string;
  line?: number;
  bundleDigest?: string;
  contentSha256?: string;
  /** Stable across manifest refreshes and reordering. */
  path: string | null;
  /** Narrow layouts can close the preview while retaining the selected row. */
  preview: boolean;
}

export interface ArtifactBrowserViewChange {
  view: ArtifactBrowserView;
  replace: boolean;
}

export function emptyArtifactBrowserView(): ArtifactBrowserView {
  return { query: '', types: new Set<ArtifactType>(), path: null, preview: false };
}

export function hasArtifactBrowserView(view: ArtifactBrowserView): boolean {
  return Boolean(view.query || view.types.size || view.path || view.contentQuery !== undefined);
}

export const artifactBrowserQueryTerms = artifactTreeQueryTerms;
export const artifactBrowserMatches = matchesArtifactTreeFilter;
export const artifactBrowserTree = buildArtifactTree;
export const artifactBrowserRows = flattenArtifactTreeRows;
export const artifactBrowserNodeKey = artifactTreeNodeKey;
export const artifactBrowserKeyFiles = selectArtifactTreeKeyFiles;
export const artifactBrowserKeyAction = artifactTreeKeyAction;
export const artifactBrowserExpandableKeys = collectExpandableArtifactTreeKeys;
export const artifactBrowserFolderCount = countArtifactTreeFolders;
export const artifactBrowserAncestorKeys = ancestorArtifactTreeKeysForPath;
export const artifactBrowserHighlightSegments = highlightArtifactMatchSegments;
