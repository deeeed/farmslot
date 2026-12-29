import { Ionicons } from '@expo/vector-icons';
import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';

import type { RunListRow } from '@farmslot/protocol';

import { EvalRunIdentity } from '../../../components/EvalRunIdentity';
import { RunLinkedTickets } from '../../../components/RunLinkedTickets';
import { RunTitle } from '../../../components/RunTitle';
import { baseStyles, colors, spacing } from '../../../lib/theme';
import { formatDuration } from '../../workspace-shared/format';
import { type RunDetailHeaderModel, runDetailHeaderModel } from '../run-detail-header';
import { runDetailStyles as styles } from '../styles/run-detail.styles';

import { CockpitTile } from './run-detail-panels';

const STATUS_COLORS: Record<string, string> = {
  done: colors.statusOk,
  failed: colors.statusFail,
  cancelled: colors.statusWarn,
  monitoring: colors.lifecycleWorking,
  preparing: colors.lifecycleDispatching,
  dispatching: colors.lifecycleDispatching,
  'writing-task': colors.accent,
  grading: colors.accent,
  'slot-finding': colors.accent,
  paused: colors.statusWarn,
};

/** The status badge's colour: the status's own, else its lifecycle tone's. */
function headerStatusColor(header: RunDetailHeaderModel): string {
  return (
    STATUS_COLORS[header.status] ??
    {
      ok: colors.statusOk,
      fail: colors.statusFail,
      warn: colors.statusWarn,
      running: colors.lifecycleWorking,
      muted: colors.textMuted,
    }[header.tone]
  );
}

/**
 * Run Detail's header card: title lines with the ticket control, the terminal tile, the slot
 * line, then `children`. The same component renders it from the run.list row while run.get
 * loads and from the detail afterwards, so no element of it exists in only one state.
 */
export function RunDetailHeaderCard({
  row,
  ticketsDisabled,
  onSaveTickets,
  onOpenTerminal,
  onCaptureScreen,
  capturingScreen = false,
  watched = false,
  onToggleWatch,
  onAskCopilot,
  onArchive,
  archiving = false,
  children,
}: {
  row: RunListRow;
  ticketsDisabled: boolean;
  onSaveTickets?: (refs: string[]) => Promise<void>;
  onOpenTerminal: () => void;
  onCaptureScreen?: () => void;
  capturingScreen?: boolean;
  watched?: boolean;
  onToggleWatch?: () => void;
  onAskCopilot?: () => void;
  onArchive?: () => void;
  archiving?: boolean;
  children?: ReactNode;
}) {
  const header = runDetailHeaderModel(row);
  return (
    <View style={styles.headerCard}>
      <RunDetailHeaderLines
        header={header}
        linkedTickets={
          // Keyed by run so its edit draft resets when the screen moves to another run.
          <RunLinkedTickets
            key={row.id}
            run={row}
            disabled={ticketsDisabled}
            onSave={onSaveTickets}
          />
        }
      />
      <RunDetailTerminalTile header={header} onPress={onOpenTerminal} />
      {onToggleWatch || onCaptureScreen || onAskCopilot || onArchive ? (
        <View style={styles.headerActionsRow}>
          {onToggleWatch ? (
            <Pressable
              testID="companion-run-watch-toggle"
              accessibilityRole="button"
              accessibilityState={{ selected: watched }}
              accessibilityLabel={watched ? 'Unpin run from watchlist' : 'Pin run to watchlist'}
              style={[styles.watchButton, watched && styles.watchButtonActive]}
              onPress={onToggleWatch}
            >
              <Text style={[styles.watchButtonText, watched && styles.watchButtonTextActive]}>
                {watched ? '★ Watching' : '☆ Watch'}
              </Text>
            </Pressable>
          ) : null}
          {onCaptureScreen ? (
            <Pressable
              testID="companion-run-capture-screen"
              accessibilityRole="button"
              accessibilityLabel="Capture Screen and Annotate"
              accessibilityState={{ disabled: capturingScreen, busy: capturingScreen }}
              disabled={capturingScreen}
              style={[styles.captureScreenButton, capturingScreen && styles.archiveButtonDisabled]}
              onPress={onCaptureScreen}
            >
              {capturingScreen ? (
                <ActivityIndicator size="small" color={colors.bgBase} />
              ) : (
                <Ionicons name="scan-outline" size={14} color={colors.bgBase} />
              )}
              <Text style={styles.captureScreenButtonText}>
                {capturingScreen ? 'Capturing…' : 'Capture Screen & Annotate'}
              </Text>
            </Pressable>
          ) : null}
          {onAskCopilot ? (
            <Pressable
              testID="run-ask-copilot"
              accessibilityRole="button"
              style={styles.askCopilotButton}
              onPress={onAskCopilot}
            >
              <Text style={styles.askCopilotButtonText}>Ask Co-Pilot</Text>
            </Pressable>
          ) : null}
          {onArchive ? (
            <Pressable
              testID="companion-run-archive"
              accessibilityRole="button"
              accessibilityLabel="Archive run"
              accessibilityState={{ disabled: archiving }}
              disabled={archiving}
              style={[styles.archiveButton, archiving && styles.archiveButtonDisabled]}
              onPress={onArchive}
            >
              <Text style={styles.archiveButtonText}>{archiving ? 'Archiving…' : 'Archive'}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <RunDetailSlotLine header={header} />
      {children}
    </View>
  );
}

/** The header's first lines: flow, status, ref, linked tickets and title, from row or detail. */
function RunDetailHeaderLines({
  header,
  linkedTickets,
}: {
  header: RunDetailHeaderModel;
  linkedTickets: ReactNode;
}) {
  const statusColor = headerStatusColor(header);
  const flowColor = header.evalBadge?.color ?? colors.accent;
  return (
    <>
      <View style={styles.row}>
        <View style={[styles.flowBadge, { backgroundColor: flowColor + '30' }]}>
          <Text
            style={[styles.flowText, { color: flowColor }]}
            accessibilityLabel={header.evalBadge?.label}
          >
            {header.evalBadge?.text ?? header.flowType}
          </Text>
        </View>
        <View style={[styles.statusBadge, { backgroundColor: statusColor + '30' }]}>
          <Text style={[styles.statusText, { color: statusColor }]} numberOfLines={1}>
            {header.statusLabel}
          </Text>
        </View>
      </View>
      <Text style={styles.ticketText}>{header.evalIdentity?.title ?? header.ticketOrPr}</Text>
      {header.evalIdentity ? <EvalRunIdentity view={header.evalIdentity} detail showId /> : null}
      {linkedTickets}
      {header.summary && !header.evalIdentity ? (
        <RunTitle style={baseStyles.textSecondary} title={header.summary} />
      ) : null}
    </>
  );
}

/** The terminal tile and QA profile line, between the title and the slot line. */
function RunDetailTerminalTile({
  header,
  onPress,
}: {
  header: RunDetailHeaderModel;
  onPress: () => void;
}) {
  return (
    <>
      <CockpitTile
        testID="companion-run-open-terminal"
        label={header.terminalLabel}
        value={header.terminalValue}
        disabled={header.terminalDisabled}
        onPress={onPress}
      />
      {header.qaProfile ? (
        <Text style={baseStyles.textSecondary} testID="companion-run-qa-profile">
          QA profile: {header.qaProfile}
        </Text>
      ) : null}
    </>
  );
}

/** The header's slot and duration line. */
function RunDetailSlotLine({ header }: { header: RunDetailHeaderModel }) {
  return (
    <View style={[styles.row, { marginTop: spacing.lg }]}>
      {header.slotId && (
        <Text style={baseStyles.textMuted} testID="companion-run-detail-slot">
          Slot: {header.slotId}
          {/*
            `isSlotFreedByPark` ignores `phase`, and cancel skips slot
            release for a park-freed run, so this marker outlives the run.
            On a terminal run the release is still a fact but no restore
            is coming, and the wording must not imply one.
          */}
          {header.slotFreedByPark
            ? header.terminal
              ? ' (released to dispatch; no restore pending)'
              : ' (freed for dispatch)'
            : ''}
        </Text>
      )}
      <Text style={baseStyles.textMuted}>{formatDuration(header.durationMs)}</Text>
    </View>
  );
}
