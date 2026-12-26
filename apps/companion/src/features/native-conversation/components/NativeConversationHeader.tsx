import { Ionicons } from '@expo/vector-icons';
import { memo, type ReactNode } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import type {
  LiveSessionUsage,
  NativeSessionAnalytics,
  NativeSessionInfo,
  NativeSessionLivenessSummary,
  NativeSessionOpeningPrompt,
} from '@farmslot/protocol';
import type { NativeContextFillMetrics, NativeWork } from '@farmslot/protocol/client-cache';

import { type NativeDisplayMode, nativeDisplayModeLabel } from '../../../lib/native-display-mode';
import { colors } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type { NativeHeaderActivity } from '../use-native-session-activity';

import { NativeActiveSubagentsBadge } from './NativeActiveSubagentsStrip';
import { NativeContextFillPill } from './NativeContextMeterSheet';
import {
  NativeHeaderActions,
  NativeHeaderTitle,
  useNativeHeaderIdentityInfo,
} from './NativeHeaderIdentity';
import { headerIdentityStyles } from './NativeHeaderIdentity.styles';
import { NativeLinkedWorkButton } from './NativeLinkedWorkSheet';
import { NativeLivePlanButton } from './NativeLivePlanButton';
import { NativeSessionCostPill } from './NativeSessionCostPill';
import { NativeSessionLivenessPill } from './NativeSessionLivenessPill';
import { NativeSessionModelButton } from './NativeSessionModelSheet';
import { NativeSessionState } from './NativeSessionState';
import { NativeSkillsButton } from './NativeSkillsButton';
import { NativeWorkInspectorButton } from './NativeWorkInspectorButton';

/** Skill chip wiring; the callbacks must be stable so typing never re-renders the header. */
export interface NativeHeaderSkillProps {
  skillsDisabled?: boolean;
  onInsertSkills?: (names: readonly string[]) => void;
  onLoadSkills?: (names: readonly string[]) => void;
}

export interface NativeConversationHeaderProps extends NativeHeaderSkillProps {
  selected: boolean;
  transparentBackground: boolean;
  /** No nav bar above this header (embedded hosts): show title and icon actions inline. */
  inlineIdentity: boolean;
  connected: boolean;
  session: NativeSessionInfo | undefined;
  openingPrompt?: NativeSessionOpeningPrompt;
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
  loadingOmitted: boolean;
  onLoadOmitted: () => void;
  onOpenOutline: () => void;
  onRefresh: () => void;
  onRetryRun: () => void;
  /** Opens the roll over sheet, where this session can be rolled over. */
  onRollOver?: () => void;
  /** The session is a chat of its own, whose model is chosen here. */
  canChangeModel?: boolean;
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
    <>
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
    </>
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
  /** Embedded hosts have no nav bar, so the title and icon actions render inline. */
  inlineIdentity: boolean;
  connected: boolean;
  session: NativeSessionInfo | undefined;
  openingPrompt?: NativeSessionOpeningPrompt;
  livenessSummary?: NativeSessionLivenessSummary | null;
  activity?: NativeHeaderActivity;
  workerLabel: string | undefined;
  work: NativeWork | undefined;
  error: string;
  historyNotice: string;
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
  loadingOmitted: boolean;
  onLoadOmitted: () => void;
  onOpenOutline: () => void;
  onRefresh: () => void;
  onRetryRun: () => void;
  onRollOver?: () => void;
  /** The session is a chat of its own, whose model is chosen here. */
  canChangeModel?: boolean;
}

function SelectedConversationHeader(props: SelectedConversationHeaderProps) {
  const { connected, session, work, error, onRefresh, onRetryRun } = props;
  const identity = useNativeHeaderIdentityInfo(
    session,
    props.workerLabel,
    props.openingPrompt,
    props.canChangeModel,
  );
  return (
    <View
      testID="companion-native-header"
      style={[styles.compactHeader, props.transparentBackground && styles.compactHeaderTransparent]}
    >
      {props.inlineIdentity && identity ? (
        <View style={styles.compactHeaderTop}>
          <NativeHeaderTitle info={identity} />
          <NativeHeaderActions
            info={identity}
            analytics={props.sessionAnalytics}
            watched={props.watched}
            onToggleWatch={props.onToggleWatch}
            onOpenOutline={props.onOpenOutline}
          />
        </View>
      ) : null}
      {session ? (
        <ScrollView
          horizontal
          testID="companion-native-header-strip"
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={headerIdentityStyles.strip}
        >
          {/* Kept while disconnected, with the last state and no clock, so the conversation never moves. */}
          <NativeSessionState state={session.state} work={connected ? work : undefined} />
          {props.canChangeModel ? <NativeSessionModelButton session={session} /> : null}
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
        </ScrollView>
      ) : null}
      {session?.observableWork && !session.workerManaged ? (
        <NativeWorkInspectorButton
          session={session}
          work={session.observableWork}
          analytics={props.sessionAnalytics}
          activeToolName={props.livenessSummary?.activeToolName}
          onRollOver={props.onRollOver}
        />
      ) : null}
      {!connected ? (
        <Text testID="companion-native-offline" style={styles.muted}>
          Offline · showing the last saved state
        </Text>
      ) : null}
      {connected && props.historyNotice ? (
        <View style={styles.row}>
          <Text style={styles.muted}>{props.historyNotice}</Text>
          <Pressable
            testID="companion-native-load-omitted"
            accessibilityRole="button"
            accessibilityState={{ disabled: props.loadingOmitted }}
            disabled={props.loadingOmitted}
            style={styles.compactAction}
            onPress={props.onLoadOmitted}
          >
            <Text style={styles.compactActionText}>
              {props.loadingOmitted ? 'Loading…' : 'Load full output'}
            </Text>
          </Pressable>
        </View>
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
 * Memoized screen header for NativeConversationScreen: the open session's single scrollable pill
 * strip (title and icon actions live in the nav bar, or inline when embedded), or the launcher.
 */
export const NativeConversationHeader = memo(function NativeConversationHeader({
  selected,
  transparentBackground,
  inlineIdentity,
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
  loadingOmitted,
  onLoadOmitted,
  onOpenOutline,
  onRefresh,
  onRetryRun,
  onRollOver,
  canChangeModel,
  skillsDisabled,
  onInsertSkills,
  onLoadSkills,
}: NativeConversationHeaderProps) {
  return (
    <>
      {selected ? (
        <SelectedConversationHeader
          transparentBackground={transparentBackground}
          inlineIdentity={inlineIdentity}
          connected={connected}
          session={session}
          livenessSummary={livenessSummary}
          activity={activity}
          workerLabel={workerLabel}
          work={work}
          error={error}
          historyNotice={historyNotice}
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
          loadingOmitted={loadingOmitted}
          onLoadOmitted={onLoadOmitted}
          onOpenOutline={onOpenOutline}
          onRefresh={onRefresh}
          onRetryRun={onRetryRun}
          onRollOver={onRollOver}
          canChangeModel={canChangeModel}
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
