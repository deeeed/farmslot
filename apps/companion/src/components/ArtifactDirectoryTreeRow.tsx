import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  artifactTreeFileTypeBadge,
  artifactTreeNodeKey,
  type ArtifactTreeRow,
  highlightArtifactMatchSegments,
} from '@farmslot/protocol/artifact-tree';

import { artifactTreeTypeIcon } from '../lib/artifact-directory-browser-model';
import { type ArtifactManifestEntry, formatBytes } from '../lib/artifact-url';
import { colors, fonts, radii, spacing, tabularNums } from '../lib/theme';

const DEPTH_INDENT_PX = 14;
const MAX_VISUAL_DEPTH = 6;

function HighlightedText({ text, query, style }: { text: string; query: string; style: object }) {
  const segments = highlightArtifactMatchSegments(text, query);
  if (segments.length === 1 && !segments[0]?.match) {
    return (
      <Text numberOfLines={1} style={style}>
        {text}
      </Text>
    );
  }
  return (
    <Text numberOfLines={1} style={style}>
      {segments.map((segment, idx) =>
        segment.match ? (
          <Text key={idx} style={styles.highlightMatch}>
            {segment.text}
          </Text>
        ) : (
          segment.text
        ),
      )}
    </Text>
  );
}

export function ArtifactDirectoryTreeRow({
  row,
  query,
  selected = false,
  testIDPrefix = 'companion-artifact-tree',
  onToggle,
  onOpenFile,
  onAnnotateImage,
}: {
  row: ArtifactTreeRow<ArtifactManifestEntry>;
  query: string;
  selected?: boolean;
  testIDPrefix?: string;
  onToggle: (key: string, open: boolean) => void;
  onOpenFile: (artifact: ArtifactManifestEntry) => void;
  onAnnotateImage?: (artifact: ArtifactManifestEntry) => void;
}) {
  const { node, depth, open } = row;
  const key = artifactTreeNodeKey(node);
  const clampedDepth = Math.min(depth, MAX_VISUAL_DEPTH);
  const indentStyle = { paddingLeft: spacing.sm + clampedDepth * DEPTH_INDENT_PX };

  if (node.kind === 'folder' || node.kind === 'attempts') {
    const isFolder = node.kind === 'folder';
    const countLabel = isFolder ? String(node.fileCount) : `${node.files.length} attempts`;
    return (
      <Pressable
        testID={`${testIDPrefix}-node-${key}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        style={({ pressed }) => [styles.folderRow, indentStyle, pressed && styles.rowPressed]}
        onPress={() => onToggle(key, open)}
      >
        {clampedDepth > 0 ? <View style={styles.depthGuide} /> : null}
        <Ionicons
          name={open ? 'chevron-down' : 'chevron-forward'}
          size={14}
          color={colors.textMuted}
        />
        <Ionicons
          name={isFolder ? (open ? 'folder-open-outline' : 'folder-outline') : 'layers-outline'}
          size={15}
          color={isFolder ? colors.statusWarn : colors.accent}
        />
        <View style={styles.nameBlock}>
          <HighlightedText
            text={isFolder ? `${node.name}/` : node.name}
            query={query}
            style={styles.folderName}
          />
        </View>
        <View style={styles.folderCountPill}>
          <Text style={[styles.folderCountText, tabularNums]}>{countLabel}</Text>
        </View>
      </Pressable>
    );
  }

  const { artifact, type } = node;
  const icon = artifactTreeTypeIcon(type);
  const badge = artifactTreeFileTypeBadge(type);
  const subtitleParts: string[] = [];
  if (artifact.label?.trim() && artifact.label.trim() !== node.name) {
    subtitleParts.push(artifact.label.trim());
  }
  if (artifact.purpose && artifact.purpose !== 'other') {
    subtitleParts.push(artifact.purpose);
  }
  if (artifact.sizeBytes != null) {
    subtitleParts.push(formatBytes(artifact.sizeBytes));
  }

  return (
    <View style={[styles.fileRow, indentStyle, selected && styles.fileRowSelected]}>
      {clampedDepth > 0 ? <View style={styles.depthGuide} /> : null}
      <Pressable
        testID={`${testIDPrefix}-file-${artifact.path}`}
        accessibilityRole="button"
        style={({ pressed }) => [styles.fileMain, pressed && styles.rowPressed]}
        onPress={() => onOpenFile(artifact)}
      >
        <Ionicons name={icon.name} size={15} color={icon.color} />
        <View style={styles.nameBlock}>
          <HighlightedText text={node.name} query={query} style={styles.fileName} />
          {subtitleParts.length > 0 ? (
            <Text numberOfLines={1} style={styles.fileMeta}>
              {subtitleParts.join(' · ')}
            </Text>
          ) : null}
        </View>
        <View style={styles.typeBadge}>
          <Text style={[styles.typeBadgeText, { color: icon.color }]}>{badge}</Text>
        </View>
      </Pressable>
      {type === 'image' && onAnnotateImage ? (
        <Pressable
          testID={`${testIDPrefix}-file-annotate-${artifact.path}`}
          accessibilityRole="button"
          style={styles.annotatePill}
          onPress={() => onAnnotateImage(artifact)}
        >
          <Text style={styles.annotatePillText}>Annotate</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  folderRow: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm + 2,
    marginBottom: spacing.xs + 2,
    minHeight: 40,
    paddingRight: spacing.md,
    paddingVertical: spacing.sm,
  },
  fileRow: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    marginBottom: spacing.xs + 2,
    minHeight: 44,
    paddingRight: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  fileRowSelected: {
    backgroundColor: colors.accent + '1E',
    borderColor: colors.accent + '88',
  },
  fileMain: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm + 2,
    minWidth: 0,
    paddingVertical: spacing.xs,
  },
  rowPressed: {
    opacity: 0.78,
  },
  depthGuide: {
    backgroundColor: colors.borderStrong,
    height: '72%',
    marginRight: 2,
    width: 1.5,
  },
  nameBlock: {
    flex: 1,
    minWidth: 0,
  },
  folderName: {
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  folderCountPill: {
    backgroundColor: colors.bgInput,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 2,
  },
  folderCountText: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  fileName: {
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  fileMeta: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginTop: 2,
  },
  highlightMatch: {
    backgroundColor: colors.accent + '44',
    color: colors.textPrimary,
    fontWeight: '800',
  },
  typeBadge: {
    backgroundColor: colors.bgInput,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  typeBadgeText: {
    fontFamily: fonts.mono,
    fontSize: 9,
    fontWeight: '800',
  },
  annotatePill: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 1,
  },
  annotatePillText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
});
