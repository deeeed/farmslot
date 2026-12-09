import React, { useCallback, useMemo } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';

import { type DiffFileEntry, type DiffLine } from '../lib/diff';
import { triggerSelectionHaptic } from '../lib/haptics';
import { colors, fonts, radii, spacing, tabularNums } from '../lib/theme';

import {
  buildDiffLineSelection,
  type DiffLineSelection,
  formatDiffLineRef,
} from './mobile-diff-review-model';

type DiffViewRow =
  | { kind: 'hunk'; key: string; header: string }
  | {
      kind: 'line';
      key: string;
      line: DiffLine;
      selection: DiffLineSelection | null;
      selectionKey: string | null;
    };

function selectionIdentity(selection: DiffLineSelection | null | undefined): string | null {
  if (!selection) return null;
  return `${selection.path}\0${selection.side}\0${selection.lineNumber}\0${selection.content}`;
}

export interface DiffFileViewProps {
  file: DiffFileEntry;
  viewMode: 'unified' | 'compact';
  fullHeight: boolean;
  selectedLine?: DiffLineSelection | null;
  copyStatus?: { ref: string; state: 'copied' | 'failed' } | null;
  onSelectLine?: (selection: DiffLineSelection) => void;
  onClearSelectedLine?: () => void;
  onCopySelectedLine?: (selection: DiffLineSelection) => void;
  onSteerLine?: (selection: DiffLineSelection) => void;
}

export function DiffFileView({
  file,
  viewMode,
  fullHeight,
  selectedLine,
  copyStatus,
  onSelectLine,
  onClearSelectedLine,
  onCopySelectedLine,
  onSteerLine,
}: DiffFileViewProps) {
  const { width } = useWindowDimensions();
  const { rows, longestLineLength } = useMemo(() => {
    const flattened: DiffViewRow[] = [];
    let maxLen = 0;
    for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex += 1) {
      const hunk = file.hunks[hunkIndex]!;
      if (hunk.header.length > maxLen) maxLen = hunk.header.length;
      flattened.push({ kind: 'hunk', key: `h-${hunkIndex}-${hunk.header}`, header: hunk.header });
      for (let lineIndex = 0; lineIndex < hunk.lines.length; lineIndex += 1) {
        const line = hunk.lines[lineIndex]!;
        if (viewMode !== 'unified' && line.type === 'context') continue;
        const len =
          line.text.length + (line.oldLine === null ? 0 : String(line.oldLine).length) + 6;
        if (len > maxLen) maxLen = len;
        const selection = onSelectLine ? buildDiffLineSelection(file.path, line) : null;
        flattened.push({
          kind: 'line',
          key: `l-${hunkIndex}-${lineIndex}`,
          line,
          selection,
          selectionKey: selectionIdentity(selection),
        });
      }
    }
    return { rows: flattened, longestLineLength: maxLen };
  }, [file.hunks, file.path, onSelectLine, viewMode]);

  const codeMinWidth = Math.max(width - spacing.lg * 2, longestLineLength * 7.2 + 104);
  const selectedKey = useMemo(() => selectionIdentity(selectedLine), [selectedLine]);
  const selectedLineRef = selectedLine ? formatDiffLineRef(selectedLine) : null;
  const copyFeedback =
    selectedLineRef && copyStatus?.ref === selectedLineRef ? copyStatus.state : null;

  const renderDiffRow = useCallback(
    ({ item }: { item: DiffViewRow }) => {
      if (item.kind === 'hunk') {
        return <Text style={styles.hunkHeader}>{item.header}</Text>;
      }
      return (
        <DiffLineRow
          line={item.line}
          selection={item.selection}
          selected={Boolean(selectedKey && item.selectionKey === selectedKey)}
          onSelectLine={onSelectLine}
        />
      );
    },
    [onSelectLine, selectedKey],
  );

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
        <DiffLineActionBar
          selectedLine={selectedLine}
          selectedLineRef={selectedLineRef}
          copyFeedback={copyFeedback}
          onCopySelectedLine={onCopySelectedLine}
          onSteerLine={onSteerLine}
          onClearSelectedLine={onClearSelectedLine}
        />
      ) : null}

      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator
        style={[styles.codeHorizontalScroll, fullHeight && styles.codeScrollFull]}
        contentContainerStyle={[styles.codeHorizontalContent, { minWidth: codeMinWidth }]}
      >
        <FlatList
          data={rows}
          extraData={selectedKey}
          keyExtractor={diffRowKey}
          renderItem={renderDiffRow}
          nestedScrollEnabled
          initialNumToRender={36}
          maxToRenderPerBatch={24}
          windowSize={9}
          removeClippedSubviews={Platform.OS === 'android'}
          style={[
            styles.codeScroll,
            fullHeight && styles.codeScrollFull,
            { minWidth: codeMinWidth },
          ]}
        />
      </ScrollView>
    </View>
  );
}

function diffRowKey(row: DiffViewRow): string {
  return row.key;
}

function DiffLineActionBar({
  selectedLine,
  selectedLineRef,
  copyFeedback,
  onCopySelectedLine,
  onSteerLine,
  onClearSelectedLine,
}: {
  selectedLine: DiffLineSelection;
  selectedLineRef: string;
  copyFeedback: 'copied' | 'failed' | null;
  onCopySelectedLine?: (selection: DiffLineSelection) => void;
  onSteerLine?: (selection: DiffLineSelection) => void;
  onClearSelectedLine?: () => void;
}) {
  return (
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
  );
}

export const DiffLineRow = React.memo(function DiffLineRow({
  line,
  target = false,
  selected = false,
  selection,
  onSelectLine,
}: {
  line: DiffLine;
  target?: boolean;
  selected?: boolean;
  selection?: DiffLineSelection | null;
  onSelectLine?: (selection: DiffLineSelection) => void;
}) {
  const handlePress = useCallback(() => {
    if (selection && onSelectLine) onSelectLine(selection);
  }, [onSelectLine, selection]);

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

  if (selection && onSelectLine) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={handlePress}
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
});

const styles = StyleSheet.create({
  filePanel: { backgroundColor: colors.bgSurface },
  filePanelFull: { flex: 1 },
  selectedFileHeader: {
    borderBottomColor: colors.bgCard,
    borderBottomWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  selectedTitleBlock: { flex: 1, minWidth: 0 },
  selectedPath: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '800' },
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
  selectedDeltaAdd: { backgroundColor: 'rgba(0, 255, 136, 0.14)', color: colors.statusOk },
  selectedDeltaDel: { backgroundColor: 'rgba(255, 68, 68, 0.16)', color: colors.statusFail },
  selectedDeltaMeta: { color: colors.textMuted, fontSize: fonts.sizeXs, fontWeight: '800' },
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
  lineActionCopy: { flex: 1, minWidth: 0 },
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
  lineActionButtons: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs + 2 },
  lineCopyButton: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderStrong,
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  lineCopyText: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '800' },
  lineSteerButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  lineSteerText: { color: '#fff', fontSize: fonts.sizeXs, fontWeight: '900' },
  lineClearButton: { alignItems: 'center', height: 24, justifyContent: 'center', width: 24 },
  lineClearText: { color: colors.textMuted, fontSize: fonts.sizeMd, fontWeight: '800' },
  codeHorizontalScroll: { maxHeight: 420 },
  codeHorizontalContent: { flexGrow: 1 },
  codeScroll: { flexGrow: 1, maxHeight: 420 },
  codeScrollFull: { flex: 1, maxHeight: undefined },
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
  lineSelected: { backgroundColor: colors.accent + '2E' },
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
});
