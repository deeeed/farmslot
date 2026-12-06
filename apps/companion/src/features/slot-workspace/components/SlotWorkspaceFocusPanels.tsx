import { Pressable, ScrollView, Text, View } from 'react-native';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import type { ArtifactHttpHeaders, VisualArtifactPair } from '../../../lib/artifact-url';
import type { SlotFamilyContextSummary } from '../../../lib/slot-family-context';
import { colors } from '../../../lib/theme';
import { shortId } from '../../workspace-shared/format';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { WorkspaceAction } from './SlotWorkspacePrimitives';

export interface SlotMissingGateFocusPanelProps {
  workspace: 'ready' | 'review' | 'retro';
  artifactCount: number;
  recipeCount: number | null;
  recipeAvailable?: boolean;
  diffValue: string;
  diffAvailable: boolean;
  visualPairCount: number;
  familySummary: SlotFamilyContextSummary | null;
  prNumber?: number | null;
  onOpenArtifacts: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenCompare: () => void;
  onOpenTerminal: () => void;
  onOpenRun: () => void;
  onOpenFamily: () => void;
  onOpenPR: () => void;
}

function missingGateCopy(workspace: 'ready' | 'review' | 'retro') {
  if (workspace === 'ready') {
    return {
      tone: colors.statusOk,
      badge: 'Ready focus',
      title: 'No ready gate yet',
      summary:
        'The run has not emitted a ready workspace gate yet. Use live evidence, recipe files, diff, or terminal context.',
    };
  }
  if (workspace === 'retro') {
    return {
      tone: colors.accent,
      badge: 'Retro focus',
      title: 'No retro yet',
      summary:
        'No run or family retrospective is available yet. Keep the current evidence, recipe, diff, and terminal context reachable.',
    };
  }
  return {
    tone: colors.statusWarn,
    badge: 'Review focus',
    title: 'No review gate yet',
    summary:
      'The run has not emitted a review workspace gate yet. Use the current artifacts and live terminal while it progresses.',
  };
}

export function SlotMissingGateFocusPanel({
  workspace,
  artifactCount,
  recipeCount,
  recipeAvailable,
  diffValue,
  diffAvailable,
  visualPairCount,
  familySummary,
  prNumber,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenDiff,
  onOpenCompare,
  onOpenTerminal,
  onOpenRun,
  onOpenFamily,
  onOpenPR,
}: SlotMissingGateFocusPanelProps) {
  const { tone, badge, title, summary } = missingGateCopy(workspace);
  return (
    <View style={[styles.slotMissingGateFocusPanel, { borderColor: `${tone}66` }]}>
      <View style={styles.workspaceGateHeader}>
        <View style={styles.slotRetroFocusTitleBlock}>
          <View style={[styles.workspaceGateBadge, { backgroundColor: `${tone}22` }]}>
            <Text style={[styles.workspaceGateBadgeText, { color: tone }]}>{badge}</Text>
          </View>
          <Text style={styles.workspaceGateTitle} numberOfLines={1}>
            {title}
          </Text>
        </View>
        <Pressable style={styles.workspaceGateOpenButton} onPress={onOpenTerminal}>
          <Text style={[styles.workspaceGateOpenText, { color: tone }]}>Open terminal</Text>
        </Pressable>
      </View>
      <Text style={styles.workspaceGateSummary} numberOfLines={2}>
        {summary}
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.workspaceActions}
      >
        <WorkspaceAction
          label="Evidence files"
          value={String(artifactCount)}
          primary={artifactCount > 0}
          onPress={onOpenArtifacts}
          disabled={artifactCount === 0}
        />
        <WorkspaceAction
          label="Recipe files"
          value={recipeCount === null ? 'loading' : recipeAvailable ? String(recipeCount) : '-'}
          onPress={onOpenRecipe}
          disabled={recipeAvailable === false}
        />
        <WorkspaceAction
          label="Diff view"
          value={diffAvailable ? diffValue : 'workspace'}
          onPress={onOpenDiff}
        />
        <WorkspaceAction
          label="Before→After"
          value={visualPairCount > 0 ? String(visualPairCount) : '-'}
          onPress={onOpenCompare}
          disabled={visualPairCount === 0}
        />
        <WorkspaceAction label="Terminal" value="live" onPress={onOpenTerminal} />
        <WorkspaceAction label="Run detail" value="open" onPress={onOpenRun} />
        <WorkspaceAction
          label="Family"
          value={familySummary ? shortId(familySummary.familyId) : '-'}
          onPress={onOpenFamily}
          disabled={!familySummary}
        />
        <WorkspaceAction
          label="PR"
          value={prNumber ? `#${prNumber}` : '-'}
          onPress={onOpenPR}
          disabled={!prNumber}
        />
      </ScrollView>
    </View>
  );
}

export interface SlotDiffFocusPanelProps {
  diffValue: string;
  diffAvailable: boolean;
  artifactCount: number;
  recipeCount: number | null;
  visualPairCount: number;
  onOpenDiff: () => void;
  onOpenArtifacts: () => void;
  onOpenRecipe: () => void;
  onOpenCompare: () => void;
  onOpenTerminal: () => void;
}

export function SlotDiffFocusPanel({
  diffValue,
  diffAvailable,
  artifactCount,
  recipeCount,
  visualPairCount,
  onOpenDiff,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenCompare,
  onOpenTerminal,
}: SlotDiffFocusPanelProps) {
  const tone = diffAvailable ? colors.statusOk : colors.statusWarn;
  return (
    <View style={[styles.slotDiffFocusPanel, { borderColor: `${tone}66` }]}>
      <View style={styles.workspaceGateHeader}>
        <View style={styles.slotRetroFocusTitleBlock}>
          <View style={[styles.workspaceGateBadge, { backgroundColor: `${tone}22` }]}>
            <Text style={[styles.workspaceGateBadgeText, { color: tone }]}>Diff workspace</Text>
          </View>
          <Text style={styles.workspaceGateTitle} numberOfLines={1}>
            {diffAvailable ? 'Run diff ready' : 'Live workspace diff'}
          </Text>
        </View>
        <Pressable style={styles.workspaceGateOpenButton} onPress={onOpenDiff}>
          <Text style={[styles.workspaceGateOpenText, { color: tone }]}>Open diff</Text>
        </Pressable>
      </View>
      <Text style={styles.workspaceGateSummary} numberOfLines={2}>
        {diffAvailable
          ? 'Review changed files, then jump to evidence, recipe artifacts, or the live terminal.'
          : 'No run diff artifact is available yet; open the slot workspace diff for current files.'}
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.workspaceActions}
      >
        <WorkspaceAction label="Diff view" value={diffValue} primary onPress={onOpenDiff} />
        <WorkspaceAction
          label="Evidence files"
          value={String(artifactCount)}
          onPress={onOpenArtifacts}
          disabled={artifactCount === 0}
        />
        <WorkspaceAction
          label="Before→After"
          value={String(visualPairCount)}
          onPress={onOpenCompare}
          disabled={visualPairCount === 0}
        />
        <WorkspaceAction
          label="Recipe files"
          value={recipeCount === null ? 'loading' : recipeCount > 0 ? String(recipeCount) : '-'}
          onPress={onOpenRecipe}
          disabled={recipeCount === 0}
        />
        <WorkspaceAction label="Terminal" value="live" onPress={onOpenTerminal} />
      </ScrollView>
    </View>
  );
}

export interface SlotCompareFocusPanelProps {
  pair: VisualArtifactPair | null;
  pairCount: number;
  pairIsRecipe: boolean;
  authHeaders: ArtifactHttpHeaders;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenCompare: () => void;
  onOpenArtifacts: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenTerminal: () => void;
}

export function SlotCompareFocusPanel({
  pair,
  pairCount,
  pairIsRecipe,
  authHeaders,
  onOpenArtifact,
  onOpenCompare,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenDiff,
  onOpenTerminal,
}: SlotCompareFocusPanelProps) {
  return (
    <View style={styles.slotCompareFocusPanel}>
      <View style={styles.workspaceGateHeader}>
        <View style={styles.slotRetroFocusTitleBlock}>
          <View style={[styles.workspaceGateBadge, { backgroundColor: `${colors.accent}22` }]}>
            <Text style={[styles.workspaceGateBadgeText, { color: colors.accent }]}>
              Compare focus
            </Text>
          </View>
          <Text style={styles.workspaceGateTitle} numberOfLines={1}>
            Before → after evidence
          </Text>
        </View>
        <Pressable
          style={[styles.workspaceGateOpenButton, !pair && styles.workspaceActionButtonDisabled]}
          onPress={onOpenCompare}
          disabled={!pair}
        >
          <Text style={[styles.workspaceGateOpenText, { color: colors.accent }]}>Open compare</Text>
        </Pressable>
      </View>
      <Text style={styles.workspaceGateSummary} numberOfLines={2}>
        {pair
          ? pairIsRecipe
            ? 'Recipe evidence provides the clearest visual delta for this slot.'
            : 'Run evidence provides the clearest visual delta for this slot.'
          : 'No before → after pair is available yet. Inspect evidence, recipe files, or the diff.'}
      </Text>
      {pair ? (
        <BeforeAfterPreview
          pair={pair}
          authHeaders={authHeaders}
          onOpenArtifact={onOpenArtifact}
          eyebrow={pairIsRecipe ? 'Recipe evidence' : 'Run evidence'}
          title={pairIsRecipe ? 'Recipe before → after' : 'Run before → after'}
          hint={`${pairCount} pair${pairCount === 1 ? '' : 's'}`}
          imageHeight={92}
        />
      ) : null}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.workspaceActions}
      >
        <WorkspaceAction
          label="Before→After"
          value={pair ? `${pairCount} pair${pairCount === 1 ? '' : 's'}` : '-'}
          primary={Boolean(pair)}
          onPress={onOpenCompare}
          disabled={!pair}
        />
        <WorkspaceAction label="Evidence files" value="review" onPress={onOpenArtifacts} />
        <WorkspaceAction label="Recipe files" value="context" onPress={onOpenRecipe} />
        <WorkspaceAction label="Diff view" value="open" onPress={onOpenDiff} />
        <WorkspaceAction label="Terminal" value="live" onPress={onOpenTerminal} />
      </ScrollView>
    </View>
  );
}

export interface SlotTerminalFocusPanelProps {
  diffValue: string;
  artifactCount: number;
  recipeCount: number | null;
  visualPairCount: number;
  onOpenTerminal: () => void;
  onOpenDiff: () => void;
  onOpenArtifacts: () => void;
  onOpenRecipe: () => void;
  onOpenCompare: () => void;
  onOpenRun: () => void;
}

export function SlotTerminalFocusPanel({
  diffValue,
  artifactCount,
  recipeCount,
  visualPairCount,
  onOpenTerminal,
  onOpenDiff,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenCompare,
  onOpenRun,
}: SlotTerminalFocusPanelProps) {
  return (
    <View style={styles.slotTerminalFocusPanel}>
      <View style={styles.workspaceGateHeader}>
        <View style={styles.slotRetroFocusTitleBlock}>
          <View
            style={[styles.workspaceGateBadge, { backgroundColor: `${colors.lifecycleWorking}22` }]}
          >
            <Text style={[styles.workspaceGateBadgeText, { color: colors.lifecycleWorking }]}>
              Terminal context
            </Text>
          </View>
          <Text style={styles.workspaceGateTitle} numberOfLines={1}>
            Live slot terminal
          </Text>
        </View>
        <Pressable style={styles.workspaceGateOpenButton} onPress={onOpenTerminal}>
          <Text style={[styles.workspaceGateOpenText, { color: colors.lifecycleWorking }]}>
            Open terminal
          </Text>
        </Pressable>
      </View>
      <Text style={styles.workspaceGateSummary} numberOfLines={2}>
        Jump back to the live terminal or inspect the evidence, recipe, and diff context behind this
        slot.
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.workspaceActions}
      >
        <WorkspaceAction label="Terminal" value="live" primary onPress={onOpenTerminal} />
        <WorkspaceAction label="Diff view" value={diffValue} onPress={onOpenDiff} />
        <WorkspaceAction
          label="Evidence files"
          value={String(artifactCount)}
          onPress={onOpenArtifacts}
          disabled={artifactCount === 0}
        />
        <WorkspaceAction
          label="Recipe files"
          value={recipeCount === null ? 'loading' : recipeCount > 0 ? String(recipeCount) : '-'}
          onPress={onOpenRecipe}
          disabled={recipeCount === 0}
        />
        <WorkspaceAction
          label="Before→After"
          value={String(visualPairCount)}
          onPress={onOpenCompare}
          disabled={visualPairCount === 0}
        />
        <WorkspaceAction label="Run detail" value="open" onPress={onOpenRun} />
      </ScrollView>
    </View>
  );
}
