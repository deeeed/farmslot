import { Pressable, ScrollView, Text, View } from 'react-native';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import {
  type ArtifactHttpHeaders,
  type ArtifactManifestEntry,
  artifactUrlForEntry,
  groupVisualArtifactPairs,
  type VisualArtifactPair,
} from '../../../lib/artifact-url';
import {
  isActionableWorkspaceDiffValue,
  selectSlotGatePreviewArtifacts,
  type SlotCompareTarget,
  type SlotWorkspaceGateSummary,
  workspaceGateDiffMetricValue,
} from '../../../lib/slot-workspace';
import { colors } from '../../../lib/theme';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { ArtifactPreviewTile, WorkspaceAction, WorkspaceMetric } from './SlotWorkspacePrimitives';

export interface WorkspaceGateCardProps {
  gate: SlotWorkspaceGateSummary;
  runId: string;
  artifactManifest: ArtifactManifestEntry[];
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  compareTarget: SlotCompareTarget | null;
  compareFallbackPair: VisualArtifactPair | null;
  compareFallbackPairIsRecipe: boolean;
  runDiffValue: string;
  runDiffAvailable: boolean;
  onOpenDecision: () => void;
  onOpenAllArtifacts: (artifactPath?: string) => void;
  onOpenArtifacts: (artifactPath?: string) => void;
  onOpenCompareTarget: () => void;
  onOpenCompareFallbackArtifact: (artifactPath: string) => void;
  onOpenDiff: () => void;
  onOpenRecipe: () => void;
  onOpenTerminal: () => void;
}

function deriveWorkspaceGateViewState({
  gate,
  runId,
  artifactManifest,
  gatewayUrl,
  compareTarget,
  compareFallbackPair,
  runDiffValue,
  runDiffAvailable,
}: Pick<
  WorkspaceGateCardProps,
  | 'gate'
  | 'runId'
  | 'artifactManifest'
  | 'gatewayUrl'
  | 'compareTarget'
  | 'compareFallbackPair'
  | 'runDiffValue'
  | 'runDiffAvailable'
>) {
  const toneColor =
    gate.tone === 'ready'
      ? colors.statusOk
      : gate.tone === 'warning'
        ? colors.statusFail
        : colors.statusWarn;
  const previewArtifacts = selectSlotGatePreviewArtifacts(gate, artifactManifest, 6);
  const gateArtifacts = selectSlotGatePreviewArtifacts(
    gate,
    artifactManifest,
    gate.artifactPaths.length,
  );
  const visualPairSummary = groupVisualArtifactPairs(gateArtifacts, (artifact) =>
    artifactUrlForEntry(gatewayUrl, runId, artifact),
  );
  const primaryVisualPair = visualPairSummary.pairs[0] ?? null;
  const fallbackVisualPair = primaryVisualPair ? null : compareFallbackPair;
  const comparePairCount =
    visualPairSummary.pairs.length > 0
      ? visualPairSummary.pairs.length
      : (compareTarget?.pairCount ?? 0);
  const gateDiffValue = workspaceGateDiffMetricValue(gate);
  const gateDiffAvailable = isActionableWorkspaceDiffValue(gateDiffValue);
  const displayDiffValue = gateDiffValue ?? (runDiffAvailable ? runDiffValue : null);
  const displayDiffAvailable = gateDiffAvailable || runDiffAvailable;
  return {
    toneColor,
    previewArtifacts,
    primaryVisualPair,
    fallbackVisualPair,
    comparePairCount,
    displayDiffValue,
    displayDiffAvailable,
  };
}

function WorkspaceGateActionRail({
  gate,
  primaryVisualPair,
  compareTarget,
  comparePairCount,
  displayDiffValue,
  displayDiffAvailable,
  onOpenDecision,
  onOpenPrimaryEvidence,
  onOpenCompareEvidence,
  onOpenDiff,
  onOpenRecipe,
  onOpenTerminal,
}: {
  gate: SlotWorkspaceGateSummary;
  primaryVisualPair: VisualArtifactPair | null;
  compareTarget: SlotCompareTarget | null;
  comparePairCount: number;
  displayDiffValue: string | null;
  displayDiffAvailable: boolean;
  onOpenDecision: () => void;
  onOpenPrimaryEvidence: () => void;
  onOpenCompareEvidence: () => void;
  onOpenDiff: () => void;
  onOpenRecipe: () => void;
  onOpenTerminal: () => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.workspaceActions}
    >
      <WorkspaceAction
        label="Open gate"
        value={gate.resolved ? 'resolved' : 'pending'}
        primary
        onPress={onOpenDecision}
      />
      <WorkspaceAction
        label="Evidence files"
        value={String(gate.artifactPaths.length)}
        onPress={onOpenPrimaryEvidence}
        disabled={gate.artifactPaths.length === 0}
      />
      <WorkspaceAction
        label={primaryVisualPair || !compareTarget ? 'Before→After' : 'Recipe compare'}
        value={String(comparePairCount)}
        onPress={onOpenCompareEvidence}
        disabled={comparePairCount === 0}
      />
      <WorkspaceAction
        label="Diff view"
        value={displayDiffValue ?? '-'}
        onPress={onOpenDiff}
        disabled={!displayDiffAvailable}
      />
      <WorkspaceAction label="Recipe files" value="context" onPress={onOpenRecipe} />
      <WorkspaceAction label="Terminal" value="live" onPress={onOpenTerminal} />
    </ScrollView>
  );
}

function WorkspaceGateEvidenceChips({
  artifactPaths,
  onOpenArtifacts,
  onOpenAllArtifacts,
}: {
  artifactPaths: string[];
  onOpenArtifacts: (artifactPath?: string) => void;
  onOpenAllArtifacts: (artifactPath?: string) => void;
}) {
  if (artifactPaths.length === 0) return null;
  return (
    <View style={styles.workspaceGateEvidenceList}>
      {artifactPaths.slice(0, 4).map((artifactPath) => (
        <Pressable
          key={artifactPath}
          style={styles.workspaceGateEvidenceChip}
          onPress={() => onOpenArtifacts(artifactPath)}
        >
          <Text style={styles.workspaceGateEvidenceChipText} numberOfLines={1}>
            {artifactPath.split('/').pop() ?? artifactPath}
          </Text>
        </Pressable>
      ))}
      {artifactPaths.length > 4 ? (
        <Pressable style={styles.workspaceGateEvidenceChip} onPress={() => onOpenAllArtifacts()}>
          <Text style={styles.workspaceGateEvidenceChipText}>+{artifactPaths.length - 4} more</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function WorkspaceGateVisualSection({
  gateLabel,
  runId,
  gatewayUrl,
  artifactAuthHeaders,
  primaryVisualPair,
  fallbackVisualPair,
  compareFallbackPairIsRecipe,
  previewArtifacts,
  onOpenArtifacts,
  onOpenCompareFallbackArtifact,
}: {
  gateLabel: string;
  runId: string;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  primaryVisualPair: VisualArtifactPair | null;
  fallbackVisualPair: VisualArtifactPair | null;
  compareFallbackPairIsRecipe: boolean;
  previewArtifacts: ArtifactManifestEntry[];
  onOpenArtifacts: (artifactPath?: string) => void;
  onOpenCompareFallbackArtifact: (artifactPath: string) => void;
}) {
  return (
    <>
      {primaryVisualPair ? (
        <BeforeAfterPreview
          pair={primaryVisualPair}
          authHeaders={artifactAuthHeaders}
          onOpenArtifact={onOpenArtifacts}
          title={`${gateLabel} difference`}
          hint="Tap to inspect"
          imageHeight={70}
        />
      ) : null}
      {fallbackVisualPair ? (
        <BeforeAfterPreview
          pair={fallbackVisualPair}
          authHeaders={artifactAuthHeaders}
          onOpenArtifact={onOpenCompareFallbackArtifact}
          eyebrow={compareFallbackPairIsRecipe ? 'Recipe compare' : 'Run compare'}
          title={
            compareFallbackPairIsRecipe
              ? 'Recipe before → after fallback'
              : 'Run before → after fallback'
          }
          hint="Gate has no visual pair"
          imageHeight={70}
        />
      ) : null}
      {previewArtifacts.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.workspaceGatePreviewStrip}
        >
          {previewArtifacts.map((artifact) => (
            <ArtifactPreviewTile
              key={artifact.path}
              artifact={artifact}
              runId={runId}
              gatewayUrl={gatewayUrl}
              artifactAuthHeaders={artifactAuthHeaders}
              onPress={() => onOpenArtifacts(artifact.path)}
            />
          ))}
        </ScrollView>
      ) : null}
    </>
  );
}

export function WorkspaceGateCard(props: WorkspaceGateCardProps) {
  const {
    gate,
    runId,
    gatewayUrl,
    artifactAuthHeaders,
    compareTarget,
    compareFallbackPairIsRecipe,
    onOpenDecision,
    onOpenAllArtifacts,
    onOpenArtifacts,
    onOpenCompareTarget,
    onOpenCompareFallbackArtifact,
    onOpenDiff,
    onOpenRecipe,
    onOpenTerminal,
  } = props;
  const view = deriveWorkspaceGateViewState(props);
  const openCompareEvidence = () => {
    if (view.primaryVisualPair) {
      onOpenArtifacts(view.primaryVisualPair.after.path);
      return;
    }
    if (compareTarget) onOpenCompareTarget();
  };
  const openPrimaryEvidence = () => onOpenAllArtifacts(gate.primaryArtifactPath ?? undefined);
  return (
    <View style={[styles.workspaceGateCard, { borderColor: `${view.toneColor}66` }]}>
      <View style={styles.workspaceGateHeader}>
        <View style={[styles.workspaceGateBadge, { backgroundColor: `${view.toneColor}20` }]}>
          <Text style={[styles.workspaceGateBadgeText, { color: view.toneColor }]}>
            {gate.label}
          </Text>
        </View>
        <View style={styles.workspaceGateStatusWrap}>
          <Text style={styles.workspaceGateStatus}>{gate.resolved ? 'resolved' : 'pending'}</Text>
          {gate.artifactPaths.length > 0 ? (
            <Pressable style={styles.workspaceGateOpenButton} onPress={openPrimaryEvidence}>
              <Text style={[styles.workspaceGateOpenText, { color: view.toneColor }]}>
                Evidence
              </Text>
            </Pressable>
          ) : null}
          <Pressable style={styles.workspaceGateOpenButton} onPress={onOpenDecision}>
            <Text style={[styles.workspaceGateOpenText, { color: view.toneColor }]}>Open gate</Text>
          </Pressable>
        </View>
      </View>
      <Text style={styles.workspaceGateTitle} numberOfLines={1}>
        {gate.title}
      </Text>
      {gate.primaryArtifactPath ? (
        <Text style={styles.workspaceGateEvidence} numberOfLines={1}>
          Evidence: {gate.primaryArtifactPath}
          {gate.artifactPaths.length > 1 ? ` +${gate.artifactPaths.length - 1}` : ''}
        </Text>
      ) : null}
      <WorkspaceGateActionRail
        gate={gate}
        primaryVisualPair={view.primaryVisualPair}
        compareTarget={compareTarget}
        comparePairCount={view.comparePairCount}
        displayDiffValue={view.displayDiffValue}
        displayDiffAvailable={view.displayDiffAvailable}
        onOpenDecision={onOpenDecision}
        onOpenPrimaryEvidence={openPrimaryEvidence}
        onOpenCompareEvidence={openCompareEvidence}
        onOpenDiff={onOpenDiff}
        onOpenRecipe={onOpenRecipe}
        onOpenTerminal={onOpenTerminal}
      />
      <WorkspaceGateEvidenceChips
        artifactPaths={gate.artifactPaths}
        onOpenArtifacts={onOpenArtifacts}
        onOpenAllArtifacts={onOpenAllArtifacts}
      />
      <WorkspaceGateVisualSection
        gateLabel={gate.label}
        runId={runId}
        gatewayUrl={gatewayUrl}
        artifactAuthHeaders={artifactAuthHeaders}
        primaryVisualPair={view.primaryVisualPair}
        fallbackVisualPair={view.fallbackVisualPair}
        compareFallbackPairIsRecipe={compareFallbackPairIsRecipe}
        previewArtifacts={view.previewArtifacts}
        onOpenArtifacts={onOpenArtifacts}
        onOpenCompareFallbackArtifact={onOpenCompareFallbackArtifact}
      />
      <Text style={styles.workspaceGateSummary} numberOfLines={2}>
        {gate.summary}
      </Text>
      <View style={styles.workspaceMetricRow}>
        {gate.metrics.map((metric) => (
          <WorkspaceMetric
            key={metric.label}
            label={metric.label}
            value={metric.value}
            onPress={workspaceGateMetricAction(
              metric.label,
              openPrimaryEvidence,
              view.comparePairCount > 0 ? openCompareEvidence : undefined,
              view.displayDiffAvailable ? onOpenDiff : undefined,
            )}
          />
        ))}
      </View>
    </View>
  );
}

export function workspaceGateMetricAction(
  label: string,
  onOpenAllArtifacts: () => void,
  onOpenCompare?: () => void,
  onOpenDiff?: () => void,
): (() => void) | undefined {
  const normalized = label.trim().toLowerCase();
  if (normalized === 'evidence') return onOpenAllArtifacts;
  if (normalized === 'diff') return onOpenDiff;
  if (normalized === 'before→after' || normalized === 'before/after') return onOpenCompare;
  return undefined;
}
