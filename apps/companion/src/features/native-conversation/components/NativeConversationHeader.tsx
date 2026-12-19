import { Ionicons } from '@expo/vector-icons';
import { memo, type ReactNode, useCallback } from 'react';
import { Pressable, Text, View } from 'react-native';

import type {
  LiveSessionUsage,
  NativeSessionAnalytics,
  NativeSessionInfo,
  NativeSessionLivenessSummary,
} from '@farmslot/protocol';
import type { NativeContextFillMetrics, NativeWork } from '@farmslot/protocol/client-cache';

import { triggerSelectionHaptic } from '../../../lib/haptics';
import { type NativeDisplayMode, nativeDisplayModeLabel } from '../../../lib/native-display-mode';
import { colors } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type { NativeHeaderActivity } from '../use-native-session-activity';

import { NativeActiveSubagentsBadge } from './NativeActiveSubagentsStrip';
import { NativeContextFillPill } from './NativeContextMeterSheet';
import { NativeLinkedWorkButton } from './NativeLinkedWorkSheet';
import { NativeLivePlanButton } from './NativeLivePlanButton';
import { NativeSessionCostPill } from './NativeSessionCostPill';
import { NativeSessionLivenessPill } from './NativeSessionLivenessPill';
import { NativeSessionState } from './NativeSessionState';
import { NativeSkillsButton } from './NativeSkillsButton';

/** Skill chip wiring; the callbacks must be stable so typing never re-renders the header. */
export interface NativeHeaderSkillProps {
  skillsDisabled?: boolean;
  onInsertSkills?: (names: readonly string[]) => void;
  onLoadSkills?: (names: readonly string[]) => void;
}

export interface NativeConversationHeaderProps extends NativeHeaderSkillProps {
  selected: boolean;
  transparentBackground: boolean;
  connected: boolean;
  session: NativeSessionInfo | undefined;
  livenessSummary?: NativeSessionLivenessSummary | null;
  activity?: NativeHeaderActivity;
  workerLabel: string | undefined;
  work: NativeWork | undefined;
  error: string;
  historyNotice: string;
  hasRefreshError: boolean;
  hasInventoryError: boolean;
  hasRunError: boolean;
  displayMode: NativeDisplayMode;
  artifactCount: number;
  openDecisionCount?: number;
  contextFill: NativeContextFillMetrics | null;
  sessionAnalytics?: NativeSessionAnalytics | null;
  watched: boolean;
  onToggleWatch?: () => void;
  onCycleDisplayMode: () => void;
  onOpenArtifacts: () => void;
  onOpenContextMeter: () => void;
  onReadSaved: () => void;
  onRefresh: () => void;
  onRetryRun: () => void;
}

interface SelectedHeaderControlsProps {
  connected: boolean;
  sessionState: NativeSessionInfo['state'];
  sessionLiveUsage?: LiveSessionUsage;
  sessionModel?: string;
  livenessSummary: NativeSessionLivenessSummary | null;
  activity?: NativeHeaderActivity;
  displayMode: NativeDisplayMode;
  artifactCount: number;
  openDecisionCount?: number;
  contextFill: NativeContextFillMetrics | null;
  sessionAnalytics?: NativeSessionAnalytics | null;
  onCycleDisplayMode: () => void;
  onOpenArtifacts: () => void;
  onOpenContextMeter: () => void;
  /** Extra trailing controls, such as the linked-work chip. */
  children?: ReactNode;
}

function SelectedHeaderControls({
  connected,
  sessionState,
  sessionLiveUsage,
  sessionModel,
  livenessSummary,
  activity,
  displayMode,
  artifactCount,
  openDecisionCount,
  contextFill,
  sessionAnalytics,
  onCycleDisplayMode,
  onOpenArtifacts,
  onOpenContextMeter,
  children,
}: SelectedHeaderControlsProps) {
  const cardsLabel = openDecisionCount
    ? `Cards: ${openDecisionCount} open`
    : `Cards (${artifactCount})`;
  return (
    <View style={styles.headerControlsRow}>
      {connected && (livenessSummary || activity?.label) ? (
        <NativeSessionLivenessPill
          state={sessionState}
          summary={livenessSummary}
          activity={activity}
        />
      ) : null}
      <Pressable
        testID="companion-native-display-mode-toggle"
        accessibilityRole="button"
        accessibilityLabel={`Display mode: ${nativeDisplayModeLabel(displayMode)}. Tap to cycle.`}
        style={[
          styles.displayModePill,
          displayMode === 'quiet' && styles.displayModePillQuiet,
          displayMode === 'verbose' && styles.displayModePillVerbose,
        ]}
        onPress={onCycleDisplayMode}
      >
        <View
          style={[
            styles.displayModeDot,
            displayMode === 'quiet' && styles.displayModeDotQuiet,
            displayMode === 'verbose' && styles.displayModeDotVerbose,
          ]}
        />
        <Text style={styles.displayModePillText}>{nativeDisplayModeLabel(displayMode)}</Text>
      </Pressable>
      {artifactCount > 0 ? (
        <Pressable
          testID="companion-native-artifacts-toggle"
          accessibilityRole="button"
          accessibilityLabel={cardsLabel}
          style={styles.artifactsBadge}
          onPress={onOpenArtifacts}
        >
          <Text style={styles.artifactsBadgeText}>{cardsLabel}</Text>
        </Pressable>
      ) : null}
      <NativeActiveSubagentsBadge
        analytics={sessionAnalytics}
        sessionState={sessionState}
        onPress={onOpenContextMeter}
      />
      <NativeSessionCostPill
        analytics={sessionAnalytics}
        liveUsage={sessionLiveUsage}
        model={sessionModel}
        onPress={onOpenContextMeter}
      />
      <NativeContextFillPill
        metrics={contextFill}
        analytics={sessionAnalytics}
        hideCost
        onPress={onOpenContextMeter}
      />
      {children}
    </View>
  );
}

/** Linked work, Live Plan and Skills chips for the open session. */
function SessionWorkChips({
  session,
  skills: { skillsDisabled, onInsertSkills, onLoadSkills },
}: {
  session: NativeSessionInfo;
  skills: NativeHeaderSkillProps;
}) {
  return (
    <>
      <NativeLinkedWorkButton session={session} />
      <NativeLivePlanButton session={session} />
      {onInsertSkills && onLoadSkills ? (
        <NativeSkillsButton
          session={session}
          disabled={skillsDisabled ?? false}
          onInsert={onInsertSkills}
          onLoadForSession={onLoadSkills}
        />
      ) : null}
    </>
  );
}

interface SelectedConversationHeaderProps extends NativeHeaderSkillProps {
  transparentBackground: boolean;
  connected: boolean;
  session: NativeSessionInfo | undefined;
  livenessSummary?: NativeSessionLivenessSummary | null;
  activity?: NativeHeaderActivity;
  workerLabel: string | undefined;
  work: NativeWork | undefined;
  error: string;
  hasRefreshError: boolean;
  hasRunError: boolean;
  displayMode: NativeDisplayMode;
  artifactCount: number;
  openDecisionCount?: number;
  contextFill: NativeContextFillMetrics | null;
  sessionAnalytics?: NativeSessionAnalytics | null;
  watched: boolean;
  onToggleWatch?: () => void;
  onCycleDisplayMode: () => void;
  onOpenArtifacts: () => void;
  onOpenContextMeter: () => void;
  onRefresh: () => void;
  onRetryRun: () => void;
}

function SelectedConversationHeader(props: SelectedConversationHeaderProps) {
  const {
    connected,
    session,
    workerLabel,
    work,
    error,
    watched,
    onToggleWatch,
    onRefresh,
    onRetryRun,
  } = props;
  const sessionSummary = !connected
    ? 'Offline'
    : session
      ? `${session.runner} · ${session.model ?? 'Default model'}`
      : 'Conversation';
  const handleToggleWatch = useCallback(() => {
    triggerSelectionHaptic();
    onToggleWatch?.();
  }, [onToggleWatch]);

  return (
    <View
      testID="companion-native-header"
      style={[styles.compactHeader, props.transparentBackground && styles.compactHeaderTransparent]}
    >
      <View style={styles.compactHeaderTop}>
        <Text numberOfLines={1} style={styles.compactTitle}>
          {workerLabel ?? (session?.name ? `${session.name} · ${sessionSummary}` : sessionSummary)}
        </Text>
        <View style={styles.compactHeaderMeta}>
          {/* Kept while disconnected, with the last state and no clock, so the conversation never moves. */}
          {session ? (
            <NativeSessionState state={session.state} work={connected ? work : undefined} />
          ) : null}
          {session && onToggleWatch ? (
            <Pressable
              testID="companion-native-watch-toggle"
              accessibilityRole="button"
              accessibilityState={{ selected: watched }}
              accessibilityLabel={
                watched ? 'Unpin session from watchlist' : 'Pin session to watchlist'
              }
              hitSlop={6}
              style={[styles.watchButton, watched && styles.watchButtonActive]}
              onPress={handleToggleWatch}
            >
              <Ionicons
                name={watched ? 'star' : 'star-outline'}
                size={13}
                color={watched ? colors.statusWarn : colors.textSecondary}
              />
            </Pressable>
          ) : null}
          {connected && props.hasRefreshError ? (
            <Pressable
              testID="companion-native-refresh"
              accessibilityRole="button"
              style={styles.compactAction}
              onPress={onRefresh}
            >
              <Text style={styles.compactActionText}>Retry</Text>
            </Pressable>
          ) : null}
          {connected && props.hasRunError ? (
            <Pressable
              testID="companion-native-run-retry"
              accessibilityRole="button"
              style={styles.compactAction}
              onPress={onRetryRun}
            >
              <Text style={styles.compactActionText}>Retry run</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      {session ? (
        <SelectedHeaderControls
          connected={connected}
          sessionState={session.state}
          sessionLiveUsage={session.liveUsage}
          sessionModel={session.observedModel ?? session.model}
          livenessSummary={props.livenessSummary ?? null}
          activity={props.activity}
          displayMode={props.displayMode}
          artifactCount={props.artifactCount}
          openDecisionCount={props.openDecisionCount}
          contextFill={props.contextFill}
          sessionAnalytics={props.sessionAnalytics}
          onCycleDisplayMode={props.onCycleDisplayMode}
          onOpenArtifacts={props.onOpenArtifacts}
          onOpenContextMeter={props.onOpenContextMeter}
        >
          <SessionWorkChips session={session} skills={props} />
        </SelectedHeaderControls>
      ) : null}
      {session ? (
        <Text
          selectable
          numberOfLines={1}
          ellipsizeMode="middle"
          testID="companion-native-identity"
          style={styles.identityLine}
        >
          {workerLabel
            ? `${sessionSummary} · ${session.executionNodeId} · ${session.id}`
            : `${session.executionNodeId} · ${session.id}`}
        </Text>
      ) : null}
      {error ? (
        <Text testID="companion-native-error" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Memoized screen header for NativeConversationScreen, including optional saved-history
 * notice banner and either the active session compact header or launcher header.
 */
export const NativeConversationHeader = memo(function NativeConversationHeader({
  selected,
  transparentBackground,
  connected,
  session,
  livenessSummary,
  activity,
  workerLabel,
  work,
  error,
  historyNotice,
  hasRefreshError,
  hasInventoryError,
  hasRunError,
  displayMode,
  artifactCount,
  openDecisionCount,
  contextFill,
  sessionAnalytics,
  watched,
  onToggleWatch,
  onCycleDisplayMode,
  onOpenArtifacts,
  onOpenContextMeter,
  onReadSaved,
  onRefresh,
  onRetryRun,
  skillsDisabled,
  onInsertSkills,
  onLoadSkills,
}: NativeConversationHeaderProps) {
  return (
    <>
      {historyNotice ? (
        <View testID="companion-native-history-notice" style={styles.historyNotice}>
          <Text numberOfLines={1} style={[styles.muted, { flex: 1 }]}>
            {historyNotice}
          </Text>
          <Pressable
            testID="companion-native-history-open"
            accessibilityRole="button"
            style={styles.compactAction}
            onPress={onReadSaved}
          >
            <Text style={styles.compactActionText}>Saved output</Text>
          </Pressable>
        </View>
      ) : null}
      {selected ? (
        <SelectedConversationHeader
          transparentBackground={transparentBackground}
          connected={connected}
          session={session}
          livenessSummary={livenessSummary}
          activity={activity}
          workerLabel={workerLabel}
          work={work}
          error={error}
          hasRefreshError={hasRefreshError}
          hasRunError={hasRunError}
          displayMode={displayMode}
          artifactCount={artifactCount}
          openDecisionCount={openDecisionCount}
          contextFill={contextFill}
          sessionAnalytics={sessionAnalytics}
          watched={watched}
          onToggleWatch={onToggleWatch}
          onCycleDisplayMode={onCycleDisplayMode}
          onOpenArtifacts={onOpenArtifacts}
          onOpenContextMeter={onOpenContextMeter}
          onRefresh={onRefresh}
          onRetryRun={onRetryRun}
          skillsDisabled={skillsDisabled}
          onInsertSkills={onInsertSkills}
          onLoadSkills={onLoadSkills}
        />
      ) : (
        <View style={styles.launcherHeader}>
          <View style={styles.compactHeaderTop}>
            <View style={styles.sessionStateRow}>
              <Ionicons name="chatbubble-outline" size={16} color={colors.statusOk} />
              <Text style={styles.heading}>Chat</Text>
            </View>
            {connected && hasInventoryError ? (
              <Pressable
                testID="companion-native-refresh"
                accessibilityRole="button"
                style={styles.compactAction}
                onPress={onRefresh}
              >
                <Text style={styles.compactActionText}>Retry</Text>
              </Pressable>
            ) : null}
          </View>
          <Text style={styles.muted}>
            {!connected ? 'Offline' : 'Start a conversation or continue an existing one.'}
          </Text>
          {error ? (
            <Text testID="companion-native-error" style={styles.error}>
              {error}
            </Text>
          ) : null}
        </View>
      )}
    </>
  );
});
