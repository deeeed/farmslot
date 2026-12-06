import { Pressable, ScrollView, Text, View } from 'react-native';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import {
  type ArtifactHttpHeaders,
  artifactUrl,
  type VisualArtifactPair,
} from '../../../lib/artifact-url';
import type { SlotWorkspaceRetroSummary } from '../../../lib/slot-workspace';
import { colors } from '../../../lib/theme';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { WorkspaceAction } from './SlotWorkspacePrimitives';

export interface SlotRetroFocusPanelProps {
  retro: SlotWorkspaceRetroSummary;
  runId: string;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onOpenDecision: () => void;
  onOpenEvidence: () => void;
  onOpenCompare: () => void;
  onOpenDiff: () => void;
  onOpenFamilyRetros: () => void;
  onOpenTerminal: () => void;
  onOpenRun: () => void;
  onOpenPR: () => void;
  familyRetrosAvailable: boolean;
  prNumber?: number | null;
}

function buildRetroVisualPair(
  retro: SlotWorkspaceRetroSummary,
  gatewayUrl: string,
  runId: string,
): VisualArtifactPair | null {
  if (!retro.primaryVisualPair) return null;
  return {
    before: {
      path: retro.primaryVisualPair.beforePath,
      purpose: 'screenshot-before',
      url: artifactUrl(gatewayUrl, runId, retro.primaryVisualPair.beforePath),
    },
    after: {
      path: retro.primaryVisualPair.afterPath,
      purpose: 'screenshot-after',
      url: artifactUrl(gatewayUrl, runId, retro.primaryVisualPair.afterPath),
    },
    stem: retro.primaryVisualPair.stem,
  };
}

export function SlotRetroFocusPanel({
  retro,
  runId,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenDecision,
  onOpenEvidence,
  onOpenCompare,
  onOpenDiff,
  onOpenFamilyRetros,
  onOpenTerminal,
  onOpenRun,
  onOpenPR,
  familyRetrosAvailable,
  prNumber,
}: SlotRetroFocusPanelProps) {
  const tone = retro.pending ? colors.statusWarn : colors.statusOk;
  const visualPair = buildRetroVisualPair(retro, gatewayUrl, runId);
  return (
    <View style={[styles.slotRetroFocusPanel, { borderColor: `${tone}66` }]}>
      <View style={styles.workspaceGateHeader}>
        <View style={styles.slotRetroFocusTitleBlock}>
          <View style={[styles.workspaceGateBadge, { backgroundColor: `${tone}22` }]}>
            <Text style={[styles.workspaceGateBadgeText, { color: tone }]}>Retro workspace</Text>
          </View>
          <Text style={styles.workspaceGateTitle} numberOfLines={1}>
            {retro.title}
          </Text>
        </View>
        <Pressable style={styles.workspaceGateOpenButton} onPress={onOpenDecision}>
          <Text style={[styles.workspaceGateOpenText, { color: tone }]}>Open retro</Text>
        </Pressable>
      </View>
      <Text style={styles.workspaceGateSummary} numberOfLines={3}>
        {retro.summary}
      </Text>
      {visualPair ? (
        <View style={styles.slotRetroVisualPreview}>
          <BeforeAfterPreview
            pair={visualPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={onOpenCompare}
            eyebrow={retro.pending ? 'Pending retro evidence' : 'Retro evidence'}
            title="Before → after signal"
            hint="Tap to compare"
            imageHeight={64}
          />
        </View>
      ) : null}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.workspaceActions}
      >
        <WorkspaceAction
          label="Status"
          value={retro.statusLabel}
          primary={retro.pending}
          onPress={onOpenDecision}
        />
        {retro.metrics.map((metric) => (
          <WorkspaceAction
            key={metric.label}
            label={metric.label}
            value={metric.value || '-'}
            onPress={onOpenDecision}
          />
        ))}
        <WorkspaceAction
          label="Evidence"
          value={String(retro.artifactPaths.length)}
          onPress={onOpenEvidence}
          disabled={retro.artifactPaths.length === 0}
        />
        <WorkspaceAction
          label="Before→After"
          value={retro.visualPairCount > 0 ? String(retro.visualPairCount) : '-'}
          onPress={onOpenCompare}
          disabled={!visualPair}
        />
        <WorkspaceAction label="Diff view" value="open" onPress={onOpenDiff} />
        <WorkspaceAction label="Terminal" value="live" onPress={onOpenTerminal} />
        <WorkspaceAction label="Run detail" value="open" onPress={onOpenRun} />
        <WorkspaceAction
          label="PR"
          value={prNumber ? `#${prNumber}` : '-'}
          onPress={onOpenPR}
          disabled={!prNumber}
        />
        <WorkspaceAction
          label="Family retros"
          value={familyRetrosAvailable ? 'open' : '-'}
          onPress={onOpenFamilyRetros}
          disabled={!familyRetrosAvailable}
        />
      </ScrollView>
    </View>
  );
}
