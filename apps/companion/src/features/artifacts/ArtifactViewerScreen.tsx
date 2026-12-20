import { Ionicons } from '@expo/vector-icons';
import { FlashList } from '@shopify/flash-list';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import {
  ancestorArtifactTreeKeysForPath,
  artifactTreeNodeKey,
  type ArtifactTreeRow,
  buildArtifactTree,
  collectExpandableArtifactTreeKeys,
  countArtifactTreeFolders,
  selectArtifactTreeKeyFiles,
} from '@farmslot/protocol/artifact-tree';

import { ArtifactCard } from '../../components/ArtifactCard';
import { ArtifactDirectoryTreeRow } from '../../components/ArtifactDirectoryTreeRow';
import { DocumentViewer } from '../../components/DocumentViewer';
import { MediaViewer } from '../../components/MediaViewer';
import { RecipeRunControls } from '../../components/RecipeRunControls';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { TaskAcceptancePanel } from '../../components/TaskAcceptancePanel';
import {
  flattenCompanionArtifactTreeRows,
  revealArtifactTreePath,
  setAllArtifactTreeNodes,
  toggleArtifactTreeNode,
} from '../../lib/artifact-directory-browser-model';
import {
  type ArtifactManifestEntry,
  classifyArtifact,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
} from '../../lib/artifact-url';
import { diffArtifactCandidate } from '../../lib/diff';
import { baseStyles, colors, spacing } from '../../lib/theme';
import { ImageAnnotatorModal } from '../visual-review/components/ImageAnnotatorModal';
import { useEvidenceAnnotator } from '../visual-review/use-evidence-annotator';

import { ArtifactHeader, ArtifactStickyFilter } from './components/artifact-viewer-panels';
import { artifactViewerStyles as styles } from './styles/artifact-viewer.styles';
import { useArtifactViewerController } from './use-artifact-viewer-controller';
import { useLinkedEvidenceFile } from './use-linked-evidence-file';

const EMPTY_TYPES = new Set<never>();

export default function ArtifactViewerScreen() {
  const { viewModel, actions } = useArtifactViewerController();
  const [viewMode, setViewMode] = useState<'tree' | 'grid'>('tree');
  const [toggled, setToggled] = useState<Map<string, boolean>>(() => new Map());
  const {
    run,
    runId,
    runObservation,
    recipeObservation,
    insets,
    stickyNavVisible,
    artifactFilter,
    artifactQuery,
    artifactCounts,
    filteredSingles,
    visualPairCount,
    availableFilters,
    manifest,
    gatewayUrl,
    artifactAuthHeaders,
    recipeRuns,
    selectedRecipeRunId,
    selectedRecipeRun,
    artifactMirrorEpoch,
    artifactMirrorRefreshing,
    artifactMirrorFeedback,
    recordedEvidence,
    evidenceModel,
    reviewer,
    client,
    commandsReady,
    ownerKey,
    error,
    isFocused,
    viewerUri,
    viewerIndex,
    visualViewerItems,
    acceptanceViewer,
    documentViewer,
  } = viewModel;
  const {
    handleListScroll,
    refreshArtifactMirror,
    handleSelectRecipeRun,
    openVisualArtifact,
    openReviewDocument,
    openDiffPath,
    rememberFilterOffset,
    openDocument,
    artifactUrlFor,
  } = actions;
  const annotator = useEvidenceAnnotator({
    runId,
    run,
    commandsReady,
    assertCurrent: actions.assertCurrentInputs,
  });

  const openArtifactEntry = useCallback(
    (item: ArtifactManifestEntry) => {
      if (!runId) return;
      const url = artifactUrlFor(item);
      const mediaType = classifyArtifact(item);
      if (mediaType === 'image' || mediaType === 'video') {
        openVisualArtifact(url);
      } else if (diffArtifactCandidate([item])?.path === item.path) {
        openDiffPath(item.path);
      } else {
        openDocument(url, item.path, item.recipeRunId);
      }
    },
    [artifactUrlFor, openDiffPath, openDocument, openVisualArtifact, runId],
  );
  useLinkedEvidenceFile(manifest, selectedRecipeRunId, openArtifactEntry);

  const annotateArtifactEntry = useCallback(
    (item: ArtifactManifestEntry) => {
      if (!runId) return;
      const url = artifactUrlFor(item);
      annotator.openAnnotator({
        uri: url,
        label: item.label?.trim() || item.path.split('/').pop() || item.path,
        artifactPath: item.path,
        runId,
        recipeRunId: item.recipeRunId,
        bundleDigest: item.bundleDigest,
        headers: artifactAuthHeaders,
        sha256: item.sha256,
      });
    },
    [annotator, artifactAuthHeaders, artifactUrlFor, runId],
  );

  const treeFiltering = Boolean(artifactQuery.trim()) || artifactFilter !== 'all';
  // `filteredSingles` is already filtered by `artifactFilter` and `artifactQuery` (including `sourceLabel`),
  // so pass an empty query to `buildArtifactTree` to preserve every filtered match without double-filtering.
  const artifactTree = useMemo(
    () => buildArtifactTree(filteredSingles, { query: '', types: EMPTY_TYPES }),
    [filteredSingles],
  );
  const treeRows = useMemo(
    () =>
      flattenCompanionArtifactTreeRows({
        tree: artifactTree,
        toggled,
        filtering: treeFiltering,
      }),
    [artifactTree, toggled, treeFiltering],
  );
  const expandableKeys = useMemo(
    () => collectExpandableArtifactTreeKeys(artifactTree),
    [artifactTree],
  );
  const folderCount = useMemo(() => countArtifactTreeFolders(artifactTree), [artifactTree]);
  const keyFiles = useMemo(() => selectArtifactTreeKeyFiles(manifest), [manifest]);
  const lastRevealedPathRef = useRef<string | null>(null);

  useEffect(() => {
    const trimmed = artifactQuery.trim();
    if (!trimmed) {
      lastRevealedPathRef.current = null;
      return;
    }
    if (lastRevealedPathRef.current === trimmed) return;
    if (!manifest.some((entry) => entry.path === trimmed)) return;
    const ancestors = ancestorArtifactTreeKeysForPath(artifactTree, trimmed);
    const presentAtRoot = artifactTree.children.some(
      (child) => child.kind === 'file' && child.artifact.path === trimmed,
    );
    if (ancestors.length > 0 || presentAtRoot) {
      lastRevealedPathRef.current = trimmed;
      if (ancestors.length > 0) {
        setToggled((prev) => revealArtifactTreePath(prev, artifactTree, trimmed));
      }
    }
  }, [artifactQuery, artifactTree, manifest]);

  const handleToggleNode = useCallback((key: string, open: boolean) => {
    setToggled((prev) => toggleArtifactTreeNode(prev, key, open));
  }, []);

  const handleExpandAll = useCallback(() => {
    setToggled((prev) => setAllArtifactTreeNodes(prev, expandableKeys, true));
  }, [expandableKeys]);

  const handleCollapseAll = useCallback(() => {
    setToggled((prev) => setAllArtifactTreeNodes(prev, expandableKeys, false));
  }, [expandableKeys]);

  const renderGridItem = ({ item, index }: { item: ArtifactManifestEntry; index: number }) => {
    if (!runId) return null;
    const url = artifactUrlFor(item);
    const mediaType = classifyArtifact(item);
    const isDiffArtifact = diffArtifactCandidate([item])?.path === item.path;
    return (
      <View style={[styles.artifactCell, index % 2 === 0 && styles.artifactCellLeft]}>
        <ArtifactCard
          url={url}
          path={item.path}
          purpose={item.purpose}
          type={item.type}
          label={item.label}
          mimeType={item.mimeType}
          sizeBytes={item.sizeBytes}
          sha256={item.sha256}
          authHeaders={artifactAuthHeaders}
          onPressImage={mediaType === 'image' ? () => openVisualArtifact(url) : undefined}
          onAnnotateImage={mediaType === 'image' ? () => annotateArtifactEntry(item) : undefined}
          onPressVideo={mediaType === 'video' ? () => openVisualArtifact(url) : undefined}
          onPressDocument={
            mediaType === 'document'
              ? isDiffArtifact
                ? () => openDiffPath(item.path)
                : () => openDocument(url, item.path, item.recipeRunId)
              : undefined
          }
          documentLabel={isDiffArtifact ? 'DIFF' : undefined}
          documentHint={isDiffArtifact ? 'Tap to review diff' : undefined}
        />
      </View>
    );
  };

  const renderTreeItem = useCallback(
    ({ item }: { item: ArtifactTreeRow<ArtifactManifestEntry> }) => (
      <ArtifactDirectoryTreeRow
        row={item}
        query={artifactQuery}
        selected={
          item.node.kind === 'file' &&
          Boolean(artifactQuery.trim() && item.node.artifact.path === artifactQuery.trim())
        }
        testIDPrefix="companion-run-files"
        onToggle={handleToggleNode}
        onOpenFile={openArtifactEntry}
        onAnnotateImage={annotateArtifactEntry}
      />
    ),
    [annotateArtifactEntry, artifactQuery, handleToggleNode, openArtifactEntry],
  );

  if (!run) {
    return (
      <View style={[baseStyles.container, styles.center, { paddingBottom: insets.bottom }]}>
        <ResourceReadStatus
          observation={runObservation}
          label="run artifacts"
          onRetry={actions.retry}
          retryLabel="Retry artifacts"
        />
        <Text style={baseStyles.textSecondary}>
          {runObservation.error ? 'Run is unavailable.' : 'Loading...'}
        </Text>
      </View>
    );
  }

  const listHeader = (
    <>
      <ResourceReadStatus
        observations={[
          { observation: runObservation, label: 'run artifacts' },
          { observation: recipeObservation, label: 'recipe evidence' },
        ]}
        onRetry={actions.retry}
        retryLabel="Retry artifacts"
      />
      <ArtifactHeader
        run={run}
        gatewayUrl={gatewayUrl}
        artifactCount={manifest.length}
        visualPairCount={visualPairCount}
        manifest={manifest}
        recipeRuns={recipeRuns}
        selectedRecipeRunId={selectedRecipeRunId}
        focusedArtifactQuery={artifactQuery}
        activeFilter={artifactFilter}
        artifactCounts={artifactCounts}
        filteredArtifactCount={filteredSingles.length}
        availableFilters={availableFilters}
        artifactMirrorEpoch={artifactMirrorEpoch}
        artifactMirrorRefreshing={artifactMirrorRefreshing}
        commandsReady={commandsReady}
        artifactMirrorFeedback={artifactMirrorFeedback}
        onRefreshArtifactMirror={refreshArtifactMirror}
        onFilterChange={actions.selectFilter}
        onQueryChange={actions.setArtifactQuery}
        onSelectRecipeRun={handleSelectRecipeRun}
        onOpenVisual={openVisualArtifact}
        onOpenDocument={openReviewDocument}
        onOpenDiff={openDiffPath}
        onFilterLayout={rememberFilterOffset}
        onClearFocusedArtifact={actions.clearArtifactFocus}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
      />
      <TaskAcceptancePanel
        acceptanceStatus={recordedEvidence?.input?.claims ?? null}
        evidenceModel={evidenceModel}
        judgmentRows={evidenceModel.judgmentRows(reviewer)}
        onRecordVisualReview={commandsReady ? actions.recordVisualReview : undefined}
        showOccurrences
        onOpenEvidence={actions.openEvidence}
        onOpenOccurrence={actions.openOccurrence}
      />
      {recipeRuns.length > 0 ? (
        <View style={styles.recipeControlsWrap}>
          <RecipeRunControls
            client={client}
            runId={run.id}
            slotId={run.slotId}
            project={run.project}
            recipeRunId={
              selectedRecipeRun?.groupKind === CURRENT_ARTIFACTS_RECIPE_RUN_PARAM
                ? null
                : selectedRecipeRun?.id
            }
            key={ownerKey}
            commandsReady={commandsReady}
            assertCurrent={actions.assertCurrentInputs}
          />
        </View>
      ) : null}
      {viewMode === 'tree' && keyFiles.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.keyFilesRow}
        >
          {keyFiles.map((kf) => {
            const entry = manifest[kf.index];
            if (!entry) return null;
            return (
              <Pressable
                key={kf.kind}
                testID={`companion-run-files-key-${kf.kind}`}
                accessibilityRole="button"
                style={styles.keyFileChip}
                onPress={() => openArtifactEntry(entry)}
              >
                <Ionicons name="sparkles-outline" size={12} color={colors.accent} />
                <Text style={styles.keyFileChipText}>{kf.label}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
      {viewMode === 'tree' && expandableKeys.length > 0 ? (
        <View style={styles.treeToolbarRow}>
          <Text style={styles.treeSummaryText}>
            {folderCount > 0 ? `${folderCount} folder${folderCount === 1 ? '' : 's'} · ` : ''}
            {artifactTree.fileCount} file{artifactTree.fileCount === 1 ? '' : 's'}
          </Text>
          <View style={styles.treeToolbarActions}>
            <Pressable
              testID="companion-run-files-expand-all"
              accessibilityRole="button"
              style={styles.treeActionBtn}
              onPress={handleExpandAll}
            >
              <Text style={styles.treeActionBtnText}>Expand all</Text>
            </Pressable>
            <Pressable
              testID="companion-run-files-collapse-all"
              accessibilityRole="button"
              style={styles.treeActionBtn}
              onPress={handleCollapseAll}
            >
              <Text style={styles.treeActionBtnText}>Collapse</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </>
  );

  return (
    <View testID="companion-screen-run-files" style={baseStyles.container}>
      {stickyNavVisible ? (
        <View style={styles.stickyFilterChrome}>
          <ArtifactStickyFilter
            compact
            filter={artifactFilter}
            query={artifactQuery}
            counts={artifactCounts}
            visible={filteredSingles.length}
            visualPairCount={visualPairCount}
            filters={availableFilters}
            onFilterChange={actions.selectFilter}
            onQueryChange={actions.setArtifactQuery}
          />
        </View>
      ) : null}
      {viewMode === 'tree' ? (
        <FlashList
          key="tree"
          data={treeRows}
          keyExtractor={(row) => artifactTreeNodeKey(row.node)}
          renderItem={renderTreeItem}
          onScroll={handleListScroll}
          scrollEventThrottle={16}
          contentContainerStyle={[
            styles.listContent,
            { paddingBottom: styles.listContent.paddingBottom + insets.bottom },
          ]}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={
            <Text style={styles.emptyText}>No files match the current filter.</Text>
          }
        />
      ) : (
        <FlashList
          key="grid"
          data={filteredSingles}
          keyExtractor={(item) => item.path}
          renderItem={renderGridItem}
          numColumns={2}
          onScroll={handleListScroll}
          scrollEventThrottle={16}
          contentContainerStyle={[
            styles.listContent,
            { paddingBottom: styles.listContent.paddingBottom + insets.bottom },
          ]}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={
            <Text style={styles.emptyText}>No files match the current filter.</Text>
          }
        />
      )}
      {error && (
        <Text style={[styles.errorText, { paddingBottom: spacing.lg + insets.bottom }]}>
          {error}
        </Text>
      )}
      <MediaViewer
        testID="companion-artifact-media-viewer"
        visible={isFocused && !!viewerUri && viewerIndex >= 0}
        uri={viewerUri}
        items={visualViewerItems}
        authHeaders={artifactAuthHeaders}
        initialIndex={viewerIndex}
        onClose={actions.closeMedia}
        onDismiss={annotator.onMediaViewerDismiss}
        onAnnotate={(item) => annotator.openAnnotatorFromMediaItem(item, actions.closeMedia)}
      />
      <MediaViewer
        testID="companion-ac-evidence-viewer"
        visible={isFocused && acceptanceViewer.visible}
        uri={null}
        items={acceptanceViewer.items}
        authHeaders={artifactAuthHeaders}
        initialIndex={acceptanceViewer.initialIndex}
        onClose={acceptanceViewer.close}
        onDismiss={annotator.onMediaViewerDismiss}
        onAnnotate={(item) => annotator.openAnnotatorFromMediaItem(item, acceptanceViewer.dismiss)}
        acceptance={acceptanceViewer.review}
      />
      <ImageAnnotatorModal {...annotator.modalProps} />
      <DocumentViewer
        visible={isFocused && !!documentViewer}
        sharedArtifact={documentViewer?.sharedArtifact}
        title={documentViewer?.title ?? ''}
        body={documentViewer?.body ?? ''}
        onClose={actions.closeDocument}
      />
    </View>
  );
}
