import React from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import type { DiffFileEntry, DiffFileFilter } from '../lib/diff';
import { triggerSelectionHaptic } from '../lib/haptics';
import { colors, fonts, radii, spacing, tabularNums } from '../lib/theme';

import { BottomSheet, BottomSheetHeader, BottomSheetScrollView } from './BottomSheet';
import {
  diffProgressSummary,
  isLowSignalDiffFile,
  splitDiffPath,
} from './mobile-diff-review-model';

// Fixed heights keep the search field above the keyboard however few files match.
const DETENTS = [0.6, 0.86] as const;

const FILTERS: ReadonlyArray<{ id: DiffFileFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'source', label: 'Source' },
  { id: 'tests', label: 'Tests' },
  { id: 'docs', label: 'Docs' },
  { id: 'config', label: 'Config' },
];

export interface DiffFileSheetModalProps {
  visible: boolean;
  files: DiffFileEntry[];
  filteredFiles: DiffFileEntry[];
  selectedPath: string | null;
  viewedPaths: ReadonlySet<string>;
  filter: DiffFileFilter;
  filterCounts: Record<DiffFileFilter, number>;
  query: string;
  onChangeFilter: (filter: DiffFileFilter) => void;
  onChangeQuery: (query: string) => void;
  onSelectFile: (path: string) => void;
  onClose: () => void;
  onDismiss?: () => void;
}

export function DiffFileSheetModal({
  visible,
  files,
  filteredFiles,
  selectedPath,
  viewedPaths,
  filter,
  filterCounts,
  query,
  onChangeFilter,
  onChangeQuery,
  onSelectFile,
  onClose,
  onDismiss,
}: DiffFileSheetModalProps) {
  const isIos = Platform.OS === 'ios';
  const progress = diffProgressSummary(files, viewedPaths);

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      onDismiss={onDismiss}
      detents={DETENTS}
      keyboardAvoiding={!isIos}
      testID="companion-diff-file-sheet"
      backdropAccessibilityLabel="Close file switcher"
      header={
        <BottomSheetHeader
          title="Changed files"
          subtitle={
            <Text style={[tabularNums, progress.complete && styles.subtitleComplete]}>
              {progress.label}
            </Text>
          }
          closeLabel="Done"
          closeTestID="companion-diff-file-sheet-done"
          onClose={onClose}
        />
      }
    >
      <View style={styles.controls}>
        <View style={styles.searchRow}>
          <TextInput
            testID="companion-diff-sheet-search"
            value={query}
            onChangeText={onChangeQuery}
            placeholder="Search files…"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            clearButtonMode="while-editing"
            style={styles.searchInput}
          />
          {query.length > 0 && !isIos ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear file search"
              style={styles.clearButton}
              onPress={() => onChangeQuery('')}
            >
              <Text style={styles.clearButtonText}>×</Text>
            </Pressable>
          ) : null}
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterRow}
        >
          {FILTERS.map((item) => {
            const active = filter === item.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[styles.filterChip, active && styles.filterChipActive]}
                onPress={() => {
                  triggerSelectionHaptic();
                  onChangeFilter(item.id);
                }}
              >
                <Text style={[styles.filterText, tabularNums, active && styles.filterTextActive]}>
                  {item.label} {filterCounts[item.id]}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      <BottomSheetScrollView
        testID="companion-diff-file-sheet-list"
        automaticallyAdjustKeyboardInsets={isIos}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.listContent}
      >
        {filteredFiles.length === 0 ? (
          <View style={styles.emptyState}>
            <Text style={styles.emptyText}>No files match this filter.</Text>
          </View>
        ) : (
          filteredFiles.map((file) => {
            const active = file.path === selectedPath;
            const viewed = viewedPaths.has(file.path);
            const lowSignal = isLowSignalDiffFile(file.path);
            const { basename, directory } = splitDiffPath(file.path);
            return (
              <Pressable
                key={file.path}
                accessibilityRole="button"
                accessibilityLabel={`${file.path}${viewed ? ', viewed' : ''}`}
                accessibilityState={{ selected: active }}
                style={[styles.fileRow, active && styles.fileRowActive]}
                onPress={() => {
                  triggerSelectionHaptic();
                  onSelectFile(file.path);
                  onClose();
                }}
              >
                <View style={[styles.checkBadge, viewed && styles.checkBadgeViewed]}>
                  <Text style={[styles.checkText, viewed && styles.checkTextViewed]}>
                    {viewed ? '✓' : ''}
                  </Text>
                </View>
                <View style={styles.fileCopy}>
                  <View style={styles.fileNameRow}>
                    <Text
                      style={[
                        styles.fileName,
                        active && styles.fileNameActive,
                        viewed && !active && styles.fileNameViewed,
                      ]}
                      numberOfLines={1}
                    >
                      {basename}
                    </Text>
                    {lowSignal ? (
                      <View style={styles.collapsedPill}>
                        <Text style={styles.collapsedPillText}>Collapsed</Text>
                      </View>
                    ) : null}
                  </View>
                  {directory ? (
                    <Text style={styles.fileDir} numberOfLines={1} ellipsizeMode="head">
                      {directory}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.fileStats}>
                  <Text style={[styles.addStat, tabularNums]}>+{file.additions}</Text>
                  <Text style={[styles.delStat, tabularNums]}>-{file.deletions}</Text>
                </View>
              </Pressable>
            );
          })
        )}
      </BottomSheetScrollView>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  subtitleComplete: {
    color: colors.statusOk,
  },
  controls: {
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.md,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
  },
  searchRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  searchInput: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    color: colors.textPrimary,
    flex: 1,
    fontSize: fonts.sizeSm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  clearButton: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderRadius: radii.pill,
    height: 28,
    justifyContent: 'center',
    width: 28,
  },
  clearButtonText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  filterRow: {
    gap: spacing.sm,
  },
  filterChip: {
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  filterChipActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
  },
  filterText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '800',
  },
  filterTextActive: {
    color: colors.accent,
  },
  listContent: {
    gap: spacing.sm,
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
  },
  emptyState: {
    alignItems: 'center',
    paddingVertical: spacing.xxl,
  },
  emptyText: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
  },
  fileRow: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  fileRowActive: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent,
  },
  checkBadge: {
    alignItems: 'center',
    borderColor: colors.borderStrong,
    borderRadius: radii.pill,
    borderWidth: 1.5,
    height: 20,
    justifyContent: 'center',
    width: 20,
  },
  checkBadgeViewed: {
    backgroundColor: 'rgba(0, 255, 136, 0.16)',
    borderColor: colors.statusOk,
  },
  checkText: {
    color: 'transparent',
    fontSize: 11,
    fontWeight: '900',
  },
  checkTextViewed: {
    color: colors.statusOk,
  },
  fileCopy: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  fileNameRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  fileName: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  fileNameActive: {
    color: '#fff',
  },
  fileNameViewed: {
    color: colors.textSecondary,
  },
  fileDir: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  collapsedPill: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderStrong,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 1,
  },
  collapsedPillText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs - 1,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  fileStats: {
    alignItems: 'flex-end',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  addStat: {
    color: colors.statusOk,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  delStat: {
    color: colors.statusFail,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
});
