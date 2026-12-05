import * as Clipboard from 'expo-clipboard';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { type ReviewedFindingContext, viewChoiceField, viewTextField } from '@farmslot/protocol';

import { QuickActionsModal as Modal } from '../features/quick-actions/QuickActionsModal';
import { readStoredArtifact } from '../lib/artifact-response';
import type { ArtifactHttpHeaders } from '../lib/artifact-url';
import {
  type DiffFileEntry,
  type DiffFileFilter,
  type DiffLine,
  filterDiffFiles,
  parseUnifiedDiff,
} from '../lib/diff';
import { triggerSelectionHaptic } from '../lib/haptics';
import { colors, fonts, radii, spacing, tabularNums } from '../lib/theme';

import { DiffFileSheetModal } from './DiffFileSheetModal';
import {
  buildDiffLineSelection,
  type DiffLineSelection,
  diffProgressSummary,
  formatDiffLineClipboardText,
  formatDiffLineRef,
  isLowSignalDiffFile,
  nextUnviewedFilePath,
  splitDiffPath,
} from './mobile-diff-review-model';
import { useViewChoice, useViewToggle } from './view-state';

export type { DiffLineSelection } from './mobile-diff-review-model';

interface MobileDiffViewerProps {
  reviewedSource?: ReviewedFindingContext;
  title?: string;
  diffUrl?: string | null;
  diffText?: string;
  initialPath?: string | null;
  maxHeight?: number;
  fullHeight?: boolean;
  fetchHeaders?: ArtifactHttpHeaders;
  allowFullscreen?: boolean;
  /** Separate fullscreen ownership when a screen renders multiple file diffs. */
  fullscreenChoiceId?: string;
  onOpenEvidence?: () => void;
  onSteerLine?: (selection: DiffLineSelection) => void;
  /** Optional controlled review progress (used to preserve state across fullscreen open/close). */
  viewedPaths?: ReadonlySet<string>;
  onViewedPathsChange?: (next: Set<string>) => void;
  expandedLowSignalPaths?: ReadonlySet<string>;
  onExpandedLowSignalPathsChange?: (next: Set<string>) => void;
}

const FILTERS: Array<{ id: DiffFileFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'source', label: 'Source' },
  { id: 'tests', label: 'Tests' },
  { id: 'docs', label: 'Docs' },
  { id: 'config', label: 'Config' },
];

const EMPTY_FETCH_HEADERS: ArtifactHttpHeaders = {};

export function MobileDiffViewer({
  reviewedSource,
  title = 'Diff',
  diffUrl,
  diffText,
  initialPath,
  maxHeight,
  fullHeight = false,
  fetchHeaders = EMPTY_FETCH_HEADERS,
  allowFullscreen = true,
  fullscreenChoiceId = 'diff-fullscreen',
  onOpenEvidence,
  onSteerLine,
  viewedPaths: controlledViewedPaths,
  onViewedPathsChange,
  expandedLowSignalPaths: controlledExpandedLowSignalPaths,
  onExpandedLowSignalPathsChange,
}: MobileDiffViewerProps) {
  const insets = useSafeAreaInsets();
  const [loadedText, setLoadedText] = useState(diffText ?? '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [internalViewedPaths, setInternalViewedPaths] = useState<Set<string>>(() => new Set());
  const [internalExpandedLowSignalPaths, setInternalExpandedLowSignalPaths] = useState<Set<string>>(
    () => new Set(),
  );
  const viewedPaths = controlledViewedPaths ?? internalViewedPaths;
  const expandedLowSignalPaths = controlledExpandedLowSignalPaths ?? internalExpandedLowSignalPaths;
  const updateViewedPaths = useCallback(
    (next: Set<string>) => {
      if (onViewedPathsChange) onViewedPathsChange(next);
      else setInternalViewedPaths(next);
    },
    [onViewedPathsChange],
  );
  const updateExpandedLowSignalPaths = useCallback(
    (next: Set<string>) => {
      if (onExpandedLowSignalPathsChange) onExpandedLowSignalPathsChange(next);
      else setInternalExpandedLowSignalPaths(next);
    },
    [onExpandedLowSignalPathsChange],
  );
  const [selectedLine, setSelectedLine] = useState<DiffLineSelection | null>(null);
  const [copyStatus, setCopyStatus] = useState<{
    ref: string;
    state: 'copied' | 'failed';
  } | null>(null);
  const [fileSheetOpen, setFileSheetOpen] = useState(false);
  const [fileSheetMounted, setFileSheetMounted] = useState(false);
  const [filter, setFilter] = useViewChoice(
    viewChoiceField<DiffFileFilter>('diffFilter', 'all', [
      'all',
      'source',
      'tests',
      'docs',
      'config',
    ]),
  );
  const [query, setQuery] = useViewChoice(viewTextField('diffQuery'), 'replace');
  const [selectedPath, setSelectedPath] = useViewChoice(
    viewTextField('diffPath', initialPath?.trim() ?? ''),
  );
  const [viewMode, setViewMode] = useViewChoice(
    viewChoiceField<'unified' | 'compact'>('mobileDiffMode', 'unified', ['unified', 'compact']),
  );
  const [fullscreenOpen, setFullscreenOpen] = useViewToggle(fullscreenChoiceId);
  const appliedInitialPathRef = useRef('');
  const reviewedSourceKey = reviewedSource
    ? `${reviewedSource.available ? '1' : '0'}:${reviewedSource.note ?? ''}:${reviewedSource.lines[0]?.number ?? ''}`
    : '';
  const diffIdentityKey = diffUrl
    ? `url:${diffUrl}`
    : reviewedSource
      ? `reviewed:${reviewedSourceKey}`
      : `title:${title}|${fullscreenChoiceId}`;
  const prevDiffIdentityKeyRef = useRef(diffIdentityKey);
  const topInset = Math.max(
    insets.top,
    Platform.OS === 'ios' ? 54 : (StatusBar.currentHeight ?? 0),
  );
  const bottomInset = Math.max(insets.bottom, Platform.OS === 'ios' ? 10 : 0);

  useEffect(() => {
    if (prevDiffIdentityKeyRef.current === diffIdentityKey) return;
    prevDiffIdentityKeyRef.current = diffIdentityKey;
    if (!controlledViewedPaths) setInternalViewedPaths(new Set());
    if (!controlledExpandedLowSignalPaths) setInternalExpandedLowSignalPaths(new Set());
    setSelectedLine(null);
    setCopyStatus(null);
  }, [controlledExpandedLowSignalPaths, controlledViewedPaths, diffIdentityKey]);

  useEffect(() => {
    if (diffText) {
      setLoadedText(diffText);
      setError(null);
      setLoading(false);
      return;
    }
    if (!diffUrl) {
      setLoadedText('');
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const applyStored = (response: Response) =>
      Promise.resolve(response)
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.text();
        })
        .then((body) => {
          if (controller.signal.aborted) return;
          setLoadedText(body);
          setLoading(false);
        });
    readStoredArtifact(diffUrl, fetchHeaders, { signal: controller.signal, onStored: applyStored })
      .then(applyStored)
      .catch((err: Error) => {
        if (err.name === 'AbortError') return;
        setLoadedText('');
        setError(err.message);
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        setLoading(false);
      });
    return () => controller.abort();
  }, [diffText, diffUrl, fetchHeaders]);

  const files = useMemo(() => parseUnifiedDiff(loadedText), [loadedText]);
  const filteredFiles = useMemo(
    () => filterDiffFiles(files, filter, query),
    [files, filter, query],
  );
  const normalizedInitialPath = initialPath?.trim() ?? '';
  useEffect(() => {
    if (!normalizedInitialPath) {
      appliedInitialPathRef.current = '';
      return;
    }
    if (appliedInitialPathRef.current === normalizedInitialPath) return;
    const match = findDiffFilePath(files, normalizedInitialPath);
    if (!match) return;
    appliedInitialPathRef.current = normalizedInitialPath;
    if (!selectedPath) setSelectedPath(match);
  }, [files, normalizedInitialPath, selectedPath, setSelectedPath]);

  const selected =
    filteredFiles.find((file) => file.path === selectedPath) ?? filteredFiles[0] ?? files[0];
  const selectedFileKey = selected?.path ?? '';
  const selectedIndex = selected
    ? filteredFiles.findIndex((file) => file.path === selected.path)
    : -1;
  const selectionFilteredOut = Boolean(
    selectedPath &&
    filteredFiles.length > 0 &&
    !filteredFiles.some((file) => file.path === selectedPath),
  );

  useEffect(() => {
    setSelectedLine(null);
    setCopyStatus(null);
  }, [selectedFileKey]);

  const totals = files.reduce(
    (acc, file) => ({
      additions: acc.additions + file.additions,
      deletions: acc.deletions + file.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
  const filterCounts = useMemo(
    () =>
      FILTERS.reduce<Record<DiffFileFilter, number>>(
        (acc, item) => ({ ...acc, [item.id]: filterDiffFiles(files, item.id, '').length }),
        { all: 0, source: 0, tests: 0, docs: 0, config: 0 },
      ),
    [files],
  );
  const progress = useMemo(() => diffProgressSummary(files, viewedPaths), [files, viewedPaths]);

  const goToFileOffset = (offset: number) => {
    if (filteredFiles.length === 0) return;
    triggerSelectionHaptic();
    const currentIndex = selectedIndex >= 0 ? selectedIndex : 0;
    const nextIndex = (currentIndex + offset + filteredFiles.length) % filteredFiles.length;
    setSelectedPath(filteredFiles[nextIndex].path);
  };

  const openFileSheet = useCallback(() => {
    triggerSelectionHaptic();
    setFileSheetMounted(true);
    setFileSheetOpen(true);
  }, []);

  const closeFileSheet = useCallback(() => {
    setFileSheetOpen(false);
    if (Platform.OS !== 'ios') {
      setFileSheetMounted(false);
    }
  }, []);

  const toggleSelectedViewed = useCallback(() => {
    if (!selected) return;
    triggerSelectionHaptic();
    const targetPath = selected.path;
    const wasViewed = viewedPaths.has(targetPath);
    const nextViewed = new Set(viewedPaths);
    if (wasViewed) {
      nextViewed.delete(targetPath);
    } else {
      nextViewed.add(targetPath);
    }
    updateViewedPaths(nextViewed);

    if (!wasViewed) {
      const nextPath = nextUnviewedFilePath(
        filteredFiles.map((file) => file.path),
        targetPath,
        nextViewed,
      );
      if (nextPath) {
        setSelectedPath(nextPath);
      }
    }
  }, [filteredFiles, selected, setSelectedPath, updateViewedPaths, viewedPaths]);

  const expandLowSignalFile = useCallback(
    (path: string) => {
      triggerSelectionHaptic();
      const next = new Set(expandedLowSignalPaths);
      next.add(path);
      updateExpandedLowSignalPaths(next);
    },
    [expandedLowSignalPaths, updateExpandedLowSignalPaths],
  );

  const handleToggleLineSelection = useCallback((selection: DiffLineSelection) => {
    triggerSelectionHaptic();
    setCopyStatus(null);
    setSelectedLine((prev) =>
      prev &&
      prev.path === selection.path &&
      prev.lineNumber === selection.lineNumber &&
      prev.side === selection.side &&
      prev.content === selection.content
        ? null
        : selection,
    );
  }, []);

  const handleCopySelectedLine = useCallback((selection: DiffLineSelection) => {
    const ref = formatDiffLineRef(selection);
    const payload = formatDiffLineClipboardText(selection);
    triggerSelectionHaptic();
    void Clipboard.setStringAsync(payload).then(
      (ok) => setCopyStatus({ ref, state: ok ? 'copied' : 'failed' }),
      () => setCopyStatus({ ref, state: 'failed' }),
    );
  }, []);

  const handleFullscreenSteerLine = useMemo(() => {
    if (!onSteerLine) return undefined;
    return (selection: DiffLineSelection) => {
      setFullscreenOpen(false);
      onSteerLine(selection);
    };
  }, [onSteerLine, setFullscreenOpen]);

  if (reviewedSource) {
    return (
      <View style={styles.container} testID="companion-reviewed-source">
        <Text style={styles.title}>{title}</Text>
        {!reviewedSource.available ? (
          <Text style={styles.emptyText}>{reviewedSource.note}</Text>
        ) : (
          <ScrollView horizontal nestedScrollEnabled>
            <View>
              {reviewedSource.lines.map((line) => (
                <DiffLineRow
                  key={line.number}
                  line={{ type: 'context', oldLine: null, newLine: line.number, text: line.text }}
                  target={line.target}
                />
              ))}
            </View>
          </ScrollView>
        )}
      </View>
    );
  }

  if (!diffUrl && !diffText) return null;

  const isInline = !fullHeight && allowFullscreen;

  if (isInline) {
    const inlineLowSignal = Boolean(
      selected && isLowSignalDiffFile(selected.path) && !expandedLowSignalPaths.has(selected.path),
    );
    return (
      <View style={[styles.container, maxHeight ? { maxHeight } : undefined]}>
        <View style={styles.inlineHeader}>
          <View style={styles.headerText}>
            <Text style={styles.title}>{title}</Text>
            <View style={styles.headerMetaRow}>
              <Text style={[styles.subtitle, tabularNums]}>
                {files.length} file{files.length !== 1 ? 's' : ''} ·{' '}
                <Text style={styles.addText}>+{totals.additions}</Text> ·{' '}
                <Text style={styles.delText}>-{totals.deletions}</Text>
              </Text>
              {files.length > 0 ? (
                <View
                  testID="companion-diff-inline-progress-pill"
                  style={[styles.progressPill, progress.complete && styles.progressPillComplete]}
                >
                  <Text
                    style={[
                      styles.progressPillText,
                      tabularNums,
                      progress.complete && styles.progressPillTextComplete,
                    ]}
                  >
                    {progress.label}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
          <Pressable style={styles.reviewButton} onPress={() => setFullscreenOpen(true)}>
            <Text style={styles.reviewButtonText}>Review diff</Text>
          </Pressable>
          {onOpenEvidence ? (
            <Pressable style={styles.evidenceButton} onPress={onOpenEvidence}>
              <Text style={styles.evidenceButtonText}>Evidence</Text>
            </Pressable>
          ) : null}
        </View>

        {loading ? (
          <Text style={styles.emptyText}>Loading diff…</Text>
        ) : error ? (
          <Text style={styles.errorText}>Failed to load diff: {error}</Text>
        ) : files.length === 0 ? (
          <Text style={styles.emptyText}>No diff content available.</Text>
        ) : (
          <View style={styles.diffBody}>
            {filteredFiles.length > 0 && selected ? (
              <View style={styles.fileNavigator}>
                <Pressable
                  style={[styles.navButton, filteredFiles.length <= 1 && styles.navButtonDisabled]}
                  disabled={filteredFiles.length <= 1}
                  onPress={() => goToFileOffset(-1)}
                >
                  <Text style={styles.navButtonText}>‹</Text>
                </Pressable>
                <Pressable style={styles.navCenter} onPress={() => setFullscreenOpen(true)}>
                  <Text style={[styles.navCount, tabularNums]}>
                    {Math.max(1, selectedIndex + 1)}/{filteredFiles.length}
                  </Text>
                  <Text style={styles.navPath} numberOfLines={1}>
                    {selected.path}
                  </Text>
                </Pressable>
                <Pressable
                  style={[styles.navButton, filteredFiles.length <= 1 && styles.navButtonDisabled]}
                  disabled={filteredFiles.length <= 1}
                  onPress={() => goToFileOffset(1)}
                >
                  <Text style={styles.navButtonText}>›</Text>
                </Pressable>
              </View>
            ) : null}
            {selected ? (
              inlineLowSignal ? (
                <Pressable
                  style={styles.lowSignalInlineCard}
                  onPress={() => setFullscreenOpen(true)}
                >
                  <Text style={styles.lowSignalTitle}>Generated / lockfile collapsed</Text>
                  <Text style={[styles.lowSignalMeta, tabularNums]}>
                    +{selected.additions} -{selected.deletions} · Tap Review diff to inspect
                  </Text>
                </Pressable>
              ) : (
                <Pressable onPress={() => setFullscreenOpen(true)}>
                  <DiffFileView file={selected} viewMode="compact" fullHeight={false} />
                </Pressable>
              )
            ) : null}
          </View>
        )}

        <Modal
          visible={fullscreenOpen}
          animationType="slide"
          presentationStyle="fullScreen"
          onRequestClose={() => setFullscreenOpen(false)}
        >
          <View
            style={[
              styles.fullscreenContainer,
              { paddingTop: topInset, paddingBottom: bottomInset },
            ]}
          >
            <View style={styles.fullscreenHeader}>
              <View style={styles.fullscreenTitleBlock}>
                <Text style={styles.fullscreenEyebrow}>File diff</Text>
                <Text style={styles.fullscreenTitle} numberOfLines={1}>
                  {selected?.path ?? title}
                </Text>
              </View>
              <Pressable
                style={styles.fullscreenCloseButton}
                onPress={() => setFullscreenOpen(false)}
              >
                <Text style={styles.fullscreenCloseText}>Close</Text>
              </Pressable>
            </View>
            <MobileDiffViewer
              title={title}
              diffUrl={diffUrl}
              diffText={loadedText || diffText}
              initialPath={selected?.path ?? initialPath}
              fullHeight
              fetchHeaders={fetchHeaders}
              allowFullscreen={false}
              fullscreenChoiceId={fullscreenChoiceId}
              onOpenEvidence={onOpenEvidence}
              onSteerLine={handleFullscreenSteerLine}
              viewedPaths={viewedPaths}
              onViewedPathsChange={updateViewedPaths}
              expandedLowSignalPaths={expandedLowSignalPaths}
              onExpandedLowSignalPathsChange={updateExpandedLowSignalPaths}
            />
          </View>
        </Modal>
      </View>
    );
  }

  const selectedViewed = Boolean(selected && viewedPaths.has(selected.path));
  const selectedSplit = selected ? splitDiffPath(selected.path) : null;
  const selectedCollapsed = Boolean(
    selected && isLowSignalDiffFile(selected.path) && !expandedLowSignalPaths.has(selected.path),
  );

  return (
    <View
      style={[
        styles.container,
        fullHeight && styles.containerFull,
        maxHeight ? { maxHeight } : undefined,
      ]}
    >
      <View style={styles.header}>
        <View style={styles.headerText}>
          <Text style={styles.title}>{title}</Text>
          <View style={styles.headerMetaRow}>
            <Text style={[styles.subtitle, tabularNums]}>
              {files.length} files · <Text style={styles.addText}>+{totals.additions}</Text> ·{' '}
              <Text style={styles.delText}>-{totals.deletions}</Text>
            </Text>
            {files.length > 0 ? (
              <View
                testID="companion-diff-progress-pill"
                style={[styles.progressPill, progress.complete && styles.progressPillComplete]}
              >
                <Text
                  style={[
                    styles.progressPillText,
                    tabularNums,
                    progress.complete && styles.progressPillTextComplete,
                  ]}
                >
                  {progress.label}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
        {onOpenEvidence ? (
          <Pressable style={styles.evidenceButton} onPress={onOpenEvidence}>
            <Text style={styles.evidenceButtonText}>Evidence</Text>
          </Pressable>
        ) : null}
        <View style={styles.modeToggle}>
          {(['unified', 'compact'] as const).map((mode) => (
            <Pressable
              key={mode}
              style={[styles.modeButton, viewMode === mode && styles.modeButtonActive]}
              onPress={() => {
                triggerSelectionHaptic();
                setViewMode(mode);
              }}
            >
              <Text style={[styles.modeText, viewMode === mode && styles.modeTextActive]}>
                {mode === 'unified' ? 'Unified' : 'Compact'}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      {files.length > 0 && selected && selectedSplit ? (
        <View style={styles.switcherBar}>
          <Pressable
            testID="companion-diff-file-switcher"
            accessibilityRole="button"
            accessibilityLabel={`Switch file, currently ${selected.path}`}
            style={styles.switcherTrigger}
            onPress={openFileSheet}
          >
            <View style={[styles.switcherCheck, selectedViewed && styles.switcherCheckViewed]}>
              <Text
                style={[styles.switcherCheckText, selectedViewed && styles.switcherCheckTextViewed]}
              >
                {selectedViewed ? '✓' : ''}
              </Text>
            </View>
            <View style={styles.switcherCopy}>
              <Text style={styles.switcherBasename} numberOfLines={1}>
                {selectedSplit.basename}
              </Text>
              <Text style={[styles.switcherStats, tabularNums]} numberOfLines={1}>
                {Math.max(1, selectedIndex + 1)}/{filteredFiles.length || files.length} ·{' '}
                <Text style={styles.addText}>+{selected.additions}</Text>{' '}
                <Text style={styles.delText}>-{selected.deletions}</Text>
              </Text>
            </View>
            <Text style={styles.switcherChevron}>▾</Text>
          </Pressable>

          <Pressable
            testID="companion-diff-viewed-toggle"
            accessibilityRole="button"
            accessibilityLabel={selectedViewed ? 'Unmark file viewed' : 'Mark file viewed'}
            accessibilityState={{ selected: selectedViewed }}
            style={[styles.viewedToggle, selectedViewed && styles.viewedToggleActive]}
            onPress={toggleSelectedViewed}
          >
            <Text
              style={[styles.viewedToggleText, selectedViewed && styles.viewedToggleTextActive]}
            >
              {selectedViewed ? 'Viewed ✓' : 'Mark viewed'}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.filterWrap}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {FILTERS.map((item) => (
            <Pressable
              key={item.id}
              style={[styles.filterChip, filter === item.id && styles.filterChipActive]}
              onPress={() => {
                triggerSelectionHaptic();
                setFilter(item.id);
              }}
            >
              <Text
                style={[
                  styles.filterText,
                  tabularNums,
                  filter === item.id && styles.filterTextActive,
                ]}
              >
                {item.label} {filterCounts[item.id]}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Filter files"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.searchInput}
        />
      </View>

      {loading ? (
        <Text style={styles.emptyText}>Loading diff…</Text>
      ) : error ? (
        <Text style={styles.errorText}>Failed to load diff: {error}</Text>
      ) : files.length === 0 ? (
        <Text style={styles.emptyText}>No diff content available.</Text>
      ) : (
        <View style={[styles.diffBody, fullHeight && styles.diffBodyFull]}>
          {filteredFiles.length > 0 && selected ? (
            <View style={styles.fileNavigator}>
              <Pressable
                style={[styles.navButton, filteredFiles.length <= 1 && styles.navButtonDisabled]}
                disabled={filteredFiles.length <= 1}
                onPress={() => goToFileOffset(-1)}
              >
                <Text style={styles.navButtonText}>‹ Prev</Text>
              </Pressable>
              <View style={styles.navCenter}>
                <Text style={[styles.navCount, tabularNums]}>
                  File {Math.max(1, selectedIndex + 1)}/{filteredFiles.length || files.length}
                </Text>
                <Text style={styles.navPath} numberOfLines={1}>
                  {selected.path}
                </Text>
              </View>
              <Pressable
                style={[styles.navButton, filteredFiles.length <= 1 && styles.navButtonDisabled]}
                disabled={filteredFiles.length <= 1}
                onPress={() => goToFileOffset(1)}
              >
                <Text style={styles.navButtonText}>Next ›</Text>
              </Pressable>
            </View>
          ) : null}
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.fileRail}>
            {filteredFiles.map((file) => {
              const fileViewed = viewedPaths.has(file.path);
              return (
                <Pressable
                  key={file.path}
                  style={[
                    styles.fileChip,
                    selected?.path === file.path && styles.fileChipActive,
                    fileViewed && styles.fileChipViewed,
                  ]}
                  onPress={() => {
                    triggerSelectionHaptic();
                    setSelectedPath(file.path);
                  }}
                >
                  <View style={styles.fileChipTitleRow}>
                    {fileViewed ? <Text style={styles.fileChipCheck}>✓</Text> : null}
                    <Text style={styles.fileName} numberOfLines={1}>
                      {file.path.split('/').pop() ?? file.path}
                    </Text>
                  </View>
                  <Text style={[styles.fileStats, tabularNums]} numberOfLines={1}>
                    +{file.additions} -{file.deletions}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          {filteredFiles.length === 0 ? (
            <Text style={styles.emptyText}>No files match this filter.</Text>
          ) : selected ? (
            <>
              {selectionFilteredOut && (
                <Text style={styles.selectionNotice}>
                  Selected file is hidden by filters; previewing first match.
                </Text>
              )}
              {selectedCollapsed ? (
                <View style={styles.lowSignalCard} testID="companion-diff-low-signal-card">
                  <Text style={styles.lowSignalEyebrow}>Generated / lockfile collapsed</Text>
                  <Text style={styles.lowSignalPath} numberOfLines={2}>
                    {selected.path}
                  </Text>
                  <Text style={[styles.lowSignalMeta, tabularNums]}>
                    <Text style={styles.addText}>+{selected.additions}</Text> ·{' '}
                    <Text style={styles.delText}>-{selected.deletions}</Text> · Auto-collapsed to
                    keep code review focused.
                  </Text>
                  <Pressable
                    testID="companion-diff-expand-low-signal"
                    accessibilityRole="button"
                    accessibilityLabel={`Expand diff for ${selected.path}`}
                    style={styles.expandLowSignalButton}
                    onPress={() => expandLowSignalFile(selected.path)}
                  >
                    <Text style={styles.expandLowSignalText}>Expand diff</Text>
                  </Pressable>
                </View>
              ) : (
                <DiffFileView
                  file={selected}
                  viewMode={viewMode}
                  fullHeight={fullHeight}
                  selectedLine={selectedLine?.path === selected.path ? selectedLine : null}
                  copyStatus={copyStatus}
                  onSelectLine={handleToggleLineSelection}
                  onClearSelectedLine={() => {
                    setSelectedLine(null);
                    setCopyStatus(null);
                  }}
                  onCopySelectedLine={handleCopySelectedLine}
                  onSteerLine={onSteerLine}
                />
              )}
            </>
          ) : null}
        </View>
      )}

      {fileSheetMounted ? (
        <DiffFileSheetModal
          visible={fileSheetOpen}
          files={files}
          filteredFiles={filteredFiles}
          selectedPath={selected?.path ?? null}
          viewedPaths={viewedPaths}
          filter={filter}
          filterCounts={filterCounts}
          query={query}
          onChangeFilter={setFilter}
          onChangeQuery={setQuery}
          onSelectFile={setSelectedPath}
          onClose={closeFileSheet}
          onDismiss={() => setFileSheetMounted(false)}
        />
      ) : null}
    </View>
  );
}

function findDiffFilePath(files: DiffFileEntry[], requestedPath: string): string | null {
  const normalized = requestedPath.trim();
  if (!normalized) return null;
  return (
    files.find((file) => file.path === normalized)?.path ??
    files.find((file) => file.path.endsWith(`/${normalized}`))?.path ??
    files.find((file) => normalized.endsWith(`/${file.path}`))?.path ??
    null
  );
}

function DiffFileView({
  file,
  viewMode,
  fullHeight,
  selectedLine,
  copyStatus,
  onSelectLine,
  onClearSelectedLine,
  onCopySelectedLine,
  onSteerLine,
}: {
  file: DiffFileEntry;
  viewMode: 'unified' | 'compact';
  fullHeight: boolean;
  selectedLine?: DiffLineSelection | null;
  copyStatus?: { ref: string; state: 'copied' | 'failed' } | null;
  onSelectLine?: (selection: DiffLineSelection) => void;
  onClearSelectedLine?: () => void;
  onCopySelectedLine?: (selection: DiffLineSelection) => void;
  onSteerLine?: (selection: DiffLineSelection) => void;
}) {
  const { width } = useWindowDimensions();
  const visibleHunks = useMemo(
    () =>
      file.hunks.map((hunk) => ({
        ...hunk,
        lines: hunk.lines.filter((line) => viewMode === 'unified' || line.type !== 'context'),
      })),
    [file.hunks, viewMode],
  );
  const longestLineLength = visibleHunks.reduce(
    (max, hunk) =>
      Math.max(
        max,
        hunk.header.length,
        ...hunk.lines.map((line) => line.text.length + String(line.oldLine ?? '').length + 6),
      ),
    0,
  );
  const codeMinWidth = Math.max(width - spacing.lg * 2, longestLineLength * 7.2 + 104);
  const selectedLineRef = selectedLine ? formatDiffLineRef(selectedLine) : null;
  const copyFeedback =
    selectedLineRef && copyStatus?.ref === selectedLineRef ? copyStatus.state : null;

  return (
    <View style={[styles.filePanel, fullHeight && styles.filePanelFull]}>
      <View style={styles.selectedFileHeader}>
        <View style={styles.selectedTitleBlock}>
          <Text style={styles.selectedPath} numberOfLines={2}>
            {file.path}
          </Text>
          <View style={styles.selectedDeltaRow}>
            <Text style={[styles.selectedDeltaBadge, styles.selectedDeltaAdd, tabularNums]}>
              +{file.additions}
            </Text>
            <Text style={[styles.selectedDeltaBadge, styles.selectedDeltaDel, tabularNums]}>
              -{file.deletions}
            </Text>
            <Text style={[styles.selectedDeltaMeta, tabularNums]}>
              {file.hunks.length} hunk{file.hunks.length === 1 ? '' : 's'}
            </Text>
          </View>
        </View>
      </View>

      {selectedLine && selectedLineRef ? (
        <View style={styles.lineActionBar} testID="companion-diff-line-action-bar">
          <View style={styles.lineActionCopy}>
            <Text style={[styles.lineActionRef, tabularNums]} numberOfLines={1}>
              {selectedLineRef}
            </Text>
            {selectedLine.content ? (
              <Text style={styles.lineActionSnippet} numberOfLines={1}>
                {selectedLine.content.trim()}
              </Text>
            ) : null}
          </View>
          <View style={styles.lineActionButtons}>
            {onCopySelectedLine ? (
              <Pressable
                testID="companion-diff-copy-ref"
                accessibilityRole="button"
                accessibilityLabel={`Copy reference ${selectedLineRef}`}
                style={styles.lineCopyButton}
                onPress={() => onCopySelectedLine(selectedLine)}
              >
                <Text style={styles.lineCopyText}>
                  {copyFeedback === 'copied'
                    ? 'Copied ✓'
                    : copyFeedback === 'failed'
                      ? 'Copy failed'
                      : 'Copy ref'}
                </Text>
              </Pressable>
            ) : null}
            {onSteerLine ? (
              <Pressable
                testID="companion-diff-steer-line"
                accessibilityRole="button"
                accessibilityLabel={`Ask Agent about ${selectedLineRef}`}
                style={styles.lineSteerButton}
                onPress={() => {
                  triggerSelectionHaptic();
                  onSteerLine(selectedLine);
                }}
              >
                <Text style={styles.lineSteerText}>Ask Agent</Text>
              </Pressable>
            ) : null}
            {onClearSelectedLine ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear selected line"
                style={styles.lineClearButton}
                onPress={onClearSelectedLine}
              >
                <Text style={styles.lineClearText}>×</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      <ScrollView
        style={[styles.codeScroll, fullHeight && styles.codeScrollFull]}
        nestedScrollEnabled
      >
        <ScrollView
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator
          style={styles.codeHorizontalScroll}
          contentContainerStyle={[styles.codeHorizontalContent, { minWidth: codeMinWidth }]}
        >
          <View style={{ minWidth: codeMinWidth }}>
            {visibleHunks.map((hunk, hunkIndex) => (
              <View key={`${hunk.header}-${hunkIndex}`} style={styles.hunkBlock}>
                <Text style={styles.hunkHeader}>{hunk.header}</Text>
                {hunk.lines.map((line, index) => {
                  const candidate = onSelectLine ? buildDiffLineSelection(file.path, line) : null;
                  const isSelected = Boolean(
                    candidate &&
                    selectedLine &&
                    selectedLine.path === candidate.path &&
                    selectedLine.lineNumber === candidate.lineNumber &&
                    selectedLine.side === candidate.side &&
                    selectedLine.content === candidate.content,
                  );
                  return (
                    <DiffLineRow
                      key={`${hunkIndex}-${index}`}
                      line={line}
                      selected={isSelected}
                      onPress={
                        candidate && onSelectLine ? () => onSelectLine(candidate) : undefined
                      }
                    />
                  );
                })}
              </View>
            ))}
          </View>
        </ScrollView>
      </ScrollView>
    </View>
  );
}

function DiffLineRow({
  line,
  target = false,
  selected = false,
  onPress,
}: {
  line: DiffLine;
  target?: boolean;
  selected?: boolean;
  onPress?: () => void;
}) {
  const toneStyle =
    line.type === 'add'
      ? styles.lineAdd
      : line.type === 'del'
        ? styles.lineDel
        : line.type === 'meta'
          ? styles.lineMeta
          : styles.lineContext;
  const marker =
    line.type === 'add' ? '+' : line.type === 'del' ? '-' : line.type === 'meta' ? '·' : ' ';
  const rowContent = (
    <>
      <Text style={[styles.lineNumber, tabularNums]}>{line.oldLine ?? ''}</Text>
      <Text style={[styles.lineNumber, tabularNums]}>{line.newLine ?? ''}</Text>
      <Text style={styles.lineMarker}>{marker}</Text>
      <Text style={styles.lineText}>{line.text || ' '}</Text>
    </>
  );

  if (onPress) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={onPress}
        style={[
          styles.lineRow,
          toneStyle,
          target && styles.lineTarget,
          selected && styles.lineSelected,
        ]}
      >
        {rowContent}
      </Pressable>
    );
  }

  return (
    <View
      style={[
        styles.lineRow,
        toneStyle,
        target && styles.lineTarget,
        selected && styles.lineSelected,
      ]}
    >
      {rowContent}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.accent + '33',
    overflow: 'hidden',
  },
  containerFull: {
    flex: 1,
  },
  inlineHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    padding: spacing.lg,
    backgroundColor: colors.bgSurface,
  },
  reviewButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
  },
  reviewButtonText: {
    color: '#fff',
    fontSize: fonts.sizeSm,
    fontWeight: '900',
  },
  evidenceButton: {
    backgroundColor: colors.bgInput,
    borderColor: colors.accent + '66',
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  evidenceButtonText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    padding: spacing.lg,
    backgroundColor: colors.bgSurface,
  },
  headerText: { flex: 1, minWidth: 0 },
  headerMetaRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  title: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '900' },
  subtitle: { color: colors.textMuted, fontSize: fonts.sizeXs },
  progressPill: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 2,
  },
  progressPillComplete: {
    backgroundColor: 'rgba(0, 255, 136, 0.14)',
    borderColor: colors.statusOk + '66',
  },
  progressPillText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  progressPillTextComplete: {
    color: colors.statusOk,
  },
  addText: { color: colors.statusOk },
  delText: { color: colors.statusFail },
  modeToggle: { flexDirection: 'row', gap: spacing.xs },
  modeButton: {
    borderWidth: 1,
    borderColor: colors.textMuted + '55',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
  },
  modeButtonActive: { backgroundColor: colors.accent, borderColor: colors.accent },
  modeText: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '800' },
  modeTextActive: { color: '#fff' },
  switcherBar: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderBottomColor: colors.bgInput,
    borderBottomWidth: 1,
    borderTopColor: colors.bgInput,
    borderTopWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  switcherTrigger: {
    alignItems: 'center',
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minWidth: 0,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  switcherCheck: {
    alignItems: 'center',
    borderColor: colors.borderStrong,
    borderRadius: radii.pill,
    borderWidth: 1.5,
    height: 16,
    justifyContent: 'center',
    width: 16,
  },
  switcherCheckViewed: {
    backgroundColor: 'rgba(0, 255, 136, 0.16)',
    borderColor: colors.statusOk,
  },
  switcherCheckText: {
    color: 'transparent',
    fontSize: 9,
    fontWeight: '900',
  },
  switcherCheckTextViewed: {
    color: colors.statusOk,
  },
  switcherCopy: {
    flex: 1,
    minWidth: 0,
  },
  switcherBasename: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  switcherStats: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    marginTop: 1,
  },
  switcherChevron: {
    color: colors.accent,
    fontSize: fonts.sizeMd,
    fontWeight: '900',
  },
  viewedToggle: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  viewedToggleActive: {
    backgroundColor: 'rgba(0, 255, 136, 0.14)',
    borderColor: colors.statusOk + '88',
  },
  viewedToggleText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  viewedToggleTextActive: {
    color: colors.statusOk,
  },
  filterWrap: {
    padding: spacing.lg,
    gap: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.bgInput,
  },
  filterChip: {
    borderWidth: 1,
    borderColor: colors.textMuted + '55',
    borderRadius: 999,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    marginRight: spacing.sm,
  },
  filterChipActive: { backgroundColor: colors.accent + '25', borderColor: colors.accent },
  filterText: { color: colors.textMuted, fontSize: fonts.sizeXs, fontWeight: '800' },
  filterTextActive: { color: colors.accent },
  searchInput: {
    backgroundColor: colors.bgInput,
    borderRadius: radii.md,
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  diffBody: { gap: spacing.md, padding: spacing.lg },
  diffBodyFull: { flex: 1 },
  fileNavigator: {
    alignItems: 'center',
    backgroundColor: colors.bgInput,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.sm,
  },
  navButton: {
    backgroundColor: colors.accent + '20',
    borderColor: colors.accent + '55',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  navButtonDisabled: {
    opacity: 0.35,
  },
  navButtonText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  navCenter: {
    flex: 1,
    minWidth: 0,
  },
  navCount: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  navPath: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    marginTop: 2,
  },
  fileRail: { flexGrow: 0 },
  fileChip: {
    width: 140,
    backgroundColor: colors.bgInput,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgInput,
    padding: spacing.md,
    marginRight: spacing.sm,
  },
  fileChipActive: { borderColor: colors.accent, backgroundColor: colors.accent + '18' },
  fileChipViewed: { borderColor: colors.statusOk + '55' },
  fileChipTitleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs + 1,
  },
  fileChipCheck: {
    color: colors.statusOk,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  fileName: { color: colors.textPrimary, flex: 1, fontSize: fonts.sizeXs, fontWeight: '800' },
  fileStats: { color: colors.textMuted, fontSize: fonts.sizeXs, marginTop: spacing.xs },
  selectionNotice: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginBottom: spacing.sm,
  },
  lowSignalInlineCard: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.xs,
    padding: spacing.lg,
  },
  lowSignalCard: {
    alignItems: 'flex-start',
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.xl,
  },
  lowSignalEyebrow: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  lowSignalTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  lowSignalPath: {
    color: colors.textPrimary,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  lowSignalMeta: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  expandLowSignalButton: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
    borderRadius: radii.md,
    borderWidth: 1,
    marginTop: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  expandLowSignalText: {
    color: colors.accent,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '900',
  },
  filePanel: { backgroundColor: colors.bgSurface, borderRadius: radii.md, overflow: 'hidden' },
  filePanelFull: { flex: 1 },
  selectedFileHeader: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.md,
  },
  selectedTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  selectedPath: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  selectedDeltaRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    marginTop: spacing.sm,
  },
  selectedDeltaBadge: {
    borderRadius: 999,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    overflow: 'hidden',
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  selectedDeltaAdd: {
    backgroundColor: 'rgba(0, 255, 136, 0.14)',
    color: colors.statusOk,
  },
  selectedDeltaDel: {
    backgroundColor: 'rgba(255, 68, 68, 0.16)',
    color: colors.statusFail,
  },
  selectedDeltaMeta: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  lineActionBar: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderBottomColor: colors.accent + '44',
    borderBottomWidth: 1,
    borderTopColor: colors.accent + '44',
    borderTopWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  lineActionCopy: {
    flex: 1,
    minWidth: 0,
  },
  lineActionRef: {
    color: colors.accent,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  lineActionSnippet: {
    color: colors.textSecondary,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeXs,
    marginTop: 2,
  },
  lineActionButtons: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs + 2,
  },
  lineCopyButton: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderStrong,
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  lineCopyText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  lineSteerButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  lineSteerText: {
    color: '#fff',
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  lineClearButton: {
    alignItems: 'center',
    height: 24,
    justifyContent: 'center',
    width: 24,
  },
  lineClearText: {
    color: colors.textMuted,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  codeHorizontalScroll: {
    maxHeight: 420,
  },
  codeHorizontalContent: {
    flexGrow: 1,
  },
  codeScroll: { flexGrow: 1, maxHeight: 420 },
  codeScrollFull: { flex: 1, maxHeight: undefined },
  hunkBlock: {
    flexGrow: 1,
  },
  hunkHeader: {
    color: colors.accent,
    backgroundColor: colors.bgCard,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeXs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  lineRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: 1,
    paddingHorizontal: spacing.sm,
  },
  lineContext: { backgroundColor: colors.bgSurface },
  lineTarget: { backgroundColor: colors.accent + '33' },
  lineSelected: {
    backgroundColor: colors.accent + '2E',
  },
  lineAdd: { backgroundColor: 'rgba(0, 255, 136, 0.10)' },
  lineDel: { backgroundColor: 'rgba(255, 68, 68, 0.12)' },
  lineMeta: { backgroundColor: colors.bgInput },
  lineNumber: {
    width: 34,
    color: colors.textMuted,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeXs,
    textAlign: 'right',
  },
  lineMarker: {
    width: 18,
    color: colors.textMuted,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeXs,
    textAlign: 'center',
  },
  lineText: {
    flex: 1,
    color: colors.textPrimary,
    fontFamily: 'Menlo',
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  emptyText: { color: colors.textMuted, padding: spacing.lg, fontSize: fonts.sizeSm },
  errorText: { color: colors.statusFail, padding: spacing.lg, fontSize: fonts.sizeSm },
  fullscreenContainer: {
    flex: 1,
    backgroundColor: colors.bgBase,
    paddingHorizontal: spacing.sm,
  },
  fullscreenHeader: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderBottomColor: colors.bgCard,
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
    marginHorizontal: -spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  fullscreenTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  fullscreenEyebrow: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  fullscreenTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '900',
    marginTop: spacing.xs,
  },
  fullscreenCloseButton: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  fullscreenCloseText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '900',
  },
});
