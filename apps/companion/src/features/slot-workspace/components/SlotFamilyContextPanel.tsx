import { Pressable, ScrollView, Text, View } from 'react-native';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { type ArtifactHttpHeaders, artifactUrl } from '../../../lib/artifact-url';
import type { SlotFamilyContextSummary } from '../../../lib/slot-family-context';
import { colors } from '../../../lib/theme';
import { relativeTime } from '../../workspace-shared/format';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

export interface SlotFamilyContextPanelProps {
  title?: string;
  summary: SlotFamilyContextSummary;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onOpenFamily: () => void;
  onOpenFamilyEvidence: (runId?: string) => void;
  onOpenFamilyCompare: (runId?: string) => void;
  onOpenFamilyLedger: (runId?: string) => void;
  onOpenFamilyRetros: () => void;
  onOpenRecipe: () => void;
  onOpenTerminal: () => void;
  onOpenDecision: (decisionId: string, runId?: string, decisionKind?: string) => void;
}

type FamilyRetrospectiveSignal = SlotFamilyContextSummary['retrospectiveSignals'][number];

function FamilyContextMetricRail({
  summary,
  onOpenFamily,
  onOpenFamilyEvidence,
  onOpenFamilyCompare,
  onOpenFamilyLedger,
  onOpenFamilyRetros,
  onOpenRecipe,
  onOpenTerminal,
}: Pick<
  SlotFamilyContextPanelProps,
  | 'summary'
  | 'onOpenFamily'
  | 'onOpenFamilyEvidence'
  | 'onOpenFamilyCompare'
  | 'onOpenFamilyLedger'
  | 'onOpenFamilyRetros'
  | 'onOpenRecipe'
  | 'onOpenTerminal'
>) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.familyContextRail}
    >
      <FamilyContextMetric
        label="Runs"
        value={`${summary.runs} (${summary.activeRuns} active)`}
        onPress={onOpenFamily}
      />
      <FamilyContextMetric
        label="Evidence files"
        value={String(summary.evidence)}
        onPress={() => onOpenFamilyEvidence()}
        disabled={summary.evidence === 0}
      />
      <FamilyContextMetric
        label="Before→After"
        value={summary.visualPairLabel}
        onPress={() => onOpenFamilyCompare()}
        disabled={summary.visualPairs === 0}
      />
      <FamilyContextMetric
        label="Diff view"
        value={summary.diffLabel}
        onPress={() => onOpenFamilyLedger()}
        disabled={summary.diffLabel === 'no diff'}
      />
      <FamilyContextMetric
        label="Recipe files"
        value={summary.recipeQualityLabel}
        onPress={onOpenRecipe}
      />
      <FamilyContextMetric
        label="Retro gates"
        value={`${summary.pendingRetrospectives} pending / ${summary.retrospectives}`}
        onPress={onOpenFamilyRetros}
        disabled={summary.retrospectives === 0}
      />
      <FamilyContextMetric label="Terminal" value="live" onPress={onOpenTerminal} />
      {summary.ledgerLabel ? (
        <FamilyContextMetric
          label="Change ledger"
          value={summary.ledgerLabel}
          onPress={() => onOpenFamilyLedger()}
        />
      ) : null}
    </ScrollView>
  );
}

function FamilyRetroSignalCard({
  retro,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenDecision,
  onOpenFamilyEvidence,
  onOpenFamilyCompare,
  onOpenFamilyLedger,
}: {
  retro: FamilyRetrospectiveSignal;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onOpenDecision: (decisionId: string, runId?: string, decisionKind?: string) => void;
  onOpenFamilyEvidence: (runId?: string) => void;
  onOpenFamilyCompare: (runId?: string) => void;
  onOpenFamilyLedger: (runId?: string) => void;
}) {
  const tone = retro.pending ? colors.statusWarn : colors.statusOk;
  const visualPair = retro.primaryVisualPair
    ? {
        before: {
          path: retro.primaryVisualPair.beforePath,
          purpose: 'screenshot-before',
          url: artifactUrl(gatewayUrl, retro.runId, retro.primaryVisualPair.beforePath),
        },
        after: {
          path: retro.primaryVisualPair.afterPath,
          purpose: 'screenshot-after',
          url: artifactUrl(gatewayUrl, retro.runId, retro.primaryVisualPair.afterPath),
        },
        stem: retro.primaryVisualPair.stem,
      }
    : null;
  return (
    <View style={[styles.familyRetroSignalCard, { borderColor: `${tone}55` }]}>
      <Pressable onPress={() => onOpenDecision(retro.decisionId, retro.runId, 'retrospective')}>
        <View style={styles.familyRetroSignalHeader}>
          <View style={[styles.familyRetroStatusBadge, { backgroundColor: `${tone}22` }]}>
            <Text style={[styles.familyRetroStatusText, { color: tone }]}>
              {retro.pending ? 'Pending retro gate' : 'Retro gate recorded'}
            </Text>
          </View>
          <Text style={styles.pendingDecisionCta}>Open retro gate</Text>
        </View>
        <Text style={styles.familyRetroTitle} numberOfLines={1}>
          {retro.title}
        </Text>
        <Text style={styles.familyRetroMeta} numberOfLines={1}>
          {retro.runTitle} · {relativeTime(retro.createdAt)}
        </Text>
      </Pressable>
      {visualPair ? (
        <View style={styles.familyRetroVisualPreview}>
          <BeforeAfterPreview
            pair={visualPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={() => onOpenFamilyCompare(retro.runId)}
            eyebrow={retro.pending ? 'Pending retro evidence' : 'Retro evidence'}
            title="Before → after signal"
            hint="Tap to compare"
            imageHeight={58}
          />
        </View>
      ) : null}
      <View style={styles.familyRetroSignalActions}>
        <FamilyRetroSignalAction
          label="Evidence"
          value={String(retro.artifactCount)}
          onPress={() => onOpenFamilyEvidence(retro.runId)}
          disabled={retro.artifactCount === 0}
        />
        <FamilyRetroSignalAction
          label="Before→After"
          value={String(retro.visualPairs)}
          onPress={() => onOpenFamilyCompare(retro.runId)}
          disabled={retro.visualPairs === 0}
        />
        <FamilyRetroSignalAction
          label="Diff"
          value={retro.diffLabel}
          onPress={() => onOpenFamilyLedger(retro.runId)}
          disabled={!retro.diffAvailable}
        />
      </View>
    </View>
  );
}

export function SlotFamilyContextPanel({
  title = 'Family context',
  summary,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenFamily,
  onOpenFamilyEvidence,
  onOpenFamilyCompare,
  onOpenFamilyLedger,
  onOpenFamilyRetros,
  onOpenRecipe,
  onOpenTerminal,
  onOpenDecision,
}: SlotFamilyContextPanelProps) {
  return (
    <View style={styles.familyContextPanel}>
      <View style={styles.workspaceGateHeader}>
        <View>
          <Text style={styles.recipeEvidenceTitle}>{title}</Text>
          <Text style={styles.recipeEvidenceMeta} numberOfLines={1}>
            {summary.title} · {summary.workflowState}
          </Text>
        </View>
        <Pressable style={styles.familyContextOpenButton} onPress={onOpenFamily}>
          <Text style={styles.familyContextOpenText}>Family</Text>
        </Pressable>
      </View>
      <FamilyContextMetricRail
        summary={summary}
        onOpenFamily={onOpenFamily}
        onOpenFamilyEvidence={onOpenFamilyEvidence}
        onOpenFamilyCompare={onOpenFamilyCompare}
        onOpenFamilyLedger={onOpenFamilyLedger}
        onOpenFamilyRetros={onOpenFamilyRetros}
        onOpenRecipe={onOpenRecipe}
        onOpenTerminal={onOpenTerminal}
      />
      {summary.retrospectiveSignals.length > 0 ? (
        <View style={styles.familyRetroSignalList}>
          {summary.retrospectiveSignals.map((retro) => (
            <FamilyRetroSignalCard
              key={retro.decisionId}
              retro={retro}
              gatewayUrl={gatewayUrl}
              artifactAuthHeaders={artifactAuthHeaders}
              onOpenDecision={onOpenDecision}
              onOpenFamilyEvidence={onOpenFamilyEvidence}
              onOpenFamilyCompare={onOpenFamilyCompare}
              onOpenFamilyLedger={onOpenFamilyLedger}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function FamilyRetroSignalAction({
  label,
  value,
  onPress,
  disabled,
}: {
  label: string;
  value: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      style={[styles.familyRetroSignalAction, disabled && styles.familyContextMetricDisabled]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text style={styles.familyRetroSignalActionLabel}>{label}</Text>
      <Text style={styles.familyRetroSignalActionValue} numberOfLines={1}>
        {value}
      </Text>
    </Pressable>
  );
}

export function FamilyContextMetric({
  label,
  value,
  onPress,
  disabled,
}: {
  label: string;
  value: string;
  onPress?: () => void;
  disabled?: boolean;
}) {
  const content = (
    <>
      <Text style={styles.familyContextMetricLabel}>{label}</Text>
      <Text style={styles.familyContextMetricValue} numberOfLines={1}>
        {value}
        {onPress && !disabled ? ' ›' : ''}
      </Text>
    </>
  );
  if (onPress) {
    return (
      <Pressable
        style={[styles.familyContextMetric, disabled && styles.familyContextMetricDisabled]}
        onPress={onPress}
        disabled={disabled}
      >
        {content}
      </Pressable>
    );
  }
  return <View style={styles.familyContextMetric}>{content}</View>;
}
