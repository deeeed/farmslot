import { Ionicons } from '@expo/vector-icons';
import { FlashList } from '@shopify/flash-list';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  ancestorArtifactTreeKeysForPath,
  ARTIFACT_TREE_FILE_TYPES,
  type ArtifactTreeFileType,
  artifactTreeFileTypeLabel,
  artifactTreeNodeKey,
  type ArtifactTreeRow,
  buildArtifactTree,
  collectExpandableArtifactTreeKeys,
  countArtifactTreeFileTypes,
  countArtifactTreeFolders,
  selectArtifactTreeKeyFiles,
} from '@farmslot/protocol/artifact-tree';

import {
  flattenCompanionArtifactTreeRows,
  revealArtifactTreePath,
  setAllArtifactTreeNodes,
  toggleArtifactTreeNode,
} from '../lib/artifact-directory-browser-model';
import { type ArtifactManifestEntry } from '../lib/artifact-url';
import { baseStyles, colors, fonts, radii, spacing, tabularNums } from '../lib/theme';

import { ArtifactDirectoryTreeRow } from './ArtifactDirectoryTreeRow';

export interface ArtifactDirectoryBrowserProps {
  artifacts: readonly ArtifactManifestEntry[];
  selectedPath?: string | null;
  testIDPrefix?: string;
  emptyTitle?: string;
  emptySubtitle?: string;
  onOpenFile: (artifact: ArtifactManifestEntry) => void;
  onAnnotateImage?: (artifact: ArtifactManifestEntry) => void;
  headerAccessory?: React.ReactNode;
}

/**
 * Expandable folder/file directory browser with live search, file-type filters,
 * key-file shortcuts, and Expand all / Collapse all controls — matching Command Center's
 * `<artifact-browser>` via the shared `@farmslot/protocol/artifact-tree` model.
 */
export function ArtifactDirectoryBrowser({
  artifacts,
  selectedPath = null,
  testIDPrefix = 'companion-artifact-tree',
  emptyTitle = 'No artifacts yet',
  emptySubtitle = 'Captured screenshots, logs, and reports will appear here.',
  onOpenFile,
  onAnnotateImage,
  headerAccessory,
}: ArtifactDirectoryBrowserProps) {
  const [query, setQuery] = useState('');
  const [activeTypes, setActiveTypes] = useState<Set<ArtifactTreeFileType>>(() => new Set());
  const [toggled, setToggled] = useState<Map<string, boolean>>(() => new Map());

  const typeCounts = useMemo(() => countArtifactTreeFileTypes(artifacts), [artifacts]);
  const keyFiles = useMemo(() => selectArtifactTreeKeyFiles(artifacts), [artifacts]);
  const visibleTypes = useMemo(
    () => ARTIFACT_TREE_FILE_TYPES.filter((type) => typeCounts[type] > 0 || activeTypes.has(type)),
    [activeTypes, typeCounts],
  );

  const filtering = Boolean(query.trim()) || activeTypes.size > 0;
  const tree = useMemo(
    () => buildArtifactTree(artifacts, { query, types: activeTypes }),
    [activeTypes, artifacts, query],
  );
  const rows = useMemo(
    () => flattenCompanionArtifactTreeRows({ tree, toggled, filtering }),
    [filtering, toggled, tree],
  );
  const expandableKeys = useMemo(() => collectExpandableArtifactTreeKeys(tree), [tree]);
  const folderCount = useMemo(() => countArtifactTreeFolders(tree), [tree]);
  const lastRevealedPathRef = useRef<string | null>(null);

  useEffect(() => {
    const trimmed = selectedPath?.trim() ?? '';
    if (!trimmed) {
      lastRevealedPathRef.current = null;
      return;
    }
    if (lastRevealedPathRef.current === trimmed) return;
    const ancestors = ancestorArtifactTreeKeysForPath(tree, trimmed);
    const presentAtRoot = tree.children.some(
      (child) => child.kind === 'file' && child.artifact.path === trimmed,
    );
    if (ancestors.length > 0 || presentAtRoot) {
      lastRevealedPathRef.current = trimmed;
      if (ancestors.length > 0) {
        setToggled((prev) => revealArtifactTreePath(prev, tree, trimmed));
      }
    }
  }, [selectedPath, tree]);

  const handleToggleNode = useCallback((key: string, open: boolean) => {
    setToggled((prev) => toggleArtifactTreeNode(prev, key, open));
  }, []);

  const handleToggleType = useCallback((type: ArtifactTreeFileType) => {
    setActiveTypes((prev) => {
      const next = new Set(prev);
      if (!next.delete(type)) next.add(type);
      return next;
    });
  }, []);

  const handleExpandAll = useCallback(() => {
    setToggled((prev) => setAllArtifactTreeNodes(prev, expandableKeys, true));
  }, [expandableKeys]);

  const handleCollapseAll = useCallback(() => {
    setToggled((prev) => setAllArtifactTreeNodes(prev, expandableKeys, false));
  }, [expandableKeys]);

  const handleResetFilters = useCallback(() => {
    setQuery('');
    setActiveTypes(new Set());
  }, []);

  const renderItem = useCallback(
    ({ item }: { item: ArtifactTreeRow<ArtifactManifestEntry> }) => (
      <ArtifactDirectoryTreeRow
        row={item}
        query={query}
        selected={
          item.node.kind === 'file' &&
          Boolean(selectedPath && item.node.artifact.path === selectedPath)
        }
        testIDPrefix={testIDPrefix}
        onToggle={handleToggleNode}
        onOpenFile={onOpenFile}
        onAnnotateImage={onAnnotateImage}
      />
    ),
    [handleToggleNode, onAnnotateImage, onOpenFile, query, selectedPath, testIDPrefix],
  );

  if (artifacts.length === 0) {
    return (
      <View style={styles.emptyPanel}>
        <Text style={styles.emptyTitle}>{emptyTitle}</Text>
        <Text style={baseStyles.textMuted}>{emptySubtitle}</Text>
      </View>
    );
  }

  return (
    <View testID={`${testIDPrefix}-container`} style={styles.root}>
      {headerAccessory}

      {/* Search bar */}
      <View style={styles.searchBar}>
        <Ionicons name="search-outline" size={15} color={colors.textMuted} />
        <TextInput
          testID={`${testIDPrefix}-search`}
          accessibilityLabel="Filter files"
          placeholder="Filter files by name, folder, or type…"
          placeholderTextColor={colors.textMuted}
          value={query}
          onChangeText={setQuery}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          style={styles.searchInput}
        />
        {query.length > 0 ? (
          <Pressable
            testID={`${testIDPrefix}-search-clear`}
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            hitSlop={8}
            onPress={() => setQuery('')}
          >
            <Ionicons name="close-circle" size={16} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>

      {/* Key files quick jump */}
      {keyFiles.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipRow}
          style={styles.chipScroll}
        >
          {keyFiles.map((kf) => {
            const entry = artifacts[kf.index];
            if (!entry) return null;
            return (
              <Pressable
                key={kf.kind}
                testID={`${testIDPrefix}-key-${kf.kind}`}
                accessibilityRole="button"
                style={styles.keyChip}
                onPress={() => onOpenFile(entry)}
              >
                <Ionicons name="sparkles-outline" size={12} color={colors.accent} />
                <Text style={styles.keyChipText}>{kf.label}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* File type filter chips */}
      {visibleTypes.length > 1 || activeTypes.size > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipRow}
          style={styles.chipScroll}
        >
          <Pressable
            testID={`${testIDPrefix}-type-all`}
            accessibilityRole="button"
            accessibilityState={{ selected: activeTypes.size === 0 }}
            style={[styles.typeChip, activeTypes.size === 0 && styles.typeChipActive]}
            onPress={() => setActiveTypes(new Set())}
          >
            <Text
              style={[styles.typeChipText, activeTypes.size === 0 && styles.typeChipTextActive]}
            >
              All {typeCounts.all}
            </Text>
          </Pressable>
          {visibleTypes.map((type) => {
            const active = activeTypes.has(type);
            return (
              <Pressable
                key={type}
                testID={`${testIDPrefix}-type-${type}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[styles.typeChip, active && styles.typeChipActive]}
                onPress={() => handleToggleType(type)}
              >
                <Text style={[styles.typeChipText, active && styles.typeChipTextActive]}>
                  {artifactTreeFileTypeLabel(type)} {typeCounts[type]}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Tree summary + Expand/Collapse controls */}
      <View style={styles.controlsRow}>
        <Text style={[styles.summaryText, tabularNums]}>
          {filtering
            ? `${tree.fileCount} of ${artifacts.length} files`
            : `${folderCount > 0 ? `${folderCount} folder${folderCount === 1 ? '' : 's'} · ` : ''}${tree.fileCount} file${tree.fileCount === 1 ? '' : 's'}`}
        </Text>
        <View style={styles.controlsActions}>
          {filtering ? (
            <Pressable
              testID={`${testIDPrefix}-reset`}
              accessibilityRole="button"
              style={styles.controlButton}
              onPress={handleResetFilters}
            >
              <Text style={styles.controlButtonText}>Reset</Text>
            </Pressable>
          ) : null}
          {expandableKeys.length > 0 ? (
            <>
              <Pressable
                testID={`${testIDPrefix}-expand-all`}
                accessibilityRole="button"
                style={styles.controlButton}
                onPress={handleExpandAll}
              >
                <Text style={styles.controlButtonText}>Expand all</Text>
              </Pressable>
              <Pressable
                testID={`${testIDPrefix}-collapse-all`}
                accessibilityRole="button"
                style={styles.controlButton}
                onPress={handleCollapseAll}
              >
                <Text style={styles.controlButtonText}>Collapse</Text>
              </Pressable>
            </>
          ) : null}
        </View>
      </View>

      {/* Virtualized directory tree */}
      <View style={styles.listWrap}>
        <FlashList
          data={rows}
          keyExtractor={(row) => artifactTreeNodeKey(row.node)}
          renderItem={renderItem}
          contentContainerStyle={styles.listContent}
          ListEmptyComponent={
            <View style={styles.emptyPanel}>
              <Text style={styles.emptyTitle}>No files match</Text>
              <Pressable style={styles.resetPill} onPress={handleResetFilters}>
                <Text style={styles.resetPillText}>Clear search & filters</Text>
              </Pressable>
            </View>
          }
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  searchBar: {
    alignItems: 'center',
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    marginBottom: spacing.sm,
    minHeight: 38,
    paddingHorizontal: spacing.md,
  },
  searchInput: {
    color: colors.textPrimary,
    flex: 1,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeSm,
    paddingVertical: spacing.xs + 2,
  },
  chipScroll: {
    flexGrow: 0,
    marginBottom: spacing.sm,
  },
  chipRow: {
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingRight: spacing.md,
  },
  keyChip: {
    alignItems: 'center',
    backgroundColor: colors.accent + '1A',
    borderColor: colors.accent + '55',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 4,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
  },
  keyChipText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  typeChip: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCardHover,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
  },
  typeChipActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
  },
  typeChipText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  typeChipTextActive: {
    color: colors.textPrimary,
  },
  controlsRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  summaryText: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
  },
  controlsActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs + 2,
  },
  controlButton: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 3,
  },
  controlButtonText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  listWrap: {
    flex: 1,
    minHeight: 0,
  },
  listContent: {
    paddingBottom: spacing.xxl,
  },
  emptyPanel: {
    alignItems: 'center',
    gap: spacing.sm,
    justifyContent: 'center',
    padding: spacing.xxl,
  },
  emptyTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  resetPill: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  resetPillText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
});
